import { defineDoc, defineTool, type TaskId, type ToolExecutionApi } from '@earendil-works/pi-durable';
import { int, obj, str } from '@earendil-works/pi-schema';
import {
  isSpecificationAcknowledged, readRunSpecification, sameSpecificationVersion,
  type RunSpecification, type SpecificationVersion,
} from '@undefineds.co/models';
import { normalizeVerifiedPodRoot } from '../ai-gateway/pod/normalizeVerifiedPodRoot';
import { selectWorkspaceBinding, type LocalWorkspaceReadBindingSource } from './PiDurableWorkspaceTools';
import { defineDurableTool, type HostContext } from './PiDurableToolRecovery';
import type { RunProjectionScope } from './RunProjectionIdentity';
import type { WorkerSpecificationInput, WorkerSpecificationResult } from './WorkerSpecification';
import { MAX_WORKSPACE_REPRESENTATION_BYTES } from './WorkspaceRepresentation';

type ReadReceipt = {
  version: Pick<SpecificationVersion, keyof SpecificationVersion>;
  attemptId: string;
  conversationId: number;
  submissionId: number;
  readTaskId: number;
};

// This is a receipt for the native read tool, not a second copy of Pod state.
// Reopening the same attempt retains it; another attempt or submission cannot use it.
const SpecificationReadDoc = defineDoc({
  kind: 'xpod.piDurable.specificationRead',
  version: 1,
  scope: 'session',
  initial: (): { reads: Record<string, ReadReceipt> } => ({ reads: {} }),
  checkpointWhen: () => true,
});

export interface PiWorkerSpecificationOptions {
  readonly scope: RunProjectionScope;
  readonly binding: LocalWorkspaceReadBindingSource;
  sync(input: WorkerSpecificationInput, signal: AbortSignal): Promise<WorkerSpecificationResult>;
}

export type CheckWorkspaceSpecification = (
  api: ToolExecutionApi,
  context: HostContext,
  resource: string,
  expected?: SpecificationVersion,
) => Promise<SpecificationVersion | undefined>;

const ACKNOWLEDGE_ARGUMENTS = obj({
  specRevision: int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  specEtag: str(),
});
const MAX_SPECIFICATION_OUTPUT_BYTES = MAX_WORKSPACE_REPRESENTATION_BYTES + 4096;

function targetVersion(version: SpecificationVersion): SpecificationVersion {
  return { specification: version.specification, specEtag: version.specEtag, specRevision: version.specRevision };
}

function select(options: PiWorkerSpecificationOptions, api: ToolExecutionApi, context: HostContext) {
  return selectWorkspaceBinding({
    scope: options.scope, binding: options.binding, root: normalizeVerifiedPodRoot(options.scope.podIri),
    api, context, operation: 'read',
  });
}

type SelectedRun = Awaited<ReturnType<typeof select>>;

function specificationInput(selected: SelectedRun, scope: RunProjectionScope): WorkerSpecificationInput {
  if (!selected.task || !selected.specification) throw new Error('This Run has no authoritative Worker specification');
  return {
    runId: selected.receipt.runId,
    taskId: selected.task,
    attemptId: selected.receipt.attemptId,
    deviceId: scope.deviceId,
    specification: selected.specification,
  };
}

function readVersion(result: WorkerSpecificationResult, specification: string): RunSpecification {
  const version = readRunSpecification(result.version);
  if (!version || version.specification !== specification
    || result.acknowledged !== isSpecificationAcknowledged(version)) {
    throw new Error('The Pod returned inconsistent specification facts');
  }
  return version;
}

/** Recheck the native receipt after a potentially slow Pod read. */
async function stillSelected(
  options: PiWorkerSpecificationOptions, selected: SelectedRun, api: ToolExecutionApi, context: HostContext,
): Promise<void> {
  const current = await select(options, api, context);
  if (current.receipt.runId !== selected.receipt.runId || current.receipt.attemptId !== selected.receipt.attemptId
    || current.submission.submissionId !== selected.submission.submissionId
    || current.task !== selected.task || current.specification !== selected.specification) {
    throw new Error('The Worker specification belongs to another execution');
  }
}

function failure(message: string) {
  return {
    isError: true as const,
    output: [{ type: 'text' as const, text: message }],
    diagnostics: [{ severity: 'error' as const, code: 'worker_specification_refused', message }],
  };
}

export function createPiWorkerSpecificationTools(options: PiWorkerSpecificationOptions) {
  return [
    defineDurableTool(defineTool({
      name: 'read_worker_specification',
      description: 'Read the complete authoritative specification assigned to this Worker Run and its current version. Reading is not acknowledgement.',
      parameters: obj({}),
      prepareArguments(args) {
        if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length !== 0) {
          throw new Error('read_worker_specification accepts no arguments');
        }
        return {};
      },
      // The host refuses oversized documents. Never turn an admitted full read into a line excerpt.
      outputLimits: { maxBytes: MAX_SPECIFICATION_OUTPUT_BYTES, maxLines: MAX_WORKSPACE_REPRESENTATION_BYTES + 32, retain: 'head' },
      async execute(_args, api, context) {
        const signal = context.abortSignal ?? new AbortController().signal;
        try {
          const selected = await select(options, api, context);
          const input = specificationInput(selected, options.scope);
          const result = await options.sync(input, signal);
          signal.throwIfAborted();
          const version = readVersion(result, input.specification);
          if (typeof result.content !== 'string' || !result.content.trim()
            || Buffer.byteLength(result.content, 'utf8') > MAX_WORKSPACE_REPRESENTATION_BYTES
            || result.content.includes('\u0000')) throw new Error('A complete specification text is required');
          const details = {
            content: result.content, specEtag: version.specEtag, specRevision: version.specRevision,
            acknowledged: isSpecificationAcknowledged(version),
          };
          const summary = JSON.stringify({ specEtag: details.specEtag, specRevision: details.specRevision, acknowledged: details.acknowledged });
          if (Buffer.byteLength(summary) + Buffer.byteLength(result.content) > MAX_SPECIFICATION_OUTPUT_BYTES - 512) {
            throw new Error('The complete specification and version exceed the tool output limit');
          }
          await stillSelected(options, selected, api, context);
          await api.commit(async tx => {
            const state = await tx.doc(SpecificationReadDoc);
            state.reads[selected.receipt.runId] = {
              version: targetVersion(version), attemptId: selected.receipt.attemptId,
              conversationId: selected.submission.conversationId, submissionId: selected.submission.submissionId,
              readTaskId: api.taskId,
            };
          }, context);
          return {
            output: [
              { type: 'text' as const, text: summary },
              { type: 'text' as const, text: result.content },
            ],
            details,
          };
        } catch {
          signal.throwIfAborted();
          return failure('The authoritative Worker specification could not be read for this execution. No version was acknowledged.');
        }
      },
    }), { policy: 'idempotent' }),
    defineDurableTool(defineTool({
      name: 'acknowledge_worker_specification',
      description: 'Explicitly acknowledge the exact version returned by read_worker_specification for this Worker. Read the current version first.',
      parameters: ACKNOWLEDGE_ARGUMENTS,
      prepareArguments(args) {
        // The SDK normally coerces numeric strings; acknowledgement must preserve the caller's exact types.
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Expected an explicit specification version');
        const value = args as Record<string, unknown>;
        if (Object.keys(value).length !== 2 || typeof value.specRevision !== 'number'
          || !Number.isSafeInteger(value.specRevision) || value.specRevision < 1 || typeof value.specEtag !== 'string') {
          throw new Error('Only numeric specRevision and string specEtag are accepted');
        }
        return { specRevision: value.specRevision, specEtag: value.specEtag };
      },
      async execute(args, api, context) {
        const signal = context.abortSignal ?? new AbortController().signal;
        try {
          const selected = await select(options, api, context);
          const input = specificationInput(selected, options.scope);
          const expected = readRunSpecification({
            specification: input.specification, specEtag: args.specEtag, specRevision: args.specRevision,
          });
          if (!expected) return failure('Acknowledgement requires a complete strong version.');
          const previouslyRead = await api.commit(async tx => {
            const state = await tx.doc(SpecificationReadDoc);
            const read = state.reads[selected.receipt.runId];
            if (!read || read.attemptId !== selected.receipt.attemptId
              || read.conversationId !== selected.submission.conversationId
              || read.submissionId !== selected.submission.submissionId
              || !sameSpecificationVersion(read.version, expected)) return false;
            const task = await tx.task(read.readTaskId as TaskId);
            return task?.kind === 'pi.tool' && task.state.status === 'terminal' && task.state.outcome.status === 'completed';
          }, context);
          if (!previouslyRead) return failure('Read the current Worker specification before acknowledging that version.');
          // The facade records a newer target before rejecting a stale expected version.
          const result = await options.sync({ ...input, expected }, signal);
          signal.throwIfAborted();
          const version = readVersion(result, input.specification);
          if (!sameSpecificationVersion(version, expected) || !isSpecificationAcknowledged(version)) {
            return failure('The specification changed. Read its current version and acknowledge it again.');
          }
          await stillSelected(options, selected, api, context);
          const details = { specEtag: version.specEtag, specRevision: version.specRevision, acknowledged: true };
          return { output: [{ type: 'text' as const, text: JSON.stringify(details) }], details };
        } catch {
          signal.throwIfAborted();
          return failure('The current Worker specification could not be acknowledged. Read it again before continuing.');
        }
      },
    }), { policy: 'idempotent' }),
  ];
}

/** Safe points use current Pod facts, never a cached read or a model claim of acknowledgement. */
export function createWorkspaceSpecificationCheck(options: PiWorkerSpecificationOptions): CheckWorkspaceSpecification {
  return async (api, context, resource, expected) => {
    const signal = context.abortSignal ?? new AbortController().signal;
    try {
      const selected = await select(options, api, context);
      if (selected.specification === undefined) {
        if (expected) throw new Error('The admitted specification binding disappeared');
        return undefined;
      }
      const input = specificationInput(selected, options.scope);
      const destination = new URL(resource);
      const document = new URL(input.specification);
      if (destination.origin === document.origin
        && decodeURIComponent(destination.pathname) === decodeURIComponent(document.pathname)) {
        throw new Error('A Worker cannot modify its own authoritative specification');
      }
      const result = await options.sync(input, signal);
      signal.throwIfAborted();
      const version = readVersion(result, input.specification);
      if (!isSpecificationAcknowledged(version) || (expected && !sameSpecificationVersion(version, expected))) {
        throw new Error('The approved write targets an unacknowledged or changed specification');
      }
      await stillSelected(options, selected, api, context);
      return targetVersion(version);
    } catch {
      signal.throwIfAborted();
      throw new Error('The workspace write requires its unchanged, acknowledged Worker specification and cannot modify that specification. Read and acknowledge the current version before continuing.');
    }
  };
}
