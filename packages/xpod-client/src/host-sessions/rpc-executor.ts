import { defaultContinuationQueue, type PerSessionContinuationQueue } from './continue-queue.js';
import {
  createDefaultContinuationRegistry,
  defaultPiSessionRoots,
  executeContinuation,
  executeCreateSession,
  type ContinueCommandRunner,
  type ContinueMode,
  type HostHarnessContinuationRegistry,
  type HostSessionActionCapabilities,
} from './continue.js';
import { redactSecrets } from './redaction.js';
import type { HostHarnessScannerRegistry } from './registry.js';
import { sanitizeMessageActivities } from './scanners/activity-utils.js';
import type { HostHarnessSessionMessage } from './types.js';
import { executeReadMessagesJob } from './worker.js';
import { HistoryPageError, historyErrorCode, parsePageObject, type HistoryPageInfo } from './history-protocol.js';

export type HostRpcOp = 'read_messages' | 'continue' | 'start';

export type HostRpcResult =
  | {
    ok: true;
    result:
      | { messages: HostHarnessSessionMessage[]; nextCursor: string | null; hasMore: boolean; pageInfo?: HistoryPageInfo }
      | {
        replyText: string;
        newNativeSessionId?: string;
        model?: string;
        cwd?: string;
        queued?: boolean;
        queuedMessageId?: string;
      };
  }
  | {
    ok: false;
    error: {
      code: string;
      message: string;
      sessionStatus?: 'active';
      suggestion?: 'fork_or_wait';
      capabilities?: HostSessionActionCapabilities;
    };
  };

export interface HostRpcExecutorOptions {
  deviceId?: string;
  scannerRegistry?: HostHarnessScannerRegistry;
  continuationRegistry?: HostHarnessContinuationRegistry;
  queue?: PerSessionContinuationQueue;
  homeDir?: string;
  cwd?: string;
  allowedSessionRoots?: readonly string[];
  runner?: ContinueCommandRunner;
  timeoutMs?: number;
}

/**
 * Shared typed host RPC executor used by both WebRTC DataChannel peers and the
 * direct HTTP (`frp` / tunnel) RPC server.
 *
 * Always redacts secrets before data leaves the host and preserves explicit
 * domain error codes (`session_busy`, `takeover_unsupported`, etc.).
 */
export async function executeHostRpc(
  op: unknown,
  rawPayload: unknown,
  options: HostRpcExecutorOptions = {},
): Promise<HostRpcResult> {
  const payload = rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload)
    ? rawPayload as Record<string, unknown>
    : {};
  try {
    if (op === 'read_messages') {
      const harnessId = typeof payload.harnessId === 'string' ? payload.harnessId.trim() : '';
      const nativeSessionId = typeof payload.nativeSessionId === 'string' ? payload.nativeSessionId.trim() : '';
      if (!harnessId || !nativeSessionId) {
        return {
          ok: false,
          error: { code: 'invalid_request', message: 'harnessId and nativeSessionId are required' },
        };
      }
      const requestedPage = payload.page !== undefined ? parsePageObject(payload.page, payload.afterCursor) : undefined;
      if (requestedPage && (!options.deviceId || payload.deviceId !== options.deviceId)) {
        throw new HistoryPageError('invalid_request');
      }
      const page = await executeReadMessagesJob(
        {
          harnessId,
          nativeSessionId,
          deviceId: options.deviceId ?? '',
          ...(typeof payload.afterCursor === 'string' ? { afterCursor: payload.afterCursor } : {}),
          ...(requestedPage ? { page: requestedPage } : {}),
          ...(typeof payload.limit === 'number' ? { limit: payload.limit } : {}),
        },
        { scannerRegistry: options.scannerRegistry, homeDir: options.homeDir },
      );
      return {
        ok: true,
        result: {
          messages: page.messages.map((msg) => {
            const activities = sanitizeMessageActivities(msg.activities);
            return {
              key: msg.key,
              role: msg.role,
              content: redactSecrets(msg.content),
              createdAt: msg.createdAt,
              ...(msg.senderName ? { senderName: redactSecrets(msg.senderName) } : {}),
              ...(activities ? { activities } : {}),
            };
          }),
          nextCursor: page.nextCursor,
          hasMore: page.hasMore,
          ...(page.pageInfo ? { pageInfo: page.pageInfo } : {}),
        },
      };
    }

    if (op === 'continue') {
      const harnessId = typeof payload.harnessId === 'string' ? payload.harnessId.trim() : '';
      const nativeSessionId = typeof payload.nativeSessionId === 'string' ? payload.nativeSessionId.trim() : '';
      const prompt = typeof payload.prompt === 'string' ? payload.prompt : '';
      if (!harnessId || !nativeSessionId) {
        return {
          ok: false,
          error: { code: 'invalid_request', message: 'harnessId and nativeSessionId are required' },
        };
      }
      const allowedSessionRoots = options.allowedSessionRoots ?? defaultPiSessionRoots();
      const registry = options.continuationRegistry ?? createDefaultContinuationRegistry({
        allowedSessionRoots,
      });
      const mode: ContinueMode = payload.mode === 'fork' || payload.mode === 'takeover' ? payload.mode : 'resume';
      const execResult = await executeContinuation({
        harnessId,
        nativeSessionId,
        prompt,
        mode,
        ...(typeof payload.model === 'string' ? { model: payload.model } : {}),
        sourcePath: typeof payload.sourcePath === 'string' ? payload.sourcePath : undefined,
        cwd: typeof payload.cwd === 'string' ? payload.cwd : undefined,
        handoffContext: typeof payload.handoffContext === 'string' ? payload.handoffContext : undefined,
        activeWithinSeconds: typeof payload.activeWithinSeconds === 'number' ? payload.activeWithinSeconds : 600,
        allowedSessionRoots: harnessId === 'pi' ? allowedSessionRoots : undefined,
        timeoutMs: options.timeoutMs,
        registry,
        queue: options.queue ?? defaultContinuationQueue,
        runner: options.runner,
      });
      if (execResult.ok) {
        return {
          ok: true,
          result: {
            replyText: redactSecrets(execResult.replyText),
            ...(execResult.newNativeSessionId ? { newNativeSessionId: execResult.newNativeSessionId } : {}),
            ...(execResult.model ? { model: execResult.model } : {}),
            ...(execResult.queued ? { queued: true } : {}),
            ...(execResult.queuedMessageId ? { queuedMessageId: execResult.queuedMessageId } : {}),
          },
        };
      }
      if (execResult.code === 'session_busy') {
        return {
          ok: false,
          error: {
            code: 'session_busy',
            sessionStatus: 'active',
            suggestion: 'fork_or_wait',
            capabilities: 'capabilities' in execResult ? execResult.capabilities : { canTakeover: false, canFork: true },
            message: redactSecrets(execResult.message),
          },
        };
      }
      return {
        ok: false,
        error: {
          code: execResult.code || 'execution_failed',
          message: redactSecrets(execResult.message),
        },
      };
    }

    if (op === 'start') {
      const harnessId = typeof payload.harnessId === 'string' ? payload.harnessId.trim() : '';
      const prompt = typeof payload.prompt === 'string' ? payload.prompt : '';
      const hasCwd = payload.cwd !== undefined;
      if (hasCwd && typeof payload.cwd !== 'string') {
        return {
          ok: false,
          error: { code: 'invalid_request', message: 'cwd must be a string' },
        };
      }
      const cwd = typeof payload.cwd === 'string' ? payload.cwd : undefined;
      const model = typeof payload.model === 'string' ? payload.model : undefined;
      if (!harnessId || !prompt.trim()) {
        return {
          ok: false,
          error: { code: 'invalid_request', message: 'harnessId and prompt are required' },
        };
      }
      const allowedSessionRoots = options.allowedSessionRoots ?? defaultPiSessionRoots();
      const registry = options.continuationRegistry ?? createDefaultContinuationRegistry({
        allowedSessionRoots,
      });
      const execResult = await executeCreateSession({
        harnessId,
        prompt,
        ...(cwd !== undefined ? { cwd } : {}),
        defaultCwd: options.cwd ?? process.cwd(),
        ...(model !== undefined ? { model } : {}),
        timeoutMs: options.timeoutMs,
        registry,
        runner: options.runner,
      });
      if (execResult.ok) {
        return {
          ok: true,
          result: {
            replyText: redactSecrets(execResult.replyText),
            cwd: execResult.cwd,
            ...(execResult.newNativeSessionId ? { newNativeSessionId: execResult.newNativeSessionId } : {}),
            ...(execResult.model ? { model: execResult.model } : {}),
          },
        };
      }
      return {
        ok: false,
        error: {
          code: execResult.code || 'execution_failed',
          message: redactSecrets(execResult.message),
        },
      };
    }

    return {
      ok: false,
      error: { code: 'unsupported_op', message: `Unsupported host RPC op: ${String(op)}` },
    };
  } catch (error) {
    return {
      ok: false,
      error: {
        code: historyErrorCode(error) ?? 'execution_failed',
        message: historyErrorCode(error) ?? 'execution_failed',
      },
    };
  }
}
