import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  agentSignInAction, createAgentSignInKey, type AgentSignInRequest,
} from '../../shared/agent-sign-in-approval';
import type { AcpRunnerType } from './AgentRuntimeTypes';
import { isNativeLoginCode, type NativeLoginSession } from './NativeLoginSession';
import type { ApprovalDecision, LocalPendingApproval } from './PiDurableToolRecovery';
import type { RunApprovalSource } from './RunApprovalDelivery';

const POLL_MS = 1_000;
const SIGN_IN_MS = 10 * 60_000;
const RECEIPT_MS = 15_000;
const MAX_CODES = 5;

export interface AgentSignInOptions {
  attemptId: string;
  target: string;
  executor: AcpRunnerType;
  /** The owner's name for the account to sign in with, when they gave it one. */
  account?: string;
  deviceSignal: AbortSignal;
  resolveSource(signal: AbortSignal): Promise<RunApprovalSource | undefined>;
  setWaiting(waiting: boolean): void;
  /** Starts the official login on this device. Undefined when this executor has no verified remote login. */
  openLogin(signal: AbortSignal): Promise<NativeLoginSession | undefined>;
  signInMs?: number;
  pollMs?: number;
}

/**
 * Lets the owner finish the official login of this device from anywhere.
 *
 * The device starts the official client, publishes its link as an Approval and
 * hands the returned one-time code only to that same process. A client that shows
 * a code itself needs nothing back; it ends once the owner entered the code on
 * the login page. Resolves true only after the official client confirmed the
 * login in its scoped native home.
 */
export function createAgentSignIn(options: AgentSignInOptions): (signal?: AbortSignal) => Promise<boolean> {
  const { attemptId, target, executor, account, deviceSignal, resolveSource, pollMs = POLL_MS } = options;

  return async promptSignal => {
    const expiresAt = Date.now() + (options.signInMs ?? SIGN_IN_MS);
    const signal = AbortSignal.any([ ...(promptSignal ? [ promptSignal ] : []), deviceSignal,
      AbortSignal.timeout(options.signInMs ?? SIGN_IN_MS) ]);
    if (signal.aborted) return false;
    let login = await options.openLogin(signal);
    if (!login) return false;
    options.setWaiting(true);
    try {
      let retry = false;
      for (let codes = 0; codes < MAX_CODES && !signal.aborted; codes++) {
        const key = await createAgentSignInKey();
        const approval = pendingSignIn({ url: login.url, userCode: login.userCode, publicKey: key.publicKey, expiresAt, retry });
        const answered = new AbortController();
        // Signing in on the device itself completes the client without a code.
        const decision = await Promise.race([
          waitForDecision(approval, AbortSignal.any([ signal, answered.signal ])),
          login.finished.then(signedIn => signedIn ? 'signed-in' as const : 'login-ended' as const),
        ]).finally(() => answered.abort());
        if (decision === 'signed-in') return true;
        if (decision === undefined) return false;
        if (decision !== 'login-ended') {
          if (decision.outcome !== 'approved') {
            await writeReceipt(approval.approvalId);
            return false;
          }
          const code = login.userCode ? undefined : (await key.decrypt(decision.note))?.trim();
          const result = login.userCode ? await login.settle()
            : isNativeLoginCode(code) ? await login.submit(code) : 'invalid';
          await writeReceipt(approval.approvalId);
          if (result === 'accepted') return true;
          retry = true;
          if (result === 'invalid') continue;
        }
        // The client ended, and its link and one-time codes with it.
        await login.close();
        if (signal.aborted) return false;
        login = await options.openLogin(signal);
        if (!login) return false;
      }
      return false;
    } finally {
      await login?.close().catch(() => undefined);
      options.setWaiting(false);
    }
  };

  function pendingSignIn(request: { url: string; userCode?: string; publicKey: string; expiresAt: number; retry: boolean }): LocalPendingApproval {
    const { retry, userCode, ...fields } = request;
    const retryText = userCode ? '上一个验证码已失效，请用这个新的验证码登录。' : '上一个验证码没有通过，请重新获取后再填一次。';
    const description: AgentSignInRequest = {
      type: 'agent-sign-in', ...fields, ...(userCode && { userCode }),
      message: [
        retry ? retryText : '执行设备上的登录已失效，登录后任务会继续。',
        ...(account ? [ `请登录“${account}”账号。` ] : []),
      ].join(''),
      ...(retry && { retry }),
    };
    return {
      approvalId: randomBytes(32).toString('hex'), target, action: agentSignInAction(executor), risk: 'high',
      description: JSON.stringify(description), createdAt: Date.now(), expiresAt: request.expiresAt,
    };
  }

  async function waitForDecision(approval: LocalPendingApproval, signal: AbortSignal): Promise<ApprovalDecision | undefined> {
    let published = false;
    while (!signal.aborted) {
      try {
        const source = await resolveSource(signal);
        signal.throwIfAborted();
        if (source) {
          if (!published) {
            await source.publishPending(approval, signal);
            published = true;
          }
          const decided = await source.feed.listDecided(attemptId, signal);
          const decision = decided.find(item => item.attemptId === attemptId && item.approvalId === approval.approvalId)?.decision;
          if (decision && !signal.aborted) {
            return decision.outcome !== 'expired' && decision.decidedAt !== undefined &&
              decision.decidedAt >= approval.createdAt && decision.decidedAt < approval.expiresAt ? decision : undefined;
          }
        }
      } catch {
        // Pod access may return while this same request is live; its approval ID stays the same.
      }
      await delay(pollMs, undefined, { signal }).catch(() => undefined);
    }
    return undefined;
  }

  async function writeReceipt(approvalId: string): Promise<void> {
    const signal = AbortSignal.any([ deviceSignal, AbortSignal.timeout(RECEIPT_MS) ]);
    while (!signal.aborted) {
      try {
        const source = await resolveSource(signal);
        signal.throwIfAborted();
        if (source) {
          await source.receipts.writeDeliveryReceipt({ approvalId, attemptId, status: 'delivered', at: Date.now() }, signal);
          return;
        }
      } catch {
        // Retry only the scoped receipt. A code is never submitted twice.
      }
      await delay(pollMs, undefined, { signal }).catch(() => undefined);
    }
  }
}
