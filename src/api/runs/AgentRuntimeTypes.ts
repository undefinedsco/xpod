import type { ResolvedAgentConfig } from '../../agents/config/types';
import type { AIConnectionInvocationConfig } from '../../agents/types';
import type { WorkspaceRef } from '../workspace/types';
import type { SwarmWorkerRole } from './SwarmTierPolicy';

import type {
  AcpConcurrencySnapshot,
  DeviceTaskExecutors as DeviceTaskExecutorsContract,
  TaskExecutorReason,
  TaskExecutorReasonCode,
  TaskExecutorStatus as TaskExecutorStatusContract,
} from '@undefineds.co/extension-host-contracts';

export type { AcpConcurrencySnapshot, TaskExecutorReason, TaskExecutorReasonCode } from '@undefineds.co/extension-host-contracts';

/** Runtime allowlist for a projection that crosses a process/UI boundary. */
const TASK_EXECUTOR_REASON_CODES: ReadonlySet<string> = new Set([
  'not-installed',
  'review-missing',
  'upgrade-required',
  'capability-missing',
  'isolation-failed',
  'probe-inconclusive',
  'auth-unconfirmed',
  'scope-missing',
] satisfies TaskExecutorReasonCode[]);

export function isTaskExecutorReasonCode(value: unknown): value is TaskExecutorReasonCode {
  return typeof value === 'string' && TASK_EXECUTOR_REASON_CODES.has(value);
}

/**
 * Project a declaration to the safe UI reason, or `undefined` when unproven.
 *
 * A selectable executor has no blocking reason. Use the producer's explicit
 * `reasonCode` when present, or report a missing executable or negotiated
 * capability when the declaration establishes that fact.
 */
export function taskExecutorReason(
  capability: ExternalAgentRuntimeCapability,
): TaskExecutorReason | undefined {
  if (isExternalAgentRuntimeSelectable(capability)) return undefined;
  if (isTaskExecutorReasonCode(capability.reasonCode)) return { code: capability.reasonCode };
  if (!capability.lifecycle.installed || !capability.executable) return { code: 'not-installed' };
  if (capability.lifecycle.probed && !hasRequiredAcpCapabilities(capability)) return { code: 'capability-missing' };
  return undefined;
}

/**
 * Classify a fail-closed supervisor block without exposing its message.
 *
 * Only the block code is used, never the message, details or command. A pinned
 * version mismatch means the reviewed release is stale; a launcher that cannot
 * be applied or whose runtime sandbox self-test failed is an isolation failure.
 * A version probe that fails before returning a version is inconclusive.
 * Other blocks identify review or installation gaps such as an invalid
 * descriptor or a replaced executable.
 */
export function taskExecutorReasonForLaunchBlock(code: string): TaskExecutorReasonCode {
  if (code === 'version-mismatch') return 'upgrade-required';
  if (code === 'version-probe-failed' || code === 'start-check-failed') return 'probe-inconclusive';
  if (code === 'sandbox-unavailable' || code === 'unsupported-platform' || code === 'probe-failed') {
    return 'isolation-failed';
  }
  return 'review-missing';
}

export type RunnerProtocol = 'pi' | 'acp';
/**
 * Registered ACP executors. `agy` is the official Antigravity CLI (`agy acp`)
 * and is an executor, not a synthetic model: it must never appear in
 * `/v1/models` or a provider pool.
 */
export type AcpRunnerType = 'agy' | 'codebuddy' | 'claude' | 'codex' | 'dsh';
export type RunnerType = 'pi' | AcpRunnerType;
export type AgentRole = 'superagent' | 'worker';

interface AcpExecution {
  label: string;
  requiresInstalledCapability: boolean;
  /** Runs on the owner's Xpod models instead of a vendor sign-in of its own. */
  xpodModels?: boolean;
}

const ACP_EXECUTION = {
  agy: { label: 'AGY', requiresInstalledCapability: true },
  codebuddy: { label: 'CodeBuddy', requiresInstalledCapability: false },
  claude: { label: 'Claude Code', requiresInstalledCapability: true },
  codex: { label: 'Codex', requiresInstalledCapability: false },
  dsh: { label: 'DeepSeek Harness', requiresInstalledCapability: true, xpodModels: true },
} satisfies Record<AcpRunnerType, AcpExecution>;

export function acpExecutorLabel(type: AcpRunnerType): string {
  return ACP_EXECUTION[type].label;
}

export function isAcpRunnerType(value: unknown): value is AcpRunnerType {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(ACP_EXECUTION, value);
}

export function requiresInstalledAcpCapability(type: AcpRunnerType): boolean {
  return ACP_EXECUTION[type].requiresInstalledCapability;
}

export function usesXpodModels(type: AcpRunnerType): boolean {
  const execution: AcpExecution = ACP_EXECUTION[type];
  return execution.xpodModels === true;
}

export function isRunnerType(value: unknown): value is RunnerType {
  return value === 'pi' || isAcpRunnerType(value);
}

/** A persisted `protocol:type` runner reference, parsed without falling back to Pi. */
export interface ParsedRunnerSelection {
  protocol: RunnerProtocol;
  type: RunnerType;
}

/**
 * Parse the persisted Task/Run runner reference.
 *
 * Unknown protocols/types and ACP-only executors paired with `pi` return
 * `undefined`, so callers fail closed instead of silently turning the
 * selection into Pi or another executor. A bare legacy `pi` reference is
 * accepted; `acp` always requires an explicit registered type.
 */
export function parseRunnerReference(reference: unknown): ParsedRunnerSelection | undefined {
  if (typeof reference !== 'string') {
    return undefined;
  }
  const value = reference.trim();
  if (value === 'pi' || value === 'pi:pi') {
    return { protocol: 'pi', type: 'pi' };
  }
  const parts = value.split(':');
  if (parts.length !== 2) {
    return undefined;
  }
  const [ protocol, type ] = parts;
  if ((protocol !== 'pi' && protocol !== 'acp') || !isAcpRunnerType(type)) {
    return undefined;
  }
  if (requiresInstalledAcpCapability(type) && protocol !== 'acp') {
    return undefined;
  }
  return { protocol, type };
}

/**
 * Capabilities Xpod can prove for an ACP executor.
 *
 * Only capabilities negotiated by `initialize` are declared; the base ACP v1
 * methods are always required for a usable turn. A real vendor tool turn,
 * permission round-trip or cancellation is never inferred from installation.
 */
export type AcpCapability =
  | 'acp.initialize'
  | 'acp.prompt'
  | 'acp.cancel'
  | 'acp.session_load'
  | 'acp.session_resume';

/** ACP v1 advertises replay and resume without replay independently. */
export function acpSessionRestoreCapabilities(agentCapabilities: unknown): AcpCapability[] {
  if (!agentCapabilities || typeof agentCapabilities !== 'object' || Array.isArray(agentCapabilities)) return [];
  const agent = agentCapabilities as { loadSession?: unknown; sessionCapabilities?: unknown };
  const canResume = agent.sessionCapabilities && typeof agent.sessionCapabilities === 'object' &&
    !Array.isArray(agent.sessionCapabilities) && (agent.sessionCapabilities as { resume?: unknown }).resume;
  return [
    ...(agent.loadSession === true ? ['acp.session_load' as const] : []),
    ...(canResume && typeof canResume === 'object' && !Array.isArray(canResume) ? ['acp.session_resume' as const] : []),
  ];
}

/**
 * Program-owned declaration of one external ACP executor.
 *
 * This is an executor catalog entry, not a model. `installed`/`probed` never
 * mean authenticated or verified: authentication belongs to the vendor CLI and
 * `verified` requires a real controlled vendor turn. A synthetic fixture can
 * only prove the probe path; it cannot set `verified`.
 */
export interface ExternalAgentRuntimeCapability {
  readonly id: AcpRunnerType;
  readonly protocol: 'acp';
  /** Immutable argv tail after the pinned executable. AGY is only `['acp']`. */
  readonly argv: readonly string[];
  readonly executable: {
    readonly id: string;
    readonly path: string;
    readonly version: string;
  } | null;
  /**
   * installed: trusted executable/version resolved, not yet probed.
   * available: sandboxed CLI help probe and ACP initialize handshake passed.
   * update-required: installed CLI does not expose the required ACP command/capability.
   * unavailable: not installed/pinned, or the supervised probe could not run.
   */
  readonly status: 'installed' | 'available' | 'update-required' | 'unavailable';
  readonly lifecycle: {
    readonly installed: boolean;
    /** Sandboxed CLI help probe and ACP `initialize` handshake both passed. */
    readonly probed: boolean;
    /** Authentication is owned by the vendor CLI; Xpod never guesses it. */
    readonly authenticated: 'unknown';
    /** Only a real controlled vendor turn may set this. Installation/probing cannot. */
    readonly verified: false;
  };
  readonly capabilities: readonly AcpCapability[];
  readonly missingCapabilities: readonly AcpCapability[];
  /** Capabilities advertised by the CLI that this version does not understand. */
  readonly unsupportedCapabilities: readonly string[];
  /**
   * Product-owned classification of why this executor cannot be selected.
   *
   * Set only from a fact the probe actually established; omitted when the cause
   * is unknown. `reason` remains an internal launch diagnostic and is never
   * projected into the task UI.
   */
  readonly reasonCode?: TaskExecutorReasonCode;
  readonly reason?: string;
}

export type TaskExecutorStatus = TaskExecutorStatusContract<`acp:${AcpRunnerType}`>;
export type DeviceTaskExecutors = DeviceTaskExecutorsContract<TaskExecutorStatus['runner']>;

/** Capabilities required before any ACP executor may be selected for a Run. */
export const REQUIRED_ACP_CAPABILITIES: readonly AcpCapability[] = Object.freeze([
  'acp.initialize',
  'acp.prompt',
  'acp.cancel',
]);

/**
 * A declaration is selectable only when the trusted executable is pinned and the
 * sandboxed help probe plus ACP initialize handshake both passed. Authentication
 * and real vendor verification are deliberately not part of this decision.
 */
export function isExternalAgentRuntimeSelectable(
  capability: ExternalAgentRuntimeCapability | undefined,
): boolean {
  if (!capability || capability.status !== 'available') {
    return false;
  }
  if (!capability.lifecycle.installed || !capability.lifecycle.probed || !capability.executable) {
    return false;
  }
  return hasRequiredAcpCapabilities(capability);
}

function hasRequiredAcpCapabilities(capability: ExternalAgentRuntimeCapability): boolean {
  return REQUIRED_ACP_CAPABILITIES.every((required) =>
    capability.capabilities.includes(required) && !capability.missingCapabilities.includes(required));
}

export type WorktreeSpec =
  | { mode: 'existing'; path: string }
  | { mode: 'create'; baseRef?: string; branch?: string };

/**
 * Canonical workspace reference for a Run.
 *
 * This is a workspace Container reference, not an execution config object.
 * Stable workspace metadata belongs on the Container .meta resource. Runners
 * resolve this reference into their own local cwd before starting the Agent Loop.
 */
export interface AgentRuntimeConfig {
  workspace: WorkspaceRef;
  /**
   * Optional execution policy for git workspaces. The workspace field still
   * points at the repo/workspace resource; this only selects the cwd used by a run.
   */
  worktree?: WorktreeSpec;
  /**
   * Stream idle cutoff for agent output. If no output arrives within this window,
   * the current streaming response ends.
   *
   * ACP turn execution treats silence as a failure only when this is set
   * explicitly; otherwise it uses a deliberately long default (~10 minutes) so
   * normal model reasoning or long tool steps are not killed. Tests that rely
   * on idle failure must set an explicit short value.
   */
  idleMs?: number;
  /**
   * How long to keep the stream open after an auth_required event.
   * Defaults to 5 minutes.
   */
  authWaitMs?: number;
  runner: {
    type: RunnerType;
    /**
     * pi: request-scoped pi AgentSession restored from Xpod Run/Thread/Message state.
     * acp: protocol adapter over JSON-RPC (Agent Client Protocol) stdio runners.
     */
    protocol?: RunnerProtocol;
    argv?: string[];
    allowCustomArgv?: boolean;
  };
  /**
   * Resolved non-secret agent profile from /agents/{agentId}/AGENTS.md + .meta.
   */
  agentConfig?: ResolvedAgentConfig;
  /**
   * Explicit runtime role for policy/tool isolation. Defaults to 'worker'.
   * When set to 'superagent', Pi enforces read-only permissionMode='plan'.
   */
  agentRole?: AgentRole;
  /**
   * Optional explicit model ID requested for this Run (used by ACP executors
   * that advertise their own model catalog via `session/new`).
   */
  model?: string;
  /**
   * Optional logical Swarm model tier (`helium`, `neon`, `carbon`, `hydrogen`,
   * `fast`, `balanced`, `strong`, etc.) resolved against the executor's live
   * model catalog when available.
   */
  modelTier?: string;
  /**
   * Optional Swarm worker role (`builder`, `verifier`, `scout`). Read-only
   * roles (`verifier`, `scout`) enforce read-only ACP session mode and
   * fail-closed denial of write/edit tool permission requests.
   */
  swarmRole?: SwarmWorkerRole;
  /**
   * Optional workspace-relative paths this worker is permitted to modify.
   */
  ownedPaths?: readonly string[];
  /**
   * Invocation-scoped Xpod AI Connection. Model runners fail closed without it;
   * raw Pod provider credentials must never be placed in agentConfig.
   */
  aiConnection?: AIConnectionInvocationConfig;
}

export type PersistedAgentRuntimeConfig = Omit<AgentRuntimeConfig, 'aiConnection'> & {
  aiConnection?: Omit<AIConnectionInvocationConfig, 'apiKey'>;
};

/**
 * Runtime config persisted with a Run is a non-secret binding description.
 * The API key is restored from the current execution context on each
 * initial or continuation invocation.
 */
export function toPersistedAgentRuntimeConfig(config: AgentRuntimeConfig): PersistedAgentRuntimeConfig {
  return deepScrubApiKey(config) as PersistedAgentRuntimeConfig;
}

export function withInvocationAiConnections<TContext>(
  config: AgentRuntimeConfig | PersistedAgentRuntimeConfig,
  context: TContext | undefined,
): AgentRuntimeConfig {
  const persisted = toPersistedAgentRuntimeConfig(config as AgentRuntimeConfig);
  const invocation = readInvocationAiConnections(context);
  return {
    ...persisted,
    ...(invocation ? {
      aiConnection: {
        ...persisted.aiConnection,
        ...invocation,
      },
    } : {}),
  } as AgentRuntimeConfig;
}

export function deepScrubApiKey<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => deepScrubApiKey(item)) as T;
  }
  if (!value || typeof value !== 'object' || value instanceof Date) {
    return value;
  }
  const output: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'apiKey') {
      continue;
    }
    output[key] = deepScrubApiKey(item);
  }
  return output as T;
}

function readInvocationAiConnections<TContext>(context: TContext | undefined): AIConnectionInvocationConfig | undefined {
  if (!context || typeof context !== 'object') {
    return undefined;
  }
  const candidate = (context as Record<string, unknown>).aiConnection;
  if (!candidate || typeof candidate !== 'object') {
    return undefined;
  }
  const value = candidate as Record<string, unknown>;
  if (
    typeof value.baseUrl !== 'string'
    || value.baseUrl.trim().length === 0
    || typeof value.apiKey !== 'string'
    || value.apiKey.trim().length === 0
  ) {
    return undefined;
  }
  return {
    baseUrl: value.baseUrl,
    apiKey: value.apiKey,
    ...(typeof value.model === 'string' && value.model.trim().length > 0 ? { model: value.model } : {}),
  };
}

/**
 * Allowlisted, product-owned cause for one terminal Run attempt.
 *
 * This is a closed set. Producers attach it from an observed protocol fact, and
 * it never carries vendor text, URLs, account/token data, a session id, prompt,
 * tool result or capture. Consumers must not derive it from a free-form message.
 *
 * `sign-in-required` means the supervised ACP executor answered the exact ACP
 * v1 `auth_required` code (-32000) on `session/new` or `session/prompt`. It is a
 * historical fact about that attempt, never the current vendor account status.
 * `sign-in-owner-review-required` means candidate publication preserved an existing
 * authorization; the owner must review it before retrying, without another code.
 * Older readers intentionally omit unknown reasons; they cannot display this
 * newer explanation until upgraded.
 */
export type AgentRuntimeFailureReason = 'sign-in-required' | 'sign-in-owner-review-required';

/** Runtime allowlist for a reason that crosses the local store/UI boundary. */
export function isAgentRuntimeFailureReason(value: unknown): value is AgentRuntimeFailureReason {
  return value === 'sign-in-required' || value === 'sign-in-owner-review-required';
}

export type AgentRuntimeEvent =
  | { type: 'text'; text: string }
  /**
   * One executor tool operation. `output` is true when it changed the Run's
   * workspace. Only this fact crosses the boundary: no tool name, path or text.
   */
  | { type: 'activity'; output: boolean }
  | { type: 'error'; message: string; failureReason?: AgentRuntimeFailureReason }
  | {
    type: 'waiting_runner';
    workspace: WorkspaceRef;
    message: string;
  }
  | {
    type: 'auth_required';
    method: string;
    url?: string;
    message?: string;
    options?: Array<{ label?: string; url?: string; method?: string }>;
  }
  | {
    type: 'tool_call';
    /** A request for human authority; the action has not been executed. */
    approval?: { target: string; action: string; risk: 'low' | 'medium' | 'high'; description: string };
    requestId: string;
    name: string;
    arguments: string;
  };
