/**
 * Allowlisted, product-owned reason for an executor that cannot be selected.
 *
 * Producers set this from a fact they observed (review inventory, sandbox block,
 * missing ACP capability). It is deliberately a closed set: raw probe output,
 * commands, paths, credentials, stderr and vendor prose never cross this
 * boundary. The UI owns the localized wording for each code.
 *
 * `probe-inconclusive` is the neutral outcome for a probe that was admitted but
 * could not be confirmed (timeout, abort, malformed or missing response). It is
 * not evidence of an isolation failure, an unsupported version or a missing
 * capability.
 *
 * `auth-unconfirmed` and `scope-missing` are valid contract values, but a
 * producer may only emit them from an observed fact. Xpod treats vendor login as
 * unknown and filters unauthorized scopes before this projection, so the
 * AGY/Claude probes never emit them today; the projection must not guess them.
 */
export type TaskExecutorReasonCode =
  | 'not-installed'
  | 'review-missing'
  | 'upgrade-required'
  | 'capability-missing'
  | 'isolation-failed'
  | 'probe-inconclusive'
  | 'auth-unconfirmed'
  | 'scope-missing';

/** Structured reason; `code` is the only value allowed to reach the task UI. */
export interface TaskExecutorReason {
  readonly code: TaskExecutorReasonCode;
}

/**
 * Safe task UI status for a declared executor on the authenticated device.
 *
 * Each lifecycle fact is independent: `installed`, `probed`/`availability`
 * (sandboxed capability check), `authenticated` (vendor login, always unknown to
 * Xpod) and `verified` (a real controlled vendor turn). `reason` is an
 * allowlisted classification, never raw probe or vendor text.
 *
 * `Runner` lets a server keep its typed runner identifiers while a wire/UI
 * consumer accepts the serialized string form; the default is that wire string.
 */
export interface TaskExecutorStatus<Runner extends string = string> {
  runner: Runner;
  label: string;
  version?: string;
  installed: boolean;
  probed: boolean;
  availability: 'unavailable' | 'update-required' | 'unverified';
  authenticated: 'unknown';
  verified: false;
  quota: null;
  /** Present only for a known, non-selectable cause; omitted when unknown. */
  reason?: TaskExecutorReason;
  sessionRestore?: 'load' | 'resume' | 'single-turn';
}

/** Live ACP subagent concurrency configuration and slot usage on one device. */
export interface AcpConcurrencySnapshot {
  limit: number;
  defaultLimit: number;
  mode: 'auto' | 'custom';
  min: number;
  max: number;
  running: number;
  waitingInput: number;
  available: number;
}

/**
 * Executor status projected for one authenticated device.
 *
 * `Runner` defaults to the wire string; the server may instantiate this with its
 * own runner union so catalog-approved workspace destinations stay typed.
 */
export interface DeviceTaskExecutors<Runner extends string = string> {
  deviceId: string;
  piWorkspace?: string;
  continuesPi?: true;
  acceptsTaskAssignments?: true;
  acceptsManagedSchedules?: true;
  executors: TaskExecutorStatus<Runner>[];
  workspaces?: { workspace: string; runner: TaskExecutorStatus<Runner>['runner'] }[];
  concurrency?: AcpConcurrencySnapshot;
}

export interface AiNativeExecutionDevice {
  deviceId: string;
  executors: readonly TaskExecutorStatus[];
  concurrency?: AcpConcurrencySnapshot;
}

/** The host exposes status only for execution devices authorized for the active Pod. */
export type AiNativeExecutionRead =
  | { state: 'ready'; devices: readonly AiNativeExecutionDevice[]; incomplete?: true }
  | { state: 'unavailable' };

export interface AiNativeExecutionCapability {
  list(signal: AbortSignal): Promise<AiNativeExecutionRead>;
  setConcurrency?(
    maxConcurrentRuns: number | null,
    signal: AbortSignal,
    deviceId?: string,
  ): Promise<AcpConcurrencySnapshot>;
}
