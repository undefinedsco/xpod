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
 *
 * `entitlement-required`, `quota-exhausted` and `concurrency-limit` come only
 * from a hosted (`hosting: 'cloud'`) device's admission: the account is not
 * enrolled, its compute/token allowance is used up, or it already has the
 * maximum number of hosted Runs in flight. They carry no price or upgrade path.
 */
export type TaskExecutorReasonCode =
  | 'not-installed'
  | 'review-missing'
  | 'upgrade-required'
  | 'capability-missing'
  | 'isolation-failed'
  | 'probe-inconclusive'
  | 'auth-unconfirmed'
  | 'scope-missing'
  | 'entitlement-required'
  | 'quota-exhausted'
  | 'concurrency-limit';

/**
 * Who provides the execution device.
 *
 * `user`: an installation the user runs (desktop, server, paired machine).
 * `cloud`: the deployment's own hosted execution location. Its Agent session
 * content is written to the user's Pod rather than kept on the device.
 * An absent value means `user`, so existing producers keep their meaning.
 */
export type TaskExecutionHosting = 'cloud' | 'user';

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

/**
 * Executor status projected for one authenticated device.
 *
 * `Runner` defaults to the wire string; the server may instantiate this with its
 * own runner union so catalog-approved workspace destinations stay typed.
 */
export interface DeviceTaskExecutors<Runner extends string = string> {
  deviceId: string;
  /** Declared provider of this device; UI renders by this field, never by device id. */
  hosting?: TaskExecutionHosting;
  /**
   * Present only when the whole device admits no new work for this account and
   * Pod, with the allowlisted cause (for example `entitlement-required`). Such a
   * device advertises no workspace; it is listed so the user sees why.
   */
  unavailable?: TaskExecutorReason;
  piWorkspace?: string;
  continuesPi?: true;
  acceptsTaskAssignments?: true;
  acceptsManagedSchedules?: true;
  executors: TaskExecutorStatus<Runner>[];
  workspaces?: { workspace: string; runner: TaskExecutorStatus<Runner>['runner'] }[];
}

export interface AiNativeExecutionDevice {
  deviceId: string;
  hosting?: TaskExecutionHosting;
  unavailable?: TaskExecutorReason;
  executors: readonly TaskExecutorStatus[];
}

/** The host exposes status only for execution devices authorized for the active Pod. */
export type AiNativeExecutionRead =
  | { state: 'ready'; devices: readonly AiNativeExecutionDevice[]; incomplete?: true }
  | { state: 'unavailable' };

export interface AiNativeExecutionCapability {
  list(signal: AbortSignal): Promise<AiNativeExecutionRead>;
}
