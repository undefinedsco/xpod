import type { AcpModelObservation } from './RunModelReceipt';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import type {
  AgentRole,
  AgentRuntimeConfig,
  AgentRuntimeEvent,
} from './AgentRuntimeTypes';
import type { CausalChain } from './CausalChain';
import type { StoreContext } from '../chatkit/store';
import type { WorkspaceRef } from '../workspace/types';
import type { AcpPermissionBridge } from '../chatkit/runtime/AcpAgentRuntime';
import type { RunProjectionScope } from './RunProjectionOutbox';
import type { RunModelAccess } from './RunModelAccess';
import type { SuperAgentControlBinding } from './SuperAgentControlContext';

export const XPOD_RUN_FINISHED_EVENT = 'xpod/run.finished';
export const XPOD_RUN_CANCEL_REQUESTED_EVENT = 'xpod/run.cancel_requested';

export type TerminalRunStatus = 'completed' | 'failed' | 'cancelled';

export function isTerminalRunStatus(status: string): status is TerminalRunStatus {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

export interface RunFinishedEventData {
  source?: string;
  runId: string;
  taskId?: string;
  parentTaskId?: string;
  parentRunId?: string;
  threadId: string;
  status: TerminalRunStatus;
  agentId: string;
  notifyAgentId?: string;
  causalChain?: CausalChain;
  outputSummary?: string;
  error?: string;
  workspace: WorkspaceRef;
  authBindingId?: string;
  webId?: string;
  finishedAt: number;
}

export type RunFinishedCallback<TContext = StoreContext> = (
  event: RunFinishedEventData,
  context: TContext,
) => void | Promise<void>;

export type PiCustomToolDefinition = ToolDefinition<any, any>;

export interface ResolveCustomToolsInput {
  input: RunExecutionInput;
  role: AgentRole;
  permissionMode: string | undefined;
}

export type CustomToolsResolver = (
  ctx: ResolveCustomToolsInput,
) => PiCustomToolDefinition[] | Promise<PiCustomToolDefinition[]>;

export type RunConversationMessage =
  | { role: 'user'; text: string; createdAt: number }
  | { role: 'assistant'; text: string; createdAt: number };

export interface RunRetrievedContextItem {
  /**
   * Stable Pod resource, file URI, or runtime source identifier that produced
   * this context item.
   */
  source: string;
  text: string;
  score?: number;
  kind?: 'rdf_literal' | 'text_chunk' | 'vector_chunk' | 'message' | 'file';
  workspace?: string;
  localPath?: string;
  heading?: string;
  metadata?: Record<string, unknown>;
}

export interface RunRetrievedContext {
  query: string;
  items: RunRetrievedContextItem[];
  generatedAt?: number;
  plan?: string[];
}

export interface RunContextRetrievalInput<TContext = StoreContext> {
  runId: string;
  threadId: string;
  prompt: string;
  conversation: RunConversationMessage[];
  config: AgentRuntimeConfig;
  context: TContext;
}

export interface RunContextRetriever<TContext = StoreContext> {
  retrieve(input: RunContextRetrievalInput<TContext>): Promise<RunRetrievedContext | undefined>;
}

export interface RunExecutionInput {
  /** In-process cancellation only; never serialized into durable queue events. */
  signal?: AbortSignal;
  /** Exact device admission, provided in-process by the local writer. */
  localExecution?: Readonly<{
    scope: RunProjectionScope;
    requestId: string;
    attemptId: string;
    requiresExistingSession?: true;
    permissionBridge?: AcpPermissionBridge;
    /** Asks the owner to sign the executor in again. True only after the official client confirmed the login. */
    signIn?(signal?: AbortSignal): Promise<boolean>;
    /** Optional neutral SuperAgent control binding for `acp:*` SuperAgent runs. */
    superAgentControl?: SuperAgentControlBinding;
    /** This Run's model relay, for executors that use the owner's Xpod models. */
    modelAccess?: RunModelAccess;
    /** Confirms the native agent returned a successful terminal prompt result for this attempt. */
    confirmTurnCompleted?: (observation?: AcpModelObservation) => void;
  }>;
  runId: string;
  threadId: string;
  /** Optional owning Task resource identifier when this Run belongs to a Task. */
  taskId?: string;
  /** Optional budget ceiling inherited by orchestration tools. */
  budget?: {
    maxRuns?: number;
    maxTokens?: number;
    maxDurationMs?: number;
    maxCostUsd?: number;
  };
  prompt: string;
  /**
   * Conversation context for drivers backed by the Run projection. A native
   * external runtime resumes its own session through the device's authorized
   * binding and does not recreate it from these messages.
   */
  conversation: RunConversationMessage[];
  /**
   * Optional product-level context retrieved before runtime execution starts.
   * The retriever may use RDF facts, text chunks, vector chunks, or other
   * derived indexes; runtime drivers only project these snippets into their
   * prompt/session format.
   */
  retrievedContext?: RunRetrievedContext;
  config: AgentRuntimeConfig;
  /**
   * Server-side auth binding used by unattended/durable Run callbacks to
   * restore Pod access without serializing secrets into queue events.
   */
  authBindingId?: string;
  /**
   * Present when a paused Run is being placed back on the execution queue.
   * This does not create a new Run; it resumes the same message-level Run
   * after external input such as a client tool result or approval.
   */
  continuation?: {
    kind: 'client_tool_output' | 'approval' | 'user_input';
    itemId?: string;
  };
  /**
   * Optional request context for in-process enqueue adapters. Durable workers
   * must restore Pod access from non-secret event data or service-side lookup;
   * access tokens must not be serialized into external queues.
   */
  context?: StoreContext;
  /**
   * Optional non-washable causal chain envelope propagated from parent tasks/runs.
   */
  causalChain?: CausalChain;
  /**
   * In-process custom Pi tool resolver override for this specific run.
   * Never serialized into durable queue events or sandboxed child stdin.
   */
  resolveCustomTools?: CustomToolsResolver;
}

/**
 * Execution boundary for an already-created Xpod Run.
 *
 * Implementations may enqueue, kick, or execute inline, but they must not own
 * the business state for the run. Pod-backed Run/Thread/Message/RunStep state
 * stays authoritative; backend ids are diagnostics only.
 */
export interface RunExecutionBackend {
  start(input: RunExecutionInput): AsyncIterable<AgentRuntimeEvent>;
  emitRunFinished?(event: RunFinishedEventData, context?: StoreContext): Promise<void>;
  emitRunCancel?(runId: string): Promise<void>;
}

export interface RunEnqueueResult {
  runId: string;
  externalRunId?: string;
}
