import type { AcpModelObservation } from '../../runs/RunModelReceipt';
import { NATIVE_LOGIN_OWNER_REVIEW_MESSAGE, NativeLoginOwnerReviewRequiredError } from '../../runs/NativeLoginSession';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { getLoggerFor } from 'global-logger-factory';
import type {
  RequestPermissionOutcome,
  RequestPermissionRequest,
  RequestPermissionResponse,
  StopReason,
} from '@agentclientprotocol/sdk';
import type { WorkspaceRef } from '../../workspace/types';
import { packageBinArgv } from '../../../runtime/package-bins';
import { PACKAGE_ROOT } from '../../../runtime/package-root';
import {
  projectAnthropicCompatibleEnv,
  projectOpenAiCompatibleEnv,
  requireAiConnectionsRuntimeConfig,
} from '../../../runtime/safe-env';
import { GitWorktreeService } from './GitWorktreeService';
import { AcpRunner, AcpAuthenticationRequiredError, type AcpClientRequest } from './AcpRunner';
import {
  AcpHandshakeAbortedError,
  acpHandshakeBudget,
  acpHandshakeRequest,
  initializeAcpSession,
} from './AcpHandshake';
import { confirmAcpModel, type AcpModelState } from './AcpModelConfirmation';
import { CodexRuntimeProjector } from './CodexRuntimeProjector';
import type { ResolvedAgentConfig } from '../../../agents/config/types';
import type { AIConnectionInvocationConfig, McpServerConfig } from '../../../agents/types';
import { codexWireApi } from '../../service/provider-registry';
import { AgentProcessSupervisor, type AgentExecutableDescriptor, type AgentProcessLaunch, type AgentProcessPolicy } from '../../runs/AgentProcessSupervisor';
import type { ExternalAgentSessionBeginInput, ExternalAgentSessionStore } from '../../runs/ExternalAgentSessionStore';
import type { RunExecutionBackend, RunExecutionInput } from '../../runs/RunExecutionBackend';
import type {
  AcpRunnerType,
  AgentRuntimeConfig,
  AgentRuntimeEvent,
} from '../../runs/AgentRuntimeTypes';
import { acpSessionRestoreCapabilities, isAcpRunnerType, requiresInstalledAcpCapability } from '../../runs/AgentRuntimeTypes';
import {
  AcpSessionHistoryReplay,
  acpAgentMessageText,
  type AcpSessionHistoryLimits,
} from '../../runs/AcpSessionHistoryReplay';
import {
  safeAcpPermissionOutcome,
  withOwnedPathsPolicy,
  withReadOnlyWorkerPolicy,
} from '../../runs/RoutineWorkspaceApprovals';
import {
  defaultSwarmTierRegistry,
  getSwarmRolePolicy,
  type SwarmWorkerRole,
} from '../../runs/SwarmTierPolicy';

interface AgentRuntimeRunInput {
  runId?: string;
  threadId: string;
  prompt: string;
  config: AgentRuntimeConfig;
  context?: RunExecutionInput['context'];
  localExecution?: RunExecutionInput['localExecution'];
  /** In-process cancellation. Never serialized; the caller owns the AbortController. */
  signal?: AbortSignal;
}

/** Permission option as defined by ACP `session/request_permission`. */
export type AcpPermissionOption = RequestPermissionRequest['options'][number];

export interface AcpPermissionRequest {
  sessionId: string;
  requestId: string | number;
  /**
   * ACP `toolCall` payload, merged over the tool call state this session
   * already announced with `tool_call` / `tool_call_update` (the request itself
   * may carry only the id). The bridge owns presentation and policy.
   */
  toolCall: unknown;
  options: AcpPermissionOption[];
  /**
   * Set by the runtime, never by the agent: the executor process was launched
   * inside an OS sandbox whose runtime probe certified the workspace boundary.
   */
  outerSandbox?: true;
  /**
   * Set by the runtime from this turn's own output: the agent's most recent
   * message text before this request. It is the executor's own account, never
   * verified, and is shown only to the owner on the execution device.
   */
  recentAgentText?: string;
  /**
   * Set by the device's launch policy, never by the agent: the real paths of
   * the Run's workspace and the executor's private temporary directory.
   */
  workspaceRoots?: { readonly workspace: string; readonly scratch?: string };
}

/**
 * Official ACP `RequestPermissionResponse.outcome`.
 *
 * A bridge that cannot decide must return `{ outcome: 'cancelled' }` (or
 * `undefined`/`null`, which the runtime maps to a safe rejection).
 */
export type AcpPermissionOutcome = RequestPermissionOutcome;

/**
 * Injectable upper-layer approval contract.
 *
 * Implementations must resolve only after a real decision. The runtime never
 * auto-approves; without a bridge it replies with the safest protocol option
 * (reject if offered, otherwise cancelled).
 */
export interface AcpPermissionBridge {
  requestPermission(request: AcpPermissionRequest, signal: AbortSignal): Promise<AcpPermissionOutcome | null | undefined>
    | AcpPermissionOutcome | null | undefined;
  /** The response frame reached stdin; the agent may still fail before acting. */
  responseWritten?(request: AcpPermissionRequest, outcome: AcpPermissionOutcome): void | Promise<void>;
}

interface AcpSupervisedScope {
  runnerType: AcpRunnerType;
  runId?: string;
  threadId: string;
  workspace: WorkspaceRef;
  worktree: AgentRuntimeConfig['worktree'];
  context: RunExecutionInput['context'];
  localExecution: RunExecutionInput['localExecution'];
  signal: AbortSignal;
  /** Set only after a completed sign-in: relaunch the attempt this turn already claimed. */
  continuesAttempt?: true;
}

interface AcpNativeSessionOwner {
  store: Pick<ExternalAgentSessionStore, 'begin' | 'commit' | 'read'>;
  attempt: ExternalAgentSessionBeginInput;
}

interface AcpSupervisedLaunch {
  policy: AgentProcessPolicy;
  nativeSession?: AcpNativeSessionOwner;
  permissionBridge?: AcpPermissionBridge;
  sessionConfig?: Omit<ResolvedAgentConfig, 'permissionMode' | 'allowedTools'>;
}

export interface AcpAgentRuntimeOptions {
  /** The deployment authorizes the Run and resolves its workspace and native session together. */
  supervised?: {
    resolveLaunch(input: AcpSupervisedScope): Promise<AcpSupervisedLaunch | undefined> | AcpSupervisedLaunch | undefined;
    supervisor?: Pick<AgentProcessSupervisor, 'launch'>;
    validateDescriptor?(descriptor: AgentProcessPolicy['descriptor']): string | undefined;
    /**
     * Refuse a supervised turn whose resolved agent configuration carries MCP
     * servers. Defaults to `false`.
     *
     * A deployment enables this when its executor cannot accept session MCP
     * configuration at all. The turn fails before any executor process or ACP
     * session (including `session/new`, `session/load` and `session/resume`) is
     * started. The refusal is a fixed reason: server names, commands, URLs, env
     * and headers are never inspected or copied into a message or log.
     */
    rejectSessionMcp?: boolean;
  };
  worktreeRootDirName?: string;
  permissionBridge?: AcpPermissionBridge;
  /** Bounds for one in-memory replayed history; defaults are fixed and bounded. */
  sessionHistoryLimits?: Partial<AcpSessionHistoryLimits>;
  /** How long to wait for the agent to honor `session/cancel` before killing. */
  cancelGraceMs?: number;
  /** How long shutdown may take before escalating to SIGKILL. */
  shutdownGraceMs?: number;
  /**
   * Total bound for the `initialize` + `session/new` handshake. A runner that
   * never answers is reclaimed instead of hanging the turn (or keeping the
   * caller's abort from interrupting startup).
   */
  initTimeoutMs?: number;
  /** Injectable git boundary for worktree resolution (tests use a stub). */
  git?: Pick<GitWorktreeService, 'assertGitRepo' | 'createWorktree'>;
  /**
   * Transport bounds forwarded to {@link AcpRunner}. Defaults are deliberately
   * generous; tests set smaller values to exercise the failure paths.
   */
  stdoutFrameLimitBytes?: number;
  maxPendingRequests?: number;
  maxOutgoingBufferedBytes?: number;
  /**
   * Bound for events buffered while the consumer is slower than the agent.
   * Exceeding either limit drops the backlog, emits one fixed diagnostic and
   * kills the turn's process group. Defaults: 4096 events / 16 MiB.
   */
  maxBufferedEvents?: number;
  maxBufferedEventBytes?: number;
}

const DEFAULT_CANCEL_GRACE_MS = 2_000;
const DEFAULT_SHUTDOWN_GRACE_MS = 1_000;
/**
 * Normal agent reasoning can stay silent for minutes before the first token or
 * between tool steps. Only an explicit `idleMs` (or this deliberately long
 * default) turns silence into an idle failure.
 */
const DEFAULT_PROMPT_IDLE_MS = 10 * 60_000;
/**
 * How long one permission request waits for its owner. They may be away from
 * every screen, so it lasts overnight; the turn only waits meanwhile.
 */
export const OWNER_PERMISSION_WAIT_MS = 12 * 60 * 60_000;
const DEFAULT_MAX_BUFFERED_EVENTS = 4_096;
const DEFAULT_MAX_BUFFERED_EVENT_BYTES = 16 * 1024 * 1024;

/**
 * Fixed refusal for a supervised launch that opted out of session MCP servers.
 *
 * This text is intentionally independent of the configured servers: names,
 * commands, URLs, env and headers must never be copied into an event or log.
 */
const SESSION_MCP_REJECTED_REASON =
  'This supervised ACP executor cannot accept MCP servers in its session configuration; '
  + 'remove the MCP servers from the agent configuration before running';

/** Sent after a sign-in when the interrupted prompt had already run tools, so its work is not repeated. */
const CONTINUE_AFTER_SIGN_IN_PROMPT =
  'The sign-in expired while you were working and has been renewed. '
  + 'Continue the previous request from where you stopped; do not repeat steps that already finished.';

/** Official ACP `StopReason` values that represent a completed turn. */
const COMPLETED_STOP_REASONS: ReadonlySet<StopReason> = new Set([ 'end_turn', 'max_tokens', 'max_turn_requests' ]);

interface PromptResult {
  stopReason?: StopReason;
}

type PromptOutcome =
  | { kind: 'result'; result: PromptResult }
  | { kind: 'error'; error: Error };

type CancelInterrupt =
  | { kind: 'timeout' }
  | { kind: 'exit'; code: number | null; signal?: string }
  | { kind: 'error'; error: Error };

type PromptInterrupt =
  | { kind: 'aborted' }
  | { kind: 'idle' }
  | { kind: 'transport'; message: string }
  | { kind: 'exit'; code: number | null; signal?: string };

/**
 * Request-scoped ACP Agent Runtime.
 *
 * This class intentionally keeps no per-thread runner/session map. Durable
 * conversation state belongs in the Pod; each invocation starts an ACP runner,
 * creates one ACP session, runs exactly one `session/prompt` turn, then stops
 * the runner.
 */
export class AcpAgentRuntime implements RunExecutionBackend {
  private readonly logger = getLoggerFor(this);
  private readonly git: Pick<GitWorktreeService, 'assertGitRepo' | 'createWorktree'>;
  private readonly codexProjector = new CodexRuntimeProjector();
  private readonly supervisor?: Pick<AgentProcessSupervisor, 'launch'>;

  public constructor(
    private readonly options: AcpAgentRuntimeOptions = {},
  ) {
    this.git = options.git ?? new GitWorktreeService();
    if (options.supervised) {
      this.supervisor = options.supervised.supervisor ?? new AgentProcessSupervisor();
    }
  }

  public async *start(input: RunExecutionInput): AsyncIterable<AgentRuntimeEvent> {
    if (input.signal?.aborted) return;
    if (input.config.runner.protocol !== 'acp' || !this.options.supervised) {
      yield { type: 'error', message: 'ACP Run requires a supervised native session binding' };
      return;
    }
    const refusal = this.installedSelectionViolation(input.config);
    if (refusal) {
      yield { type: 'error', message: refusal };
      return;
    }
    yield* this.runTurn(input, true);
  }

  public async *run(input: AgentRuntimeRunInput): AsyncIterable<AgentRuntimeEvent> {
    yield* this.runTurn(input, false);
  }

  /**
   * One turn, paused at most once for the owner to sign in again.
   *
   * The process that lost its sign-in is fully reclaimed before the owner is
   * asked. A completed sign-in relaunches the same execution attempt; any other
   * result reports the original typed failure.
   */
  private async *runTurn(input: AgentRuntimeRunInput, requireNativeSession: boolean): AsyncIterable<AgentRuntimeEvent> {
    const signIn = input.localExecution?.signIn;
    let signInRequired: AgentRuntimeEvent | undefined;
    let usedTools = false;
    for await (const event of this.runProcess(input, requireNativeSession)) {
      if (signIn && event.type === 'error' && event.failureReason === 'sign-in-required') {
        signInRequired = event;
        continue;
      }
      usedTools ||= event.type === 'activity' || event.type === 'tool_call';
      yield event;
    }
    if (!signIn || !signInRequired) return;
    let ownerReview: NativeLoginOwnerReviewRequiredError | undefined;
    const signedIn = !input.signal?.aborted && await signIn(input.signal).catch(error => {
      if (error instanceof NativeLoginOwnerReviewRequiredError) ownerReview = error;
      return false;
    });
    if (input.signal?.aborted) return;
    if (!signedIn) {
      yield ownerReview ? { type: 'error', failureReason: 'sign-in-owner-review-required', message: NATIVE_LOGIN_OWNER_REVIEW_MESSAGE } : signInRequired;
      return;
    }
    yield* this.runProcess(usedTools ? { ...input, prompt: CONTINUE_AFTER_SIGN_IN_PROMPT } : input, requireNativeSession, true);
  }

  private async *runProcess(input: AgentRuntimeRunInput, requireNativeSession: boolean,
    continuesAttempt = false): AsyncIterable<AgentRuntimeEvent> {
    const { threadId, prompt, config, signal } = input;

    if (signal?.aborted) {
      return;
    }

    if (config.runner.protocol && config.runner.protocol !== 'acp') {
      throw new Error(`Unsupported runner protocol: ${config.runner.protocol}. Only 'acp' is supported.`);
    }
    if (!isAcpRunnerType(config.runner.type)) {
      throw new Error(`Unsupported ACP runner type: ${String(config.runner.type)}`);
    }
    // The caller's resolved agent profile may still carry MCP servers that a
    // supervised deployment explicitly refuses. Check before resolving any
    // worktree or launch authorization so no executor work begins.
    const mcpRefusal = this.sessionMcpViolation(config.agentConfig);
    if (mcpRefusal) {
      yield { type: 'error', message: mcpRefusal };
      return;
    }
    const refusal = this.installedSelectionViolation(config);
    if (refusal) throw new Error(refusal);

    const runner = new AcpRunner();

    // The caller's signal and an early consumer stop both end the turn through
    // the same cancellation path.
    const controller = new AbortController();
    const abortFromCaller = (): void => controller.abort();
    signal?.addEventListener('abort', abortFromCaller, { once: true });

    let queueClosed = false;
    const queue = new AsyncPushQueue<AgentRuntimeEvent>({
      maxEvents: Math.max(1, this.options.maxBufferedEvents ?? DEFAULT_MAX_BUFFERED_EVENTS),
      maxBytes: Math.max(1, this.options.maxBufferedEventBytes ?? DEFAULT_MAX_BUFFERED_EVENT_BYTES),
      onOverflow: () => {
        if (queueClosed) return;
        // A slow consumer must not grow host memory. Drop the backlog, keep the
        // one fixed diagnostic, interrupt the turn and reclaim the group.
        queueClosed = true;
        controller.abort();
        runner.forceKill();
        queue.closeWith({
          type: 'error',
          message: 'ACP event buffer limit exceeded while the consumer was slow; '
            + 'the turn was interrupted and its process group was killed',
        });
      },
    });

    const idleMs = config.idleMs ?? DEFAULT_PROMPT_IDLE_MS;
    const cancelGraceMs = this.options.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;
    let runPromise: Promise<void> | undefined;
    let sessionOwner: AcpNativeSessionOwner | undefined;
    let previousSession: string | null | undefined;
    let permissionBridge = this.options.permissionBridge;
    let sessionConfig = config.agentConfig;
    let outerSandbox = false;
    let reviewedCodexModel = false;

    try {
      const transport = {
        stdoutFrameLimitBytes: this.options.stdoutFrameLimitBytes,
        maxPendingRequests: this.options.maxPendingRequests,
        maxOutgoingBufferedBytes: this.options.maxOutgoingBufferedBytes,
      };
      let workdir: string;
      const supervised = this.options.supervised;
      if (supervised) {
        const authorized = await supervised.resolveLaunch({
          runnerType: config.runner.type, runId: input.runId, threadId, workspace: config.workspace,
          worktree: config.worktree, context: input.context, localExecution: input.localExecution, signal: controller.signal,
          ...(continuesAttempt && { continuesAttempt }),
        });
        if (controller.signal.aborted) return;
        if (!authorized || !this.supervisor) {
          throw new Error('Supervised ACP launch requires an authorized workspace');
        }
        const { policy, nativeSession } = authorized;
        // The deployment may replace the caller's session configuration. Refuse
        // the resolved one before the attempt is claimed, the process is
        // launched, or any new/load/resume session request is written.
        const resolvedMcpRefusal = this.sessionMcpViolation(authorized.sessionConfig);
        if (resolvedMcpRefusal) throw new Error(resolvedMcpRefusal);
        if ((requireNativeSession || requiresInstalledAcpCapability(config.runner.type)) && !nativeSession) {
          throw new Error('ACP Run requires a supervised native session binding');
        }
        const violation = supervised.validateDescriptor?.(policy.descriptor);
        if (violation) throw new Error(`ACP launch policy was refused: ${violation}`);
        if (!path.isAbsolute(policy.workdir)) throw new Error('Supervised ACP workspace must be an absolute path');
        workdir = await fs.promises.realpath(policy.workdir);
        if (controller.signal.aborted) return;
        permissionBridge = authorized.permissionBridge;
        sessionConfig = authorized.sessionConfig;
        sessionOwner = nativeSession;
        if (sessionOwner) {
          const begin = sessionOwner.store.begin(sessionOwner.attempt);
          if (begin.status !== (continuesAttempt ? 'duplicate' : 'claimed')) throw new Error('ACP execution attempt is no longer available');
          previousSession = begin.binding.nativeSessionId;
        }
        if (input.localExecution?.requiresExistingSession && !previousSession) {
          throw new Error('The recorded native ACP session is unavailable');
        }
        const launch = await this.supervisor.launch({ ...policy, workdir });
        if (launch.status === 'blocked') {
          if (controller.signal.aborted) return;
          throw new Error(`Supervised ACP launch blocked (${launch.code})`);
        }
        try {
          if (controller.signal.aborted) {
            await launch.terminate('SIGKILL');
            return;
          }
          runner.attachSupervised(launch, transport);
          outerSandbox = isCertifiedOsSandbox(launch);
          reviewedCodexModel = isReviewedCodexModelLaunch(config.runner.type, policy.descriptor, launch);
        } catch (error) {
          await launch.terminate('SIGKILL');
          throw error;
        }
      } else {
        workdir = await this.resolveWorkdir(threadId, config.workspace, config);
        if (controller.signal.aborted) return;
        runner.start({ ...this.resolveLegacyLaunch(config, threadId, workdir), ...transport });
      }

      const opened = await this.createSession(runner, workdir, {
        agentConfig: sessionConfig,
        signal: controller.signal,
        previousSession,
        model: config.model,
        reviewedCodexModel,
        requireModelConfirmation: Boolean(input.localExecution && config.model?.trim()),
        modelTier: config.modelTier,
        swarmRole: config.swarmRole,
      });
      const sessionId = opened.sessionId;
      const swarmRolePolicy = config.swarmRole ? getSwarmRolePolicy(config.swarmRole) : undefined;
      if (swarmRolePolicy?.readOnly) {
        permissionBridge = withReadOnlyWorkerPolicy(permissionBridge);
      } else if (config.ownedPaths?.length) {
        permissionBridge = withOwnedPathsPolicy(permissionBridge, workdir, config.ownedPaths);
      }

      // Abort may arrive while initialize/session-new is in flight. Do not
      // start a prompt for a turn the caller already cancelled.
      if (controller.signal.aborted) {
        return;
      }
      if (sessionOwner) {
        const settled = sessionOwner.store.commit({ ...sessionOwner.attempt, nativeSessionId: sessionId });
        if (settled.status !== 'committed' && settled.status !== 'duplicate') {
          throw new Error('ACP execution attempt was replaced before its session was confirmed');
        }
      }

      let promptCompleted = false;
      runPromise = this.runPrompt(runner, sessionId, prompt, {
        idleMs,
        authWaitMs: Math.max(config.authWaitMs ?? 300_000, config.idleMs ?? 0),
        // The bridge ends an unanswered request itself; the turn must still be there then.
        permissionWaitMs: Math.max(config.authWaitMs ?? OWNER_PERMISSION_WAIT_MS + 60_000, config.idleMs ?? 0),
        cancelGraceMs,
        signal: controller.signal,
        permissionBridge,
        outerSandbox,
        queue,
        history: opened.replay,
        workdir,
        onCompleted: () => { promptCompleted = true; },
      }).catch((error) => {
        queue.push(this.errorEvent(error));
        queue.close();
      });

      for await (const event of queue.iterate()) {
        if (sessionOwner && sessionOwner.store.read(sessionOwner.attempt.attemptId).status !== 'current') return;
        yield event;
      }
      await runPromise;
      const confirmedSession = sessionOwner?.store.read(sessionOwner.attempt.attemptId);
      if (requireNativeSession && promptCompleted && !controller.signal.aborted &&
          confirmedSession?.status === 'current' && confirmedSession.binding.nativeSessionId === sessionId &&
          confirmedSession.binding.sessionAttemptId === sessionOwner?.attempt.attemptId) {
        input.localExecution?.confirmTurnCompleted?.(opened.modelObservation);
      }
    } catch (error: any) {
      // A caller abort during the handshake is a cancellation, not a failure.
      if (error instanceof AcpHandshakeAbortedError) {
        this.logger.debug('ACP handshake cancelled by caller');
        return;
      }
      const message = this.formatError(error);
      this.logger.warn(`ACP agent runtime failed: ${message}`);
      yield this.errorEvent(error);
    } finally {
      signal?.removeEventListener('abort', abortFromCaller);
      // A consumer that stops early (e.g. a steering tool_call) ends the turn
      // through session/cancel instead of leaving it running. Wait for
      // runPrompt to send session/cancel and spend its bounded grace window
      // before the shutdown below escalates to SIGTERM/SIGKILL.
      controller.abort();
      if (runPromise) {
        await this.settleBeforeShutdown(runPromise, cancelGraceMs);
      }
      queue.close();
      // Reclaim the whole process group; cancellation must not leave orphans.
      await runner.shutdown(this.options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS);
    }
  }

  /**
   * Wait for an in-flight prompt to finish its cancellation handshake, bounded
   * so a misbehaving agent cannot keep the generator from returning.
   */
  private async settleBeforeShutdown(runPromise: Promise<void>, cancelGraceMs: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, Math.max(0, cancelGraceMs) + 250);
    });
    try {
      await Promise.race([ runPromise.catch(() => undefined), timeout ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async createSession(
    runner: AcpRunner,
    workdir: string,
    input: {
      agentConfig?: ResolvedAgentConfig;
      signal?: AbortSignal;
      previousSession?: string | null;
      model?: string;
      modelTier?: string;
      requireModelConfirmation?: boolean;
      reviewedCodexModel?: boolean;
      swarmRole?: SwarmWorkerRole;
    },
  ): Promise<{ sessionId: string; replay?: AcpSessionHistoryReplay; modelObservation?: AcpModelObservation }> {
    const { agentConfig, signal, previousSession, model, modelTier, swarmRole } = input;
    // One total budget for initialize + session/new (+ optional set_model/set_mode), not one per request.
    const handshake = acpHandshakeBudget(this.options.initTimeoutMs);

    const initialize = await initializeAcpSession(runner, handshake, signal);

    const sessionParams: Record<string, unknown> = { cwd: workdir };
    if (agentConfig) {
      sessionParams.mcpServers = Object.keys(agentConfig.mcpServers).length > 0
        ? this.convertMcpServersForAcp(agentConfig.mcpServers)
        : [];
      if (agentConfig.systemPrompt) sessionParams.systemPrompt = agentConfig.systemPrompt;
      if (agentConfig.skillsContent) sessionParams.appendSystemPrompt = agentConfig.skillsContent;
      if (agentConfig.maxTurns) sessionParams.maxTurns = agentConfig.maxTurns;
      if (agentConfig.disallowedTools) sessionParams.disallowedTools = agentConfig.disallowedTools;
      if (!this.options.supervised) {
        if (agentConfig.allowedTools) sessionParams.allowedTools = agentConfig.allowedTools;
        if (agentConfig.permissionMode) sessionParams.permissionMode = agentConfig.permissionMode;
      }
    } else {
      sessionParams.mcpServers = [];
    }

    if (previousSession !== undefined && previousSession !== null) {
      const restore = acpSessionRestoreCapabilities(initialize.agentCapabilities);
      const method = restore.includes('acp.session_load') ? 'session/load'
        : restore.includes('acp.session_resume') ? 'session/resume' : undefined;
      if (!method) {
        throw new Error('ACP agent cannot load its recorded native session');
      }
      // `session/load` replays the whole conversation as ordinary session
      // updates before it answers. Those updates are reduced in memory only:
      // they are never queued as live events, persisted, or turned into
      // approvals. `session/resume` must not replay at all.
      const replay = method === 'session/load'
        ? this.beginHistoryReplay(runner, previousSession)
        : undefined;
      try {
        const loaded = await acpHandshakeRequest<AcpSessionResponse>(runner, method, {
          cwd: workdir, mcpServers: sessionParams.mcpServers, sessionId: previousSession,
        }, signal, handshake);
        if (!loaded || typeof loaded !== 'object' || Array.isArray(loaded)) {
          throw new Error(`ACP agent returned an invalid ${method} result`);
        }
        // Seal before the prompt starts so no late replay update can be mistaken
        // for live output of the new turn. The live turn keeps only replay
        // message ids: its history text is display-only and already dropped.
        replay?.replay.sealForLiveTurn();
        const modelObservation = await this.applySessionPreferences(runner, previousSession, loaded, {
          requireModelConfirmation: input.requireModelConfirmation,
          reviewedCodexModel: input.reviewedCodexModel,
          requestedModel: model?.trim() || agentConfig?.model?.trim() || undefined,
          requestedTier: modelTier?.trim() || undefined,
          swarmRole,
          signal,
          handshake,
        });
        return { sessionId: previousSession, replay: replay?.replay, modelObservation };
      } catch (error) {
        replay?.replay.fail();
        throw error;
      } finally {
        replay?.detach();
      }
    }

    const newSession = await acpHandshakeRequest<AcpSessionResponse & { sessionId: string }>(
      runner,
      'session/new',
      sessionParams,
      signal,
      handshake,
    );
    if (!newSession?.sessionId) {
      throw new Error('ACP session/new did not return sessionId');
    }
    const modelObservation = await this.applySessionPreferences(runner, newSession.sessionId, newSession, {
      requireModelConfirmation: input.requireModelConfirmation,
      reviewedCodexModel: input.reviewedCodexModel,
      requestedModel: model?.trim() || agentConfig?.model?.trim() || undefined,
      requestedTier: modelTier?.trim() || undefined,
      swarmRole,
      signal,
      handshake,
    });
    return { sessionId: newSession.sessionId, modelObservation };
  }

  /**
   * Apply declarative model/tier and read-only role preferences onto an open ACP
   * session using standard ACP `session/set_model` and `session/set_mode` calls
   * when advertised by the executor's session response.
   */
  private async applySessionPreferences(
    runner: AcpRunner,
    sessionId: string,
    session: AcpSessionResponse,
    options: {
      requestedModel?: string;
      requireModelConfirmation?: boolean;
      reviewedCodexModel?: boolean;
      requestedTier?: string;
      swarmRole?: SwarmWorkerRole;
      signal?: AbortSignal;
      handshake: ReturnType<typeof acpHandshakeBudget>;
    },
  ): Promise<AcpModelObservation | undefined> {
    const { requestedModel, requestedTier, swarmRole, signal, handshake } = options;

    if (!options.requireModelConfirmation && (requestedModel || requestedTier)) {
      const availableModels = Array.isArray(session.models?.availableModels)
        ? session.models.availableModels
          .map((entry) => (entry && typeof entry.modelId === 'string' ? entry.modelId.trim() : ''))
          .filter((id) => id.length > 0)
        : [];
      const currentModelId = typeof session.models?.currentModelId === 'string'
        ? session.models.currentModelId.trim()
        : undefined;
      if (availableModels.length > 0) {
        const match = defaultSwarmTierRegistry.resolveModel({
          requestedModel,
          tier: requestedTier,
          availableModels,
        });
        const selected = match.model;
        if ((match.matchedBy === 'explicit' || match.matchedBy === 'tier') && selected) {
          if (!availableModels.includes(selected)) {
            this.logger.warn(`Requested ACP model "${selected}" is not advertised by this session; keeping default model`);
          } else if (selected !== currentModelId) {
            try {
              await acpHandshakeRequest(runner, 'session/set_model', {
                sessionId,
                modelId: selected,
              }, signal, handshake);
              this.logger.info(`Applied ACP session model "${selected}" (matchedBy=${match.matchedBy}${match.tier ? `, tier=${match.tier}` : ''})`);
            } catch (error) {
              if (isMethodNotFoundError(error)) {
                this.logger.warn(`ACP executor does not implement session/set_model; keeping default model`);
              } else {
                throw error;
              }
            }
          }
        }
      }
    }

    let modeChanged = false;
    const rolePolicy = swarmRole ? getSwarmRolePolicy(swarmRole) : undefined;
    if (rolePolicy?.readOnly) {
      const availableModes = Array.isArray(session.modes?.availableModes)
        ? session.modes.availableModes
          .map((entry) => (entry && typeof entry.id === 'string' ? entry.id.trim() : ''))
          .filter((id) => id.length > 0)
        : [];
      const currentModeId = typeof session.modes?.currentModeId === 'string'
        ? session.modes.currentModeId.trim()
        : undefined;
      if (availableModes.includes('plan') && currentModeId !== 'plan') {
        try {
          await acpHandshakeRequest(runner, 'session/set_mode', {
            sessionId,
            modeId: 'plan',
          }, signal, handshake);
          modeChanged = true;
          this.logger.info(`Applied ACP read-only session mode "plan" for swarmRole=${swarmRole}`);
        } catch (error) {
          if (isMethodNotFoundError(error)) {
            this.logger.warn(`ACP executor does not implement session/set_mode; relying on permission enforcement`);
          } else {
            throw error;
          }
        }
      }
    }
    if (options.requireModelConfirmation) {
      if (!requestedModel) throw new Error('Missing required ACP model');
      return confirmAcpModel(runner, sessionId, session, requestedModel, modeChanged, signal, handshake, options.reviewedCodexModel);
    }
  }

  /**
   * Attach the display-only replay listener before `session/load` is written.
   *
   * The listener only forwards notifications into the bounded history channel.
   * It registers no request handler, so a permission request that arrives
   * during replay is answered with a protocol "unsupported" by the transport
   * and can never create an approval or execute a historical tool.
   */
  private beginHistoryReplay(
    runner: AcpRunner,
    sessionId: string,
  ): { replay: AcpSessionHistoryReplay; detach: () => void } {
    const replay = new AcpSessionHistoryReplay(sessionId, {
      limits: this.options.sessionHistoryLimits,
    });
    const onNotification = (method: string, params: unknown): void => replay.accept(method, params);
    runner.on('notification', onNotification);
    return { replay, detach: () => runner.off('notification', onNotification) };
  }

  private async runPrompt(
    runner: AcpRunner,
    sessionId: string,
    prompt: string,
    options: {
      idleMs: number;
      authWaitMs: number;
      permissionWaitMs: number;
      cancelGraceMs: number;
      signal?: AbortSignal;
      permissionBridge?: AcpPermissionBridge;
      /** The process runs inside a probe-certified OS sandbox. */
      outerSandbox?: boolean;
      queue: AsyncPushQueue<AgentRuntimeEvent>;
      onCompleted(): void;
      /** The sealed history replay; late copies of it are not live output. */
      history?: AcpSessionHistoryReplay;
      /** Real path of the session's working directory; only edits inside it count as output. */
      workdir: string;
    },
  ): Promise<void> {
    const { idleMs, authWaitMs, permissionWaitMs, cancelGraceMs, signal, permissionBridge, outerSandbox, queue, history, workdir } = options;

    let settled = false;
    let idleTimer: NodeJS.Timeout | undefined;
    let resolveInterrupt!: (resolution: PromptInterrupt) => void;
    const interrupt = new Promise<PromptInterrupt>((resolve) => {
      resolveInterrupt = resolve;
    });
    const pendingPermissions = new Map<string | number, AcpClientRequest>();
    const announcedToolCalls = new Map<string, Record<string, unknown>>();
    // The agent's latest message text; a tool call ends it, the next text starts a new one.
    let recentAgentText = '';
    let agentTextEnded = false;
    const permissionLifetime = new AbortController();
    let promptOutcome: Promise<PromptOutcome> | undefined;

    const cleanup = (): void => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
      runner.off('notification', onNotification);
      runner.off('request', onRequest);
      runner.off('exit', onExit);
      runner.off('transportError', onTransportError);
      signal?.removeEventListener('abort', onAbort);
    };

    const settle = (value: PromptInterrupt): void => {
      if (settled) return;
      settled = true;
      permissionLifetime.abort();
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
      resolveInterrupt(value);
    };

    const bumpIdle = (ms: number = idleMs): void => {
      if (settled) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => settle({ kind: 'idle' }), ms);
      idleTimer.unref?.();
    };

    const respondToPendingPermissions = (outcome: AcpPermissionOutcome): void => {
      // Official RequestPermissionResponse: { outcome: RequestPermissionOutcome }.
      for (const request of pendingPermissions.values()) {
        request.respond({ outcome });
      }
      pendingPermissions.clear();
    };

    const onAbort = (): void => {
      settle({ kind: 'aborted' });
      respondToPendingPermissions({ outcome: 'cancelled' });
    };

    const onExit = (code: number | null, exitSignal?: string): void => {
      settle({ kind: 'exit', code, signal: exitSignal });
    };

    // A bound violation in the transport is a protocol-level abort, not a
    // completed turn. The runner has already SIGKILLed the group; settle here
    // so the turn reports one fixed, non-secret diagnostic.
    const onTransportError = (message: string): void => {
      settle({ kind: 'transport', message });
    };

    const onRequest = (req: AcpClientRequest): void => {
      if (!req || typeof req.method !== 'string') return;

      if (req.method === 'session/request_permission') {
        if (pendingPermissions.has(req.id)) {
          settle({ kind: 'transport', message: 'ACP peer repeated a pending permission request ID' });
          runner.forceKill();
          return;
        }
        void this.handlePermissionRequest(req, sessionId, permissionBridge, {
          pendingPermissions,
          announcedToolCall: toolCallId => announcedToolCalls.get(toolCallId),
          recentAgentText: recentAgentText || undefined,
          outerSandbox: outerSandbox === true,
          signal: permissionLifetime.signal,
          refreshIdle: () => bumpIdle(pendingPermissions.size > 0 ? permissionWaitMs : idleMs),
        });
        return;
      }

      if (req.method === 'auth/request' || req.method === 'auth/authorize') {
        const hint = (req.params as any)?.message || (req.params as any)?.reason || req.method;
        const url = this.extractAuthUrl(req.params);
        const authOptions =
          this.extractAuthOptions(req.params) ??
          (url ? [{ label: 'Continue in browser', url, method: req.method }] : undefined);
        queue.push({
          type: 'auth_required',
          method: req.method,
          url,
          message: typeof hint === 'string' ? hint : undefined,
          options: authOptions,
        });
        req.respond({ handled: true });
        bumpIdle(authWaitMs);
        return;
      }

      // Unsupported client methods become a steering point, not a silent
      // fallback. The action is not executed by this runtime.
      const requestId = `acp:${String(req.id)}`;
      queue.push({
        type: 'tool_call',
        requestId,
        name: req.method,
        arguments: JSON.stringify(req.params ?? {}),
      });
      req.fail(-32601, `Unsupported ACP client request in stateless runtime: ${req.method}`);
      // The turn stays open: the agent decides whether to recover from the
      // protocol error. Only the real session/prompt outcome ends it.
    };

    const onNotification = (method: string, params: any): void => {
      if (method !== 'session/update') return;
      if (!params || params.sessionId !== sessionId) return;

      const update = params.update;
      if (!update || typeof update !== 'object') return;

      // A late replay copy of a message already delivered on the history
      // channel is display history, not new live output.
      if (history?.isReplayedLiveUpdate(update)) {
        bumpIdle(pendingPermissions.size > 0 ? permissionWaitMs : idleMs);
        return;
      }

      rememberAnnouncedToolCall(announcedToolCalls, update);
      if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') agentTextEnded = true;
      const text = acpAgentMessageText(update);
      if (typeof text === 'string' && text.length > 0) {
        queue.push({ type: 'text', text });
        recentAgentText = (agentTextEnded ? text : recentAgentText + text).slice(-MAX_RECENT_AGENT_TEXT);
        agentTextEnded = false;
      }
      if (update.sessionUpdate === 'tool_call') {
        queue.push({ type: 'activity', output: acpToolCallChangesWorkspace(update, workdir) });
      }
      // Any official session update is progress, including tool/plan updates
      // that carry no assistant text. A turn only settles on the real
      // session/prompt result, failure, cancellation, or idle timeout.
      bumpIdle(pendingPermissions.size > 0 ? permissionWaitMs : idleMs);
    };

    runner.on('request', onRequest);
    runner.on('notification', onNotification);
    runner.on('exit', onExit);
    runner.on('transportError', onTransportError);
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      promptOutcome = runner.request<PromptResult>('session/prompt', {
        sessionId,
        prompt: [ { type: 'text', text: prompt } ],
      }).then(
        (result): PromptOutcome => ({ kind: 'result', result: result ?? {} }),
        (error): PromptOutcome => ({
          kind: 'error',
          error: error instanceof Error ? error : new Error(String(error)),
        }),
      );

      bumpIdle();

      const first = await Promise.race([ promptOutcome, interrupt ]);

      if (first.kind === 'result' || first.kind === 'error') {
        // A transport bound may reject the in-flight request before the
        // transportError event is observed; report the fixed reason instead of
        // a generic JSON-RPC failure.
        const transportFailure = runner.transportFailure();
        if (first.kind === 'error' && transportFailure) {
          queue.push({
            type: 'error',
            message: `ACP transport interrupted: ${transportFailure}; process group killed`,
          });
          return;
        }
        const completed = this.applyPromptOutcome(first, queue);
        if (completed) options.onCompleted();
        return;
      }

      const reason = first.kind === 'aborted'
        ? 'ACP turn cancelled by caller'
        : first.kind === 'idle'
          ? 'ACP turn interrupted: no session progress before idle timeout'
          : first.kind === 'transport'
            ? `ACP transport interrupted: ${first.message}`
            : `ACP process exited before session/prompt completed (code=${String(first.code)}, signal=${String(first.signal)})`;

      // A transport bound already killed the group; there is no live peer to
      // cancel and the prompt result can never arrive.
      if (first.kind === 'transport') {
        queue.push({ type: 'error', message: `${reason}; process group killed` });
        return;
      }

      // The process is gone: there is nothing to cancel, and the result can
      // never arrive.
      if (first.kind === 'exit') {
        queue.push({ type: 'error', message: reason });
        return;
      }

      respondToPendingPermissions({ outcome: 'cancelled' });
      const cancelOutcome = await this.cancelTurn(runner, sessionId, promptOutcome, cancelGraceMs);
      if (cancelOutcome.kind === 'result') {
        const stopReason = cancelOutcome.result.stopReason;
        const reasonLabel = stopReason !== undefined
          && (COMPLETED_STOP_REASONS.has(stopReason) || stopReason === 'cancelled' || stopReason === 'refusal')
          ? stopReason
          : 'unknown';
        queue.push({
          type: 'error',
          message: `${reason}; session/cancel acknowledged (stopReason=${reasonLabel})`,
        });
        return;
      }
      if (cancelOutcome.kind === 'exit') {
        queue.push({ type: 'error', message: `${reason}; ACP process exited during session/cancel` });
        return;
      }
      if (cancelOutcome.kind === 'error') {
        queue.push({ type: 'error', message: `${reason}; session/cancel failed: ${this.formatError(cancelOutcome.error)}` });
        return;
      }

      // The agent ignored session/cancel for the entire grace window; reclaim
      // the process group rather than leak a runaway turn.
      runner.forceKill();
      queue.push({
        type: 'error',
        message: `${reason}; session/cancel was not honoured within ${cancelGraceMs}ms and the process group was killed`,
      });
    } catch (error) {
      // Do not let a raw agent/bridge error escape as an unhandled rejection.
      queue.push(this.errorEvent(error));
    } finally {
      permissionLifetime.abort();
      respondToPendingPermissions({ outcome: 'cancelled' });
      cleanup();
      queue.close();
    }
  }

  private async handlePermissionRequest(
    req: AcpClientRequest,
    sessionId: string,
    bridge: AcpPermissionBridge | undefined,
    hooks: {
      pendingPermissions: Map<string | number, AcpClientRequest>;
      announcedToolCall?: (toolCallId: string) => Record<string, unknown> | undefined;
      recentAgentText?: string;
      outerSandbox?: boolean;
      signal: AbortSignal;
      refreshIdle: () => void;
    },
  ): Promise<void> {
    const params = (req.params ?? {}) as {
      sessionId?: string;
      toolCall?: unknown;
      options?: AcpPermissionOption[];
    };

    if (params.sessionId !== sessionId) {
      // A permission request for another session must never be answered.
      req.fail(-32602, 'Permission request does not match the active ACP session');
      return;
    }

    const options = Array.isArray(params.options)
      ? params.options.filter((option): option is AcpPermissionOption =>
        Boolean(option) && typeof option === 'object' && typeof option.optionId === 'string')
      : [];

    if (hooks.signal.aborted) {
      req.respond({ outcome: { outcome: 'cancelled' } });
      return;
    }
    const request: AcpPermissionRequest = {
      sessionId, requestId: req.id, toolCall: mergeAnnouncedToolCall(params.toolCall, hooks.announcedToolCall), options,
      ...(hooks.outerSandbox && { outerSandbox: true as const }),
      ...(hooks.recentAgentText && { recentAgentText: hooks.recentAgentText }),
    };
    hooks.pendingPermissions.set(req.id, req);
    hooks.refreshIdle();

    try {
      const decision = await bridge?.requestPermission(request, hooks.signal);
      if (hooks.signal.aborted || hooks.pendingPermissions.get(req.id) !== req) return;
      const outcome = this.normalizePermissionOutcome(decision, options);
      const response: RequestPermissionResponse = { outcome };
      const hasExactDecision = decision?.outcome === 'cancelled' ? outcome.outcome === 'cancelled'
        : outcome.outcome === 'selected' && decision?.optionId === outcome.optionId;
      req.respond(response, bridge?.responseWritten && hasExactDecision ? () => {
        void Promise.resolve().then(() => bridge.responseWritten?.(request, outcome)).catch(() => {
          this.logger.warn('ACP permission receipt could not be written');
        });
      } : undefined);
    } catch {
      if (hooks.signal.aborted) return;
      this.logger.warn('ACP permission bridge failed');
      const response: RequestPermissionResponse = { outcome: this.safePermissionOutcome(options) };
      req.respond(response);
    } finally {
      if (hooks.pendingPermissions.get(req.id) === req) hooks.pendingPermissions.delete(req.id);
      hooks.refreshIdle();
    }
  }

  /**
   * Map a bridge decision onto official ACP outcomes. Unknown or malformed
   * selections fall back to a safe rejection; a missing bridge is denied.
   */
  private normalizePermissionOutcome(
    decision: AcpPermissionOutcome | null | undefined,
    options: AcpPermissionOption[],
  ): AcpPermissionOutcome {
    if (decision && decision.outcome === 'cancelled') {
      return { outcome: 'cancelled' };
    }
    if (decision && decision.outcome === 'selected' && typeof decision.optionId === 'string') {
      if (options.some((option) => option.optionId === decision.optionId)) {
        return { outcome: 'selected', optionId: decision.optionId };
      }
    }
    return this.safePermissionOutcome(options);
  }

  private safePermissionOutcome(options: AcpPermissionOption[]): AcpPermissionOutcome {
    return safeAcpPermissionOutcome(options);
  }

  /**
   * Interpret the real `session/prompt` result. Only official completion stop
   * reasons confirm completion; everything else is a distinguishable error.
   */
  private applyPromptOutcome(outcome: Extract<PromptOutcome, { kind: 'result' | 'error' }>, queue: AsyncPushQueue<AgentRuntimeEvent>): boolean {
    if (outcome.kind === 'error') {
      throw outcome.error;
    }

    const stopReason = outcome.result.stopReason;
    if (typeof stopReason === 'string' && COMPLETED_STOP_REASONS.has(stopReason)) {
      return true;
    }
    if (stopReason === 'cancelled') {
      queue.push({ type: 'error', message: 'ACP turn cancelled (stopReason=cancelled)' });
      return false;
    }
    if (stopReason === 'refusal') {
      queue.push({ type: 'error', message: 'ACP turn ended with stopReason=refusal' });
      return false;
    }
    throw new Error('ACP session/prompt returned an unsupported stopReason');
  }

  /**
   * Send the official `session/cancel` notification and wait, bounded, for the
   * in-flight `session/prompt` response the agent must still send.
   */
  private async cancelTurn(
    runner: AcpRunner,
    sessionId: string,
    promptOutcome: Promise<PromptOutcome>,
    graceMs: number,
  ): Promise<PromptOutcome | CancelInterrupt> {
    try {
      runner.notify('session/cancel', { sessionId });
    } catch (error) {
      this.logger.debug(`ACP session/cancel could not be sent: ${this.formatError(error)}`);
      return { kind: 'error', error: error instanceof Error ? error : new Error(String(error)) };
    }
    if (!runner.isRunning()) {
      return { kind: 'exit', code: null, signal: 'unknown' };
    }

    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<CancelInterrupt>((resolve) => {
      timer = setTimeout(() => resolve({ kind: 'timeout' }), Math.max(0, graceMs));
      timer.unref?.();
    });
    try {
      return await Promise.race([ promptOutcome, timeout ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async resolveWorkdir(threadId: string, workspace: WorkspaceRef, config: AgentRuntimeConfig): Promise<string> {
    const url = new URL(workspace);
    if (url.protocol !== 'file:') {
      throw new Error('ACP runtime only supports file:// workspaces; use pi Agent Runtime for Pod-backed runs');
    }
    if (!this.canResolveFileWorkspace(url)) {
      throw new Error(`Workspace is not resolvable by this ACP runner: ${workspace}`);
    }

    const repoRoot = decodeURIComponent(url.pathname);
    if (!fs.existsSync(repoRoot)) {
      throw new Error(`workspace reference does not exist on this runner: ${workspace}`);
    }

    const worktree = config.worktree;
    if (!worktree) {
      return repoRoot;
    }

    if (worktree.mode === 'existing') {
      if (!fs.existsSync(worktree.path)) {
        throw new Error(`worktree.path not found: ${worktree.path}`);
      }
      return worktree.path;
    }

    await this.git.assertGitRepo(repoRoot);

    const rootDirName = this.options.worktreeRootDirName ?? '.xpod-worktrees';
    const root = path.join(repoRoot, rootDirName);
    const worktreePath = path.join(root, threadId);

    if (fs.existsSync(worktreePath)) {
      return worktreePath;
    }

    const baseRef = worktree.baseRef ?? 'main';
    await this.git.createWorktree({
      repoPath: repoRoot,
      worktreePath,
      baseRef,
      branch: worktree.branch,
    });

    return worktreePath;
  }

  private canResolveFileWorkspace(url: URL): boolean {
    const authority = url.hostname;
    if (!authority || authority === 'localhost') {
      return true;
    }
    const configured = process.env.XPOD_RUNNER_AUTHORITY?.trim();
    return authority === configured || authority === os.hostname();
  }

  /**
   * Fixed refusal when the deployment opted out of session MCP servers.
   *
   * Only the presence of servers is observed. Names, commands, URLs, env and
   * headers are never read into a message, event, or log. An absent or empty
   * map is allowed so unrelated supervised launches keep their behaviour.
   */
  private sessionMcpViolation(agentConfig?: { mcpServers?: Record<string, unknown> }): string | undefined {
    if (this.options.supervised?.rejectSessionMcp !== true) return undefined;
    const servers = agentConfig?.mcpServers;
    if (!servers || typeof servers !== 'object' || Object.keys(servers).length === 0) return undefined;
    return SESSION_MCP_REJECTED_REASON;
  }

  private installedSelectionViolation(config: AgentRuntimeConfig): string | undefined {
    const { type, argv } = config.runner;
    if (!isAcpRunnerType(type) || !requiresInstalledAcpCapability(type)) return undefined;
    if (argv?.length) return 'The installed ACP executor does not accept caller-supplied argv';
    if (!this.options.supervised?.validateDescriptor) return 'The installed ACP executor requires a trusted launch descriptor';
  }

  private resolveLegacyLaunch(config: AgentRuntimeConfig, threadId: string, workdir: string) {
    const runnerType = config.runner.type;
    if (!isAcpRunnerType(runnerType) || requiresInstalledAcpCapability(runnerType)) {
      throw new Error('The selected executor has no legacy ACP launch');
    }
    const [ command, ...args ] = this.resolveRunnerArgv(runnerType, config.runner.argv);
    const env = this.buildRunnerEnv(runnerType, threadId, workdir, config.agentConfig, config.aiConnection);
    return { command, args, cwd: workdir, env };
  }

  private resolveRunnerArgv(type: AcpRunnerType, argv?: string[]): string[] {
    if (argv && argv.length > 0) {
      return argv;
    }
    switch (type) {
      case 'codebuddy':
        return [ ...this.resolveLocalBin('codebuddy'), '--acp' ];
      case 'codex':
        return this.resolveRequiredAdapter('codex-acp');
      default:
        // Claude and AGY only launch through the reviewed installation; a
        // host-bin or former package-bin fallback must never be selected here.
        throw new Error('The selected executor has no legacy ACP launch');
    }
  }

  private resolveLocalBin(binName: string): string[] {
    return packageBinArgv(PACKAGE_ROOT, binName);
  }

  private resolveRequiredAdapter(binName: string): string[] {
    const argv = this.resolveLocalBin(binName);
    // packageBinArgv falls back to the bare name when there is no installed launcher.
    if (argv.length === 1 && argv[0] === binName) {
      throw new Error(`ACP adapter is not installed: ${binName}. Install it or supply runner.argv.`);
    }
    return argv;
  }

  private buildRunnerEnv(
    type: AcpRunnerType,
    threadId: string,
    workdir: string,
    agentConfig?: ResolvedAgentConfig,
    aiConnection?: AIConnectionInvocationConfig,
  ): Record<string, string | undefined> | undefined {
    if (type === 'codebuddy') {
      return undefined;
    }

    const connection = requireAiConnectionsRuntimeConfig({
      baseUrl: aiConnection?.baseUrl,
      apiKey: aiConnection?.apiKey,
      model: aiConnection?.model ?? agentConfig?.model,
    }, `${type} ACP runtime`);
    const home = this.getIsolatedHomeDir(type, threadId, workdir);

    if (type === 'codex') {
      const codexHome = path.join(home, '.codex');
      this.codexProjector.project({
        codexHome,
        baseUrl: connection.baseUrl,
        apiKey: connection.apiKey,
        wireApi: codexWireApi(connection.baseUrl),
        model: connection.model,
        agentConfig,
      });
      const env: Record<string, string | undefined> = {
        HOME: home,
        XDG_CONFIG_HOME: path.join(home, '.config'),
        XDG_STATE_HOME: path.join(home, '.local', 'state'),
        XDG_DATA_HOME: path.join(home, '.local', 'share'),
        XDG_CACHE_HOME: path.join(home, '.cache'),
        CODEX_HOME: codexHome,
        ...projectOpenAiCompatibleEnv(connection),
      };
      return env;
    }

    const env: Record<string, string | undefined> = {
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, '.config'),
      XDG_STATE_HOME: path.join(home, '.local', 'state'),
      XDG_DATA_HOME: path.join(home, '.local', 'share'),
      XDG_CACHE_HOME: path.join(home, '.cache'),
      ...projectAnthropicCompatibleEnv(connection),
    };
    return env;
  }

  private getIsolatedHomeDir(type: Exclude<AcpRunnerType, 'codebuddy'>, threadId: string, workdir: string): string {
    const hash = crypto.createHash('sha256').update(`${type}:${threadId}:${workdir}`).digest('hex').slice(0, 16);
    const root = path.join(os.tmpdir(), 'xpod-acp-home', type, hash);
    fs.mkdirSync(root, { recursive: true });
    return root;
  }

  private convertMcpServersForAcp(
    servers: Record<string, McpServerConfig>,
  ): Array<Record<string, unknown>> {
    return Object.entries(servers).map(([name, config]) => ({
      name,
      ...config,
    }));
  }

  private extractAuthUrl(params: any): string | undefined {
    if (!params || typeof params !== 'object') return undefined;
    const candidates = [
      params.url,
      params.authorizationUrl,
      params.authorization_url,
      params.authUrl,
      params.auth_url,
      params.browserUrl,
      params.browser_url,
      params.verification_uri,
      params.verificationUri,
      params.verificationUrl,
    ];
    return candidates.find((value) => typeof value === 'string' && value.startsWith('http'));
  }

  private extractAuthOptions(params: any): Array<{ label?: string; url?: string; method?: string }> | undefined {
    if (!params || typeof params !== 'object') return undefined;

    const raw =
      Array.isArray((params as any).methods) ? (params as any).methods
        : Array.isArray((params as any).options) ? (params as any).options
          : Array.isArray((params as any).authMethods) ? (params as any).authMethods
            : Array.isArray((params as any).auth_methods) ? (params as any).auth_methods
              : undefined;

    if (!raw) return undefined;

    const options = raw
      .map((method: any) => {
        if (!method || typeof method !== 'object') return undefined;
        const url = this.extractAuthUrl(method);
        const label =
          typeof method.label === 'string' ? method.label :
            typeof method.name === 'string' ? method.name :
              typeof method.type === 'string' ? method.type :
                undefined;
        const optionMethod =
          typeof method.method === 'string' ? method.method :
            typeof method.type === 'string' ? method.type :
              undefined;
        return { label, url, method: optionMethod };
      })
      .filter(Boolean) as Array<{ label?: string; url?: string; method?: string }>;

    return options.length > 0 ? options : undefined;
  }

  private formatError(error: unknown): string {
    const anyError = error as any;
    const dataMessage =
      anyError?.data && typeof anyError.data === 'object' && typeof anyError.data.message === 'string'
        ? anyError.data.message
        : undefined;
    const message = String(anyError?.message ?? error);
    return dataMessage ? `${message} | data.message=${dataMessage.slice(0, 800)}` : message;
  }

  /**
   * Project one caught error to its event with the typed cause, if any.
   *
   * The reason is taken only from the runner's explicit `auth_required` error
   * class; message text is never inspected. Any other error stays generic.
   */
  private errorEvent(error: unknown): Extract<AgentRuntimeEvent, { type: 'error' }> {
    const message = this.formatError(error);
    return error instanceof AcpAuthenticationRequiredError
      ? { type: 'error', message, failureReason: 'sign-in-required' }
      : { type: 'error', message };
  }
}

interface AcpSessionResponse extends AcpModelState {
  models?: {
    currentModelId?: string;
    availableModels?: Array<{ modelId?: string; name?: string }>;
  };
  modes?: {
    currentModeId?: string;
    availableModes?: Array<{ id?: string; name?: string; description?: string }>;
  };
}

function isMethodNotFoundError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as { code?: unknown }).code === -32601);
}

class AsyncPushQueue<T> {
  private readonly items: T[] = [];
  private resolvers: Array<() => void> = [];
  private closed = false;
  private bufferedBytes = 0;
  private readonly maxEvents: number;
  private readonly maxBytes: number;
  private readonly onOverflow?: () => void;

  public constructor(options: {
    maxEvents: number;
    maxBytes: number;
    onOverflow?: () => void;
  }) {
    this.maxEvents = options.maxEvents;
    this.maxBytes = options.maxBytes;
    this.onOverflow = options.onOverflow;
  }

  public push(item: T): void {
    if (this.closed) {
      return;
    }
    const bytes = estimateEventBytes(item);
    if (this.items.length >= this.maxEvents || this.bufferedBytes + bytes > this.maxBytes) {
      // Hand control to the owner exactly once; it decides how to interrupt
      // and what single fixed diagnostic to leave in the stream.
      this.closed = true;
      this.items.length = 0;
      this.bufferedBytes = 0;
      this.onOverflow?.();
      return;
    }
    this.items.push(item);
    this.bufferedBytes += bytes;
    const resolver = this.resolvers.shift();
    resolver?.();
  }

  /**
   * Close the stream after appending one final event (the overflow
   * diagnostic). Used by the owner so the diagnostic is what the consumer sees
   * after the backlog is dropped.
   */
  public closeWith(item: T): void {
    if (!this.closed) {
      this.close();
    }
    this.items.push(item);
    this.bufferedBytes += estimateEventBytes(item);
    for (const resolver of this.resolvers) {
      resolver();
    }
    this.resolvers = [];
  }

  public close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    for (const resolver of this.resolvers) {
      resolver();
    }
    this.resolvers = [];
  }

  public async *iterate(): AsyncIterable<T> {
    while (true) {
      if (this.items.length > 0) {
        const item = this.items.shift()!;
        this.bufferedBytes = Math.max(0, this.bufferedBytes - estimateEventBytes(item));
        yield item;
        continue;
      }
      if (this.closed) {
        return;
      }
      await new Promise<void>((resolve) => this.resolvers.push(resolve));
    }
  }
}

function estimateEventBytes(item: unknown): number {
  if (!item || typeof item !== 'object') {
    return Buffer.byteLength(String(item), 'utf8');
  }
  let total = 0;
  for (const value of Object.values(item as Record<string, unknown>)) {
    if (typeof value === 'string') {
      total += Buffer.byteLength(value, 'utf8');
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      total += 8;
    }
  }
  return total;
}

/** Upper bound on remembered in-flight tool calls of one prompt. */
const MAX_ANNOUNCED_TOOL_CALLS = 256;
/** Characters of the agent's latest message kept as the unverified reason of a permission request. */
const MAX_RECENT_AGENT_TEXT = 500;

/** Keep the latest announced state of each in-flight tool call; finished calls are forgotten. */
function rememberAnnouncedToolCall(calls: Map<string, Record<string, unknown>>, update: Record<string, unknown>): void {
  if ((update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') ||
      typeof update.toolCallId !== 'string') return;
  const id = update.toolCallId;
  if (update.status === 'completed' || update.status === 'failed') {
    calls.delete(id);
    return;
  }
  const { sessionUpdate: _kind, ...fields } = update;
  const known = update.sessionUpdate === 'tool_call' ? undefined : calls.get(id);
  calls.delete(id);
  calls.set(id, { ...known, ...definedFields(fields) });
  if (calls.size > MAX_ANNOUNCED_TOOL_CALLS) calls.delete(calls.keys().next().value!);
}

/** ACP tool call updates carry only changed fields; the request's own fields win. */
function mergeAnnouncedToolCall(toolCall: unknown,
  announced: ((toolCallId: string) => Record<string, unknown> | undefined) | undefined): unknown {
  if (!toolCall || typeof toolCall !== 'object' || Array.isArray(toolCall)) return toolCall;
  const reported = toolCall as Record<string, unknown>;
  const known = typeof reported.toolCallId === 'string' ? announced?.(reported.toolCallId) : undefined;
  return known ? { ...known, ...definedFields(reported) } : toolCall;
}

function definedFields(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([ , field ]) => field !== undefined && field !== null));
}

/** Trust supervisor-verified bytes and argv, never initialize.agentInfo or task fields. */
export function isReviewedCodexModelLaunch(runner: AcpRunnerType, descriptor: AgentExecutableDescriptor,
  launch: AgentProcessLaunch): boolean {
  const version = '@agentclientprotocol/codex-acp 2.17.0';
  const [entry, cli] = descriptor.companions ?? [];
  return runner === 'codex' && isCertifiedOsSandbox(launch) &&
    descriptor.id === 'codex-acp' && launch.executable.id === descriptor.id &&
    descriptor.version.expected === version && launch.executable.version === version &&
    descriptor.executable === launch.executable.path && descriptor.executable === launch.executable.realPath &&
    descriptor.sha256 === launch.executable.sha256 && /^[0-9a-f]{64}$/u.test(descriptor.sha256) &&
    launch.command.path === launch.executable.realPath &&
    descriptor.companions?.length === 2 && Boolean(entry && cli) &&
    path.isAbsolute(entry.executable) && entry.executable.endsWith('/@agentclientprotocol/codex-acp/dist/index.js') &&
    entry.sha256 === '812b89aafbf686423fce75a108e2d62b9d074f28f91141361ddc2b188e63e008' &&
    path.isAbsolute(cli.executable) && /^[0-9a-f]{64}$/u.test(cli.sha256) &&
    new Set([descriptor.executable, entry.executable, cli.executable]).size === 3 &&
    descriptor.args.length === 1 && descriptor.args[0] === entry.executable &&
    launch.command.args.length === 1 && launch.command.args[0] === entry.executable &&
    descriptor.version.args.length === 2 && descriptor.version.args[0] === entry.executable &&
    descriptor.version.args[1] === '--version';
}

/** Only a launch the supervisor certified with a runtime probe counts as an outer sandbox. */
function isCertifiedOsSandbox(launch: AgentProcessLaunch): boolean {
  const { evidence } = launch;
  return launch.status === 'launched' && launch.isolation === 'os-sandbox' && launch.verifiedBy === 'runtime-probe' &&
    evidence?.probeExecuted === true && evidence.workspaceWrite === true &&
    evidence.canaryReadDenied === true && evidence.canaryWriteDenied === true;
}

const WORKSPACE_CHANGING_TOOL_KINDS = new Set(['edit', 'delete', 'move']);

/**
 * Whether an official ACP `tool_call` update changes files inside the session
 * workspace. Reads, searches and shell commands are operations, not output.
 * When the agent reports locations, at least one must lie inside the workspace.
 */
export function acpToolCallChangesWorkspace(update: Record<string, unknown>, workdir: string): boolean {
  if (typeof update.kind !== 'string' || !WORKSPACE_CHANGING_TOOL_KINDS.has(update.kind)) return false;
  const locations = Array.isArray(update.locations) ? update.locations : [];
  const paths = locations.flatMap((location: unknown) => {
    const value = (location as { path?: unknown } | null)?.path;
    return typeof value === 'string' && value.length > 0 ? [value] : [];
  });
  if (paths.length === 0) return true;
  const root = path.resolve(workdir);
  return paths.some(candidate => {
    const relative = path.relative(root, path.resolve(root, candidate));
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
  });
}
