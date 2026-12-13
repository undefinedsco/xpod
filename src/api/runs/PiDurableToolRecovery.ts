import {
  Harness,
  defineDoc,
  defineSignal,
  defineTool,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolPark,
  type ToolRegistration,
} from '@earendil-works/pi-durable';
import type { JsonObject } from '@earendil-works/pi-durable';
import { obj, oneOf, opt, str, unsafe } from '@earendil-works/pi-schema';
import {
  localPiApprovalSelectionMessage,
  selectLocalPiApprovalBinding,
  type LocalPiApprovalBinding,
  type LocalPiApprovalBindingSource,
} from './LocalPiApprovalBinding';


/**
 * How a tool's external side effect may be resumed after a crash.
 *
 * pi-durable's own `replay` flag says whether `execute()` may run again. That
 * is not the same question as "may we assume the external effect happened".
 * Spec §3.3 needs four classes:
 *
 * - `readonly`: no external effect, rerun.
 * - `idempotent`: rerun with a key derived from the tool call attempt, so the
 *   external system deduplicates.
 * - `reconcilable`: ask the external system first; submit its result when it
 *   already ran, otherwise run.
 * - `unverifiable`: never rerun automatically. The call parks in
 *   `waiting_input` until the user confirms, retries, or abandons it.
 *
 * An undeclared tool is `unverifiable`; that is the safe default.
 */
export type ToolSideEffectPolicy = 'readonly' | 'idempotent' | 'reconcilable' | 'unverifiable';

export type ToolRecoveryDecision = {
  readonly action: 'confirm' | 'retry' | 'abandon';
  readonly note?: string;
};

export const ToolRecoverySignal = defineSignal({
  name: 'xpod.piDurable.toolRecovery',
  version: 1,
  schema: obj({
    action: oneOf(['confirm', 'retry', 'abandon']),
    note: opt(str()),
  }),
});

export type ApprovalOutcome = 'approved' | 'rejected' | 'expired';

export type ApprovalDecision = {
  readonly outcome: ApprovalOutcome;
  readonly note?: string;
  readonly decidedAt?: number;
};

export const ApprovalSignal = defineSignal({
  name: 'xpod.piDurable.approval',
  version: 1,
  schema: obj({
    outcome: oneOf(['approved', 'rejected', 'expired']),
    note: opt(str()),
    decidedAt: opt(unsafe<number>()),
  }),
});

/** A decided approval as read from the Pod. No Pod schema is defined here. */
export type ApprovedApprovalRecord = {
  approvalId: string;
  attemptId: string;
  decision: ApprovalDecision;
};

export interface ApprovalFeed {
  /** Decided, not-yet-receipted approvals bound to one execution attempt. */
  listDecided(attemptId: string, signal?: AbortSignal): Promise<readonly ApprovedApprovalRecord[]>;
}

/** The delivery receipt Xpod writes back to the Pod after a signal lands. */
export interface ApprovalReceiptSink {
  writeDeliveryReceipt(input: {
    approvalId: string;
    attemptId: string;
    status: 'delivered' | 'duplicate' | 'closed';
    at: number;
  }, signal?: AbortSignal): Promise<void>;
}

export type ApprovalGateRecord = {
  taskId: string;
  approvalId: string;
  attemptId: string;
  target: string;
  action: string;
  risk: 'low' | 'medium' | 'high';
  description: string;
  createdAt: number;
  expiresAt: number;
  deliveredDecision?: ApprovalDecision;
  /** The accepted local Run this gate was derived from, when runtime-owned. */
  runId?: string;
  requestId?: string;
  submissionId?: number;
  conversationId?: number;
  callId?: string;
};

/** The owner-facing approval fields. Pi task, conversation and submission IDs stay on the device. */
export type LocalPendingApproval = Readonly<Pick<ApprovalGateRecord,
  'approvalId' | 'target' | 'action' | 'risk' | 'description' | 'createdAt' | 'expiresAt'>>;

export type ApprovalGates = {
  gates?: Record<string, ApprovalGateRecord>;
};

/**
 * Session-scoped index of open approval gates, keyed by task id. It is written
 * in the same commit that records the task memo, and survives reopen so a host
 * can resolve an approval id to the waiting task after a restart.
 */
export const ApprovalGateDoc = defineDoc({
  kind: 'xpod.piDurable.approvalGate',
  version: 1,
  scope: 'session',
  initial: (): ApprovalGates => ({ gates: {} }),
  checkpointWhen: () => true,
});

/** The host context a tool body runs with (the SDK's own host context type). */
export type HostContext = Parameters<typeof Harness.open>[2];

export type ToolRecoveryContext = {
  readonly taskId: string;
  readonly callId: string;
  readonly attempt: number;
  /** Stable for one attempt; pass to an idempotent external write. */
  readonly idempotencyKey: string;
};

export type Reconciliation =
  | { readonly status: 'applied'; readonly result: ToolExecutionResult }
  | { readonly status: 'not_applied' }
  | { readonly status: 'unknown' };

export interface DurableToolOptions {
  readonly policy?: ToolSideEffectPolicy;
  /** A reconcilable tool can supply a query or verify its own durable mutation intent. */
  readonly reconcile?: 'tool' | ((args: JsonObject, context: ToolRecoveryContext) => Promise<Reconciliation>);
  /** Human-facing effect description shown while the Run waits for a decision. */
  readonly effectDescription?: string;
}

const ToolRecoveryDoc = defineDoc({
  kind: 'xpod.piDurable.toolAttempt',
  version: 1,
  scope: 'task',
  initial: () => ({ attempt: 0 }),
  checkpointWhen: () => true,
});

export function toolRecoverySignalKey(attempt: number): string {
  if (!Number.isSafeInteger(attempt) || attempt < 1) throw new Error('Invalid durable tool attempt');
  return `tool-recovery:${attempt}`;
}

type AnyTool = ToolRegistration<object, any, any>;

/** Registration identity distinguishes a declared policy from the SDK replay flag. */
const durableToolRegistrations = new WeakMap<AnyTool, AnyTool>();

/**
 * Wrap a tool so a crash between its durable intent and its result is handled by
 * the policy, not by pi-durable's generic `interrupted` result.
 *
 * The wrapper is always `replay: "safe"` so pi-durable reaches the body again;
 * the policy decides what the body does. `unverifiable` parks on a signal
 * instead of rerunning, which also blocks the Run's next model request because
 * the tool round cannot complete.
 */
export function defineDurableTool(
  tool: AnyTool,
  options: DurableToolOptions = {},
): AnyTool {
  const policy = options.policy ?? 'unverifiable';
  const reconcile = options.reconcile;
  if (policy === 'reconcilable' && !reconcile) {
    throw new Error(`Tool ${tool.name} is reconcilable but declares no reconcile()`);
  }
  const execute = async (
    args: object,
    api: ToolExecutionApi,
    context: HostContext,
  ): Promise<ToolExecutionResult | ToolPark> => {
    const { attempt, first } = await api.commit(async tx => {
      const state = await tx.doc(ToolRecoveryDoc, api.taskId);
      if (state.attempt > 0) return { attempt: state.attempt, first: false };
      // A tool admitted before recovery policy was enforced can have a running
      // task and no Xpod intent. The SDK counts that interrupted execution. A
      // tool whose policy keeps its own effect state re-runs on purpose, so only
      // an unverifiable body treats the missing intent as an interruption.
      const interrupted = policy === 'unverifiable' && ((await tx.task(api.taskId))?.restarts ?? 0) > 0;
      state.attempt = 1;
      return { attempt: 1, first: !interrupted };
    }, context);
    if (first) return runBody(tool, args, api, context);

    const toolContext = recoveryContext(api, attempt);
    const decisionKey = toolRecoverySignalKey(attempt);
    if (api.wake?.reason === 'signal' && api.wake.key === decisionKey) {
      const decision = await api.readSignal(ToolRecoverySignal, decisionKey, context);
      if (decision && 'value' in decision) {
        return applyDecision(decision.value, tool, api, context, args, toolContext);
      }
    }

    if (policy === 'readonly' || policy === 'idempotent') return runBody(tool, args, api, context);
    if (policy === 'reconcilable') {
      if (reconcile === 'tool') return runBody(tool, args, api, context);
      const reconciled = await reconcile!(args as JsonObject, toolContext);
      if (reconciled.status === 'applied') return reconciled.result;
      if (reconciled.status === 'not_applied') return runBody(tool, args, api, context);
    }
    return {
      kind: 'sleep',
      checkpoint: {
        tool: tool.name,
        attempt,
        idempotencyKey: toolContext.idempotencyKey,
        description: options.effectDescription ?? `Tool ${tool.name} may have run before the crash.`,
      },
      signals: [ToolRecoverySignal.key(decisionKey)],
    };
  };

  const wrapped = { ...tool, replay: 'safe', execute } as AnyTool;
  durableToolRegistrations.set(wrapped, wrapped);
  return wrapped;
}

/** Keep explicit policies and default raw SDK tools to owner confirmation after a crash. */
export function applyDurableToolDefaults(tools: readonly AnyTool[]): readonly AnyTool[] {
  return tools.map(tool => {
    const existing = durableToolRegistrations.get(tool);
    if (existing) return existing;
    const wrapped = defineDurableTool(tool);
    durableToolRegistrations.set(tool, wrapped);
    return wrapped;
  });
}

/** Repeating an approval reuses the gate and signal keyed by the durable tool task. */
function defineIdempotentApprovalTool<T extends AnyTool>(tool: T): T {
  return defineDurableTool(tool, { policy: 'idempotent' }) as T;
}

/**
 * The recovery context of the current tool attempt, for tool bodies that need
 * the idempotency key (the `idempotent` policy). Reads the attempt memo the
 * wrapper committed before the body ran, so a rerun after a crash observes the
 * same attempt and key.
 */
export async function durableToolContext(
  api: ToolExecutionApi,
  context: HostContext,
): Promise<ToolRecoveryContext> {
  const attempt = await api.commit(async tx => (await tx.doc(ToolRecoveryDoc, api.taskId)).attempt, context);
  if (attempt === 0) throw new Error('Tool has no durable attempt');
  return recoveryContext(api, attempt);
}

function recoveryContext(api: ToolExecutionApi, attempt: number): ToolRecoveryContext {
  return {
    taskId: String(api.taskId),
    callId: api.callId,
    attempt,
    idempotencyKey: `${api.taskId}/${api.callId}/${attempt}`,
  };
}

/**
 * Park a reconcilable tool exactly where the generic wrapper parks an ambiguous
 * effect, so `inspectRunToolRecovery()` / `decideRunToolRecovery()` discover it
 * and the owner can confirm, retry or abandon it.
 *
 * The body only uses this after it has committed its own mutation intent. A
 * body that parks before that point would turn an ordinary approval resumption
 * into manual recovery, so callers must persist the intent first.
 */
export async function parkDurableEffectRecovery(
  api: ToolExecutionApi,
  context: HostContext,
  options: { readonly tool: string; readonly description?: string },
): Promise<ToolPark> {
  const { attempt, idempotencyKey } = await durableToolContext(api, context);
  return {
    kind: 'sleep',
    checkpoint: {
      tool: options.tool,
      attempt,
      idempotencyKey,
      description: options.description ?? `Tool ${options.tool} may have applied before the crash.`,
    },
    signals: [ToolRecoverySignal.key(toolRecoverySignalKey(attempt))],
  };
}

async function runBody(
  tool: AnyTool,
  args: object,
  api: ToolExecutionApi,
  context: HostContext,
): Promise<ToolExecutionResult | ToolPark> {
  return tool.execute(args as never, api as never, context);
}

async function applyDecision(
  decision: ToolRecoveryDecision,
  tool: AnyTool,
  api: ToolExecutionApi,
  context: HostContext,
  args: object,
  toolContext: ToolRecoveryContext,
): Promise<ToolExecutionResult | ToolPark> {
  if (decision.action === 'abandon') {
    return {
      isError: true,
      diagnostics: [{
        severity: 'error',
        code: 'abandoned_by_user',
        message: decision.note ?? `User abandoned ${tool.name}; its external effect was not verified.`,
      }],
    };
  }
  if (decision.action === 'confirm') {
    return {
      output: [{
        type: 'text',
        text: decision.note ?? `User confirmed that ${tool.name} already took effect.`,
      }],
    };
  }
  // Explicit retry: a fresh attempt, hence a fresh idempotency key.
  await api.commit(async tx => {
    const state = await tx.doc(ToolRecoveryDoc, api.taskId);
    if (state.attempt !== toolContext.attempt || state.attempt === Number.MAX_SAFE_INTEGER) {
      throw new Error('Durable tool attempt no longer matches the recovery decision');
    }
    state.attempt += 1;
  }, context);
  return runBody(tool, args, api, context);
}

/** Arguments of the model-issued approval request. */
export type RequestApprovalArgs = {
  approvalId: string;
  attemptId: string;
  target: string;
  action: string;
  risk: 'low' | 'medium' | 'high';
  description: string;
  expiresAt?: number;
};

export const APPROVAL_ARGUMENTS_SCHEMA = obj({
  approvalId: str({ description: 'Stable id of this approval request' }),
  attemptId: str({ description: 'Execution attempt the approval is bound to' }),
  target: str(),
  action: str(),
  risk: oneOf(['low', 'medium', 'high']),
  description: str(),
  expiresAt: opt(unsafe<number>()),
});

/**
 * Model-issued approval request. It records the execution-attempt binding in a
 * task memo, then parks durably on the approval signal. A Pod decision that
 * arrives after a restart still reaches the same waiting task; the host checks
 * the attempt binding before signalling, so a replaced attempt never receives
 * an old approval.
 */
export const requestApprovalTool = defineIdempotentApprovalTool(defineTool({
  name: 'request_approval',
  description: 'Ask the user to approve one action before it is executed.',
  parameters: APPROVAL_ARGUMENTS_SCHEMA,
  replay: 'safe',
  async execute(args, api, context) {
    const key = String(api.taskId);
    const gate: ApprovalGateRecord = {
      taskId: key,
      approvalId: args.approvalId,
      attemptId: args.attemptId,
      target: args.target,
      action: args.action,
      risk: args.risk,
      description: args.description,
      createdAt: Date.now(),
      expiresAt: args.expiresAt ?? Date.now() + 24 * 60 * 60 * 1000,
    };
    const expiresAt = await api.commit(async (tx) => {
      const doc = await tx.doc(ApprovalGateDoc);
      const existing = doc.gates?.[key];
      if (existing) return existing.expiresAt;
      doc.gates = { ...(doc.gates ?? {}), [key]: gate };
      return gate.expiresAt;
    }, context);
    const existing = await api.readSignal(ApprovalSignal, key, context);
    if (existing && 'value' in existing) {
      return approvalResult(args, existing.value as ApprovalDecision);
    }
    if (existing?.kind === 'expired' || expiresAt <= Date.now()) {
      return approvalResult(args, { outcome: 'expired' });
    }
    return {
      kind: 'sleep',
      checkpoint: { approvalId: args.approvalId, attemptId: args.attemptId },
      until: expiresAt,
      signals: [ApprovalSignal.key(key)],
    };
  },
}));

function approvalResult(
  args: RequestApprovalArgs,
  decision: ApprovalDecision,
): ToolExecutionResult {
  return {
    output: [{ type: 'text', text: `${args.approvalId}:${decision.outcome}` }],
    details: {
      approvalId: args.approvalId,
      attemptId: args.attemptId,
      outcome: decision.outcome,
      ...(decision.note === undefined ? {} : { note: decision.note }),
    },
  };
}

/**
 * Arguments of the production approval request. Identity is deliberately
 * absent: the model may describe an action, never name its Run, attempt,
 * approval, task or call.
 */
export type LocalApprovalRequestArgs = {
  target: string;
  action: string;
  risk: 'low' | 'medium' | 'high';
  description: string;
};

export const LOCAL_APPROVAL_ARGUMENTS_SCHEMA = obj({
  target: str({
    minLength: 1,
    description: 'Absolute Pod resource URI that the proposed action affects.',
  }),
  action: str({
    minLength: 1,
    description: 'Absolute policy action URI, for example http://www.w3.org/ns/odrl/2/write.',
  }),
  risk: oneOf(['low', 'medium', 'high']),
  description: str({
    minLength: 1,
    description: 'Explain exactly what will happen if the owner approves.',
  }),
});

const DEFAULT_LOCAL_APPROVAL_LIFETIME_MS = 24 * 60 * 60 * 1000;

export interface LocalPiApprovalToolOptions {
  /**
   * The program-owned source of accepted local Run candidates. A tool cannot be
   * built without it: installing a model-facing approval tool whose identity is
   * not derived from real local Run state would let the model choose it.
   */
  readonly binding: LocalPiApprovalBindingSource;
  /** Server-owned lifetime; the model cannot extend or shorten the wait. */
  readonly expiresInMs?: number;
}

/**
 * The production `request_approval` tool for local Pi runs.
 *
 * Unlike the legacy `requestApprovalTool` fixture, its parameters contain only
 * the action. The approval id is derived inside the call's durable commit from:
 *
 * - the accepted Run receipt (`runId`, `attemptId`, `requestId`) supplied by the
 *   program-owned candidate source;
 * - the exact Pi submission the SDK admitted for that request, which must be one
 *   of the active generation's inputs;
 * - the calling `pi.tool` task owned by that generation, and its model `callId`.
 *
 * The gate and signal keys reuse `ApprovalGateDoc` / `ApprovalSignal` and the
 * existing task-id key, so `deliverApproval()` and `redeliverApprovals()` keep
 * working. Selection is refused, not guessed, when no candidate, no active Run,
 * a replaced attempt, a mismatched submission or several active Run attempts
 * could match; the thrown message names the exact reason.
 *
 * Declared `readonly` for the same reason as the legacy helper: it performs no
 * external effect, and the existing durable gate/signal keyed by the calling
 * task makes a rerun safe and idempotent. An approval that parked before a crash
 * therefore keeps its exact original signal instead of turning into manual
 * side-effect recovery.
 */
export function createLocalPiApprovalTool(
  options: LocalPiApprovalToolOptions,
): ToolRegistration<typeof LOCAL_APPROVAL_ARGUMENTS_SCHEMA> {
  const source = options?.binding;
  if (!source || typeof source.listCandidates !== 'function') {
    throw new Error('Local Pi approval requires a program-owned Run binding source');
  }
  const expiresInMs = options.expiresInMs ?? DEFAULT_LOCAL_APPROVAL_LIFETIME_MS;
  if (!Number.isSafeInteger(expiresInMs) || expiresInMs <= 0) {
    throw new Error('Local Pi approval requires a positive server-owned lifetime');
  }

  return defineIdempotentApprovalTool(defineTool({
    name: 'request_approval',
    description: 'Ask the user to approve one action before it is executed.',
    parameters: LOCAL_APPROVAL_ARGUMENTS_SCHEMA,
    replay: 'safe',
    async execute(args, api, context) {
      const resolved = await resolveLocalPiApproval({
        args, api, context, source, expiresInMs,
      });
      return resolved.status === 'decided' && resolved.decision
        ? localApprovalResult(resolved.gate, resolved.decision)
        : localApprovalPark(resolved.gate);
    },
  }));
}

/** The exact approved call, as the gate and signal recorded it. */
export interface ResolvedLocalPiApproval {
  readonly status: 'decided' | 'pending';
  readonly gate: ApprovalGateRecord;
  readonly decision?: ApprovalDecision;
}

export interface ResolveLocalPiApprovalInput {
  readonly args: LocalApprovalRequestArgs;
  readonly api: ToolExecutionApi;
  readonly context: HostContext;
  readonly source: LocalPiApprovalBindingSource;
  readonly expiresInMs: number;
}

/**
 * Select the exact accepted Run, record the owner gate and read the decision.
 *
 * This is the ONE approval implementation shared by `request_approval` and by
 * tools that must obtain approval for their own call before acting. The gate is
 * keyed by the calling task id and the decision is read from the same
 * `ApprovalSignal` the host delivers to, under the same key, so a tool that
 * parks here is discovered by `pendingRunApprovals()` exactly like the approval
 * tool and needs no second call or task identity.
 *
 * `pending` means the caller must park with `localApprovalPark(gate)`; the
 * returned gate identity is durable in the same commit that selected the Run.
 * A repeated call observes the same gate, so a rerun never rebinds it.
 */
export async function resolveLocalPiApproval(
  input: ResolveLocalPiApprovalInput,
): Promise<ResolvedLocalPiApproval> {
  const { args, api, context, source, expiresInMs } = input;
  const key = String(api.taskId);
  const createdAt = api.now();
  const gate = await api.commit(async tx => {
    const selection = await selectLocalPiApprovalBinding(tx, {
      conversationId: api.conversationId,
      taskId: api.taskId,
      callId: api.callId,
      candidates: await source.listCandidates(api.conversationId),
    });
    if (selection.status !== 'selected') {
      // Fail closed with the exact reason: no gate is written and no signal is
      // awaited, so an unbound call can never be approved by another Run.
      throw new Error(localPiApprovalSelectionMessage(selection));
    }
    const candidate = localApprovalGate(selection.binding, args, createdAt, expiresInMs);
    const doc = await tx.doc(ApprovalGateDoc);
    const existing = doc.gates?.[key];
    if (existing) {
      // A rerun after a crash must observe the same park. A gate that names
      // another attempt or call is never silently reused.
      if (!sameGateIdentity(existing, candidate)) {
        throw new Error('Local Pi approval gate was bound to another Run attempt');
      }
      // Copy out of the transaction draft: a 'latest' document's proxy is
      // settled once this commit stores, and must not escape it.
      return { ...existing };
    }
    doc.gates = { ...(doc.gates ?? {}), [key]: candidate };
    return candidate;
  }, context);

  const existingSignal = await api.readSignal(ApprovalSignal, key, context);
  if (existingSignal && 'value' in existingSignal) {
    return { status: 'decided', gate, decision: existingSignal.value as ApprovalDecision };
  }
  if (existingSignal?.kind === 'expired' || gate.expiresAt <= api.now()) {
    return { status: 'decided', gate, decision: { outcome: 'expired' } };
  }
  return { status: 'pending', gate };
}

/** Park exactly where `request_approval` parks, so the host delivers the same decision. */
export function localApprovalPark(gate: ApprovalGateRecord): ToolPark {
  return {
    kind: 'sleep',
    checkpoint: {
      approvalId: gate.approvalId,
      attemptId: gate.attemptId,
      ...(gate.runId === undefined ? {} : { runId: gate.runId }),
      ...(gate.requestId === undefined ? {} : { requestId: gate.requestId }),
      ...(gate.submissionId === undefined ? {} : { submissionId: gate.submissionId }),
      ...(gate.conversationId === undefined ? {} : { conversationId: gate.conversationId }),
      ...(gate.callId === undefined ? {} : { callId: gate.callId }),
    },
    until: gate.expiresAt,
    signals: [ApprovalSignal.key(String(gate.taskId))],
  };
}

function localApprovalGate(
  binding: LocalPiApprovalBinding,
  args: LocalApprovalRequestArgs,
  createdAt: number,
  expiresInMs: number,
): ApprovalGateRecord {
  return {
    taskId: binding.taskId,
    approvalId: binding.approvalId,
    attemptId: binding.attemptId,
    target: args.target,
    action: args.action,
    risk: args.risk,
    description: args.description,
    createdAt,
    expiresAt: createdAt + expiresInMs,
    runId: binding.runId,
    requestId: binding.requestId,
    submissionId: binding.submissionId,
    conversationId: binding.conversationId,
    callId: binding.callId,
  };
}

function sameGateIdentity(left: ApprovalGateRecord, right: ApprovalGateRecord): boolean {
  return left.approvalId === right.approvalId && left.attemptId === right.attemptId &&
    left.runId === right.runId && left.requestId === right.requestId &&
    left.submissionId === right.submissionId && left.conversationId === right.conversationId &&
    left.callId === right.callId && left.target === right.target && left.action === right.action &&
    left.risk === right.risk && left.description === right.description;
}

function localApprovalResult(
  gate: Pick<ApprovalGateRecord, 'approvalId' | 'attemptId' | 'runId' | 'requestId'>,
  decision: ApprovalDecision,
): ToolExecutionResult {
  return {
    output: [{ type: 'text', text: `${gate.approvalId}:${decision.outcome}` }],
    details: {
      approvalId: gate.approvalId,
      attemptId: gate.attemptId,
      ...(gate.runId === undefined ? {} : { runId: gate.runId }),
      ...(gate.requestId === undefined ? {} : { requestId: gate.requestId }),
      outcome: decision.outcome,
      ...(decision.note === undefined ? {} : { note: decision.note }),
    },
  };
}
