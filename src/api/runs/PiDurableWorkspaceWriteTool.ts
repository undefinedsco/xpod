import { createHash } from 'node:crypto';
import { defineDoc, defineTool, type ToolExecutionApi, type ToolExecutionResult, type ToolPark, type ToolRegistration } from '@earendil-works/pi-durable';
import { obj, str } from '@earendil-works/pi-schema';
import { sameSpecificationVersion, type SpecificationVersion } from '@undefineds.co/models';
import type { CheckWorkspaceSpecification } from './PiWorkerSpecificationTools';
import { normalizeVerifiedPodRoot } from '../ai-gateway/pod/normalizeVerifiedPodRoot';
import { resolvePodWorkspaceResourceUrl } from '../../solidfs/PodSolidFsHttpClient';
import type { LocalPiApprovalBindingSource } from './LocalPiApprovalBinding';
import type { RunProjectionScope } from './RunProjectionOutbox';
import {
  authorizeWorkspaceBinding,
  canonicalWorkspaceSelector,
  isTextualMediaType,
  readBoundedText,
  selectWorkspaceBinding,
  workspaceManifest,
  type LocalWorkspaceReadAuthority,
  type LocalWorkspaceReadBindingSource,
} from './PiDurableWorkspaceTools';
import {
  defineDurableTool,
  durableToolContext,
  localApprovalPark,
  parkDurableEffectRecovery,
  resolveLocalPiApproval,
  type HostContext,
} from './PiDurableToolRecovery';

/** Longest workspace-relative path this tool accepts. */
const MAX_PATH_LENGTH = 512;

/**
 * Largest body one call may write. A workspace text file is a working file, not
 * a media upload, and this bound keeps the whole body in one in-memory write so
 * a partial stream can never reach the Pod.
 */
const MAX_WRITE_BYTES = 64 * 1024;

/** Bound applied when the current representation is read back for comparison. */
const MAX_READBACK_BYTES = 128 * 1024;
const STRONG_ETAG = /^"[\x21\x23-\x7e\x80-\xff]*"$/u;
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** Server-owned approval lifetime; the model cannot extend or shorten it. */
const APPROVAL_LIFETIME_MS = 24 * 60 * 60 * 1000;

/** The one policy action a workspace write asks the owner to approve. */
const WRITE_ACTION = 'http://www.w3.org/ns/odrl/2/write';

/** One runner's accepted Run may write this device's workspace. */
const LOCAL_PI_RUNNER = 'pi:pi';

/**
 * Namespaces a workspace file must never enter. Solid access control, server
 * metadata and Xpod's own RDF stores live in these auxiliary resources; writing
 * one as a text file would silently replace policy or system state.
 */
const RESERVED_SUFFIX = /\.(?:acl|acr|meta|metadata)$/iu;
const RESERVED_SEGMENT = /^(?:\.(?:data|system|well-known)|\.(?:acl|acr|meta|metadata)|\$.+)$/iu;

type WorkspaceWriteOperation = 'create' | 'replace';
type IntentStatus = 'pending' | 'applied' | 'conflict' | 'refused';
type WorkspaceMutationMode = 'write' | 'edit';

/**
 * Local, task-scoped state of one `write_workspace_file` call.
 *
 * The actual bytes live only here, in native local tool state. The approval
 * record and the Pod projection carry the destination and the operation only,
 * never the body. `baselineEtag` is the strong validator observed before the
 * approval; `intent` is committed before the first PUT, so a crash after the
 * effect is detectable without assuming anything about the transport.
 */
type WorkspaceWriteRecord = {
  path?: string;
  resource?: string;
  workspace?: string;
  operation?: WorkspaceWriteOperation;
  /**
   * Which installed tool owns this record. Absent means `write_workspace_file`,
   * so task documents written before the edit tool existed still replay as the
   * exact write they were admitted for.
   */
  mode?: WorkspaceMutationMode;
  baselineEtag?: string;
  content?: string;
  mediaType?: string;
  /**
   * Binds retries to the original edit arguments. This record holds the
   * digest and intended full bytes without separate copies of the operands.
   */
  argumentDigest?: string;
  /** Exact acknowledged specification for which these bytes were admitted. */
  specificationVersion?: Pick<SpecificationVersion, keyof SpecificationVersion>;
  intent?: {
    status: IntentStatus;
    /** Durable tool attempt that committed the intent; a larger attempt means an owner retry. */
    attempt: number;
    at: number;
    evidence?: 'put' | 'readback';
    detail?: string;
  };
};

const WorkspaceWriteDoc = defineDoc({
  kind: 'xpod.piDurable.workspaceWrite',
  version: 1,
  scope: 'task',
  initial: (): WorkspaceWriteRecord => ({}),
  checkpointWhen: () => true,
});

const WORKSPACE_WRITE_ARGUMENTS_SCHEMA = obj({
  path: str({
    minLength: 1,
    maxLength: MAX_PATH_LENGTH,
    description: 'Workspace-relative file path inside the Run\'s Pod workspace, for example '
      + '"notes/plan.md". Absolute paths, remote URLs, ".." segments, encoded separators and '
      + 'Pod control resources are refused.',
  }),
  content: str({
    maxLength: MAX_WRITE_BYTES,
    description: 'Complete UTF-8 text of the file. Creating or replacing is chosen from the '
      + 'current file, and the owner must approve the exact destination and operation.',
  }),
});

type WorkspaceWriteArgs = { path: string; content: string };

const WORKSPACE_EDIT_ARGUMENTS_SCHEMA = obj({
  path: str({
    minLength: 1,
    maxLength: MAX_PATH_LENGTH,
    description: 'Workspace-relative file path inside the Run\'s Pod workspace, for example '
      + '"notes/plan.md". Absolute paths, remote URLs, ".." segments, encoded separators and '
      + 'Pod control resources are refused.',
  }),
  oldText: str({
    minLength: 1,
    maxLength: MAX_READBACK_BYTES,
    description: 'Exact literal text to replace. It must occur exactly once in the existing '
      + 'UTF-8 text file; an absent or ambiguous match is refused before the owner is asked.',
  }),
  newText: str({
    maxLength: MAX_READBACK_BYTES,
    description: 'Literal replacement text. It may be empty to delete the matched text. The '
      + 'owner must approve the exact destination before the file is replaced.',
  }),
});

type WorkspaceEditArgs = { path: string; oldText: string; newText: string };

export interface LocalWorkspaceWriteToolOptions {
  readonly checkSpecification?: CheckWorkspaceSpecification;
  readonly scope: RunProjectionScope;
  readonly binding: LocalWorkspaceReadBindingSource & LocalPiApprovalBindingSource;
  /** Re-resolve the current authorized Pod transport; `undefined` fails the call closed. */
  authorize(signal: AbortSignal): Promise<LocalWorkspaceReadAuthority | undefined>;
  readonly maxBytes?: number;
  readonly approvalExpiresInMs?: number;
}

export type LocalWorkspaceEditToolOptions = LocalWorkspaceWriteToolOptions;

/**
 * The installed `write_workspace_file` tool for durable local Pi Runs.
 *
 * Identity is never an argument. The call is bound, inside durable commits, to
 * the accepted Run receipt, its exact attempt, the active native submission and
 * the calling `pi.tool` task, exactly like the read and list tools. The accepted
 * workspace must be the verified Pod root or a canonical descendant, and every
 * resource stays inside it.
 *
 * A write is a three-stage operation:
 *
 * 1. Observe the current representation and record its exact strong ETag (or
 *    its absence) plus the intended bytes in local task state.
 * 2. Obtain the owner's decision through the existing approval gate/signal
 *    keyed by this same task, so the host's existing delivery reaches it.
 * 3. Commit one mutation intent, then send exactly one conditional PUT:
 *    `If-None-Match: *` for a create, `If-Match: <baseline ETag>` for a
 *    replace. There is no unconditional or partial write, no redirect, and no
 *    automatic retry after a transport loss.
 *
 * On interruption, the tool checks the exact stored bytes before completing.
 * An unresolved effect stays parked until the owner decides whether to retry,
 * confirm, or abandon it. Retry preserves the approved precondition.
 */
export function createLocalWorkspaceWriteTool(
  options: LocalWorkspaceWriteToolOptions,
): ToolRegistration<typeof WORKSPACE_WRITE_ARGUMENTS_SCHEMA> {
  const { scope, binding, authorize, root, maxBytes, approvalExpiresInMs } =
    mutationToolOptions(options, 'write');

  const tool = defineTool({
    name: 'write_workspace_file',
    description: 'Create or replace one UTF-8 text file in the workspace of the current Run. '
      + 'Pass a path relative to the workspace root; the owner must approve the exact destination '
      + 'and whether it is created or replaced.',
    parameters: WORKSPACE_WRITE_ARGUMENTS_SCHEMA,
    replay: 'safe',
    outputLimits: { maxBytes: 4 * 1024, maxLines: 20, retain: 'head' },
    async execute(args, api, context) {
      return runWorkspaceMutation({
        mode: 'write', scope, binding, authorize, root, maxBytes, approvalExpiresInMs,
        checkSpecification: options.checkSpecification,
        api, context,
        path: args.path,
        wholeContent: args.content,
      });
    },
  });
  return defineDurableTool(tool, { policy: 'reconcilable', reconcile: 'tool' }) as ToolRegistration<
    typeof WORKSPACE_WRITE_ARGUMENTS_SCHEMA
  >;
}

/**
 * The installed `edit_workspace_file` tool for durable local Pi Runs.
 *
 * It is the legacy Pi `edit` tool's single-replacement form: `oldText` must
 * appear exactly once in an existing UTF-8 text file, so the tool can derive the
 * complete intended bytes from the current representation. The replacement runs
 * through the same approved conditional-write and recovery path as
 * `write_workspace_file`. The task record binds the arguments and holds the
 * intended bytes for conditional writes and reconciliation.
 */
export function createLocalWorkspaceEditTool(
  options: LocalWorkspaceEditToolOptions,
): ToolRegistration<typeof WORKSPACE_EDIT_ARGUMENTS_SCHEMA> {
  const { scope, binding, authorize, root, maxBytes, approvalExpiresInMs } =
    mutationToolOptions(options, 'edit');

  const tool = defineTool({
    name: 'edit_workspace_file',
    description: 'Replace one uniquely occurring block of text in an existing UTF-8 text file in '
      + 'the workspace of the current Run. oldText must match the file literally exactly once and '
      + 'must not be empty; newText may be empty to delete the block. Pass a path relative to the '
      + 'workspace root; the owner must approve the exact destination.',
    parameters: WORKSPACE_EDIT_ARGUMENTS_SCHEMA,
    replay: 'safe',
    outputLimits: { maxBytes: 4 * 1024, maxLines: 20, retain: 'head' },
    async execute(args, api, context) {
      return runWorkspaceMutation({
        mode: 'edit', scope, binding, authorize, root, maxBytes, approvalExpiresInMs,
        checkSpecification: options.checkSpecification,
        api, context,
        path: args.path,
        oldText: args.oldText,
        newText: args.newText,
      });
    },
  });
  return defineDurableTool(tool, { policy: 'reconcilable', reconcile: 'tool' }) as ToolRegistration<
    typeof WORKSPACE_EDIT_ARGUMENTS_SCHEMA
  >;
}

/** Validate the shared binding once and resolve the bounded tool policy. */
function mutationToolOptions(
  options: LocalWorkspaceWriteToolOptions | undefined,
  mode: WorkspaceMutationMode,
) {
  const verb = mode === 'edit' ? 'edit' : 'write';
  const message = `Local workspace ${verb} requires a program-owned Run, Pod and approval binding source`;
  if (!options || !options.scope || !options.binding ||
      typeof options.binding.listCandidates !== 'function' ||
      typeof options.binding.acceptedRun !== 'function' ||
      typeof options.authorize !== 'function') {
    throw new Error(message);
  }
  const { scope, binding, authorize } = options;
  const root = normalizeVerifiedPodRoot(scope.podIri);
  const maxBytes = Number.isSafeInteger(options.maxBytes) && options.maxBytes! > 0
    ? Math.min(options.maxBytes!, MAX_WRITE_BYTES) : MAX_WRITE_BYTES;
  const approvalExpiresInMs = Number.isSafeInteger(options.approvalExpiresInMs) && options.approvalExpiresInMs! > 0
    ? options.approvalExpiresInMs! : APPROVAL_LIFETIME_MS;
  return { scope, binding, authorize, root, maxBytes, approvalExpiresInMs };
}

type WorkspaceMutationInput = {
  readonly checkSpecification?: CheckWorkspaceSpecification;
  readonly scope: RunProjectionScope;
  readonly binding: LocalWorkspaceReadBindingSource & LocalPiApprovalBindingSource;
  authorize(signal: AbortSignal): Promise<LocalWorkspaceReadAuthority | undefined>;
  readonly root: string;
  readonly maxBytes: number;
  readonly approvalExpiresInMs: number;
  readonly api: ToolExecutionApi;
  readonly context: HostContext;
  readonly path: string;
} & (
  | { readonly mode: 'write'; readonly wholeContent: string }
  | (WorkspaceEditArgs & { readonly mode: 'edit' })
);

/**
 * The one admitted mutation path shared by both installed tools.
 *
 * A mutation observes (or recovers) one baseline, records the exact intended
 * full bytes and strong ETag, asks the owner through the existing approval
 * gate, commits one intent, and sends at most one conditional PUT. An edit
 * derives its intended bytes from this same baseline, so it cannot approve one
 * version and write a replacement computed from another.
 */
async function runWorkspaceMutation(
  input: WorkspaceMutationInput,
): Promise<ToolExecutionResult | ToolPark> {
  const { mode, scope, binding, authorize, root, maxBytes, approvalExpiresInMs, api, context } = input;
  const { workspace, specification } = await selectWorkspaceBinding({
    scope, binding, root, api, context, operation: 'write',
  });
  const relative = canonicalWorkspaceSelector(input.path, 'write');
  if (typeof relative !== 'string') return mutationFailure(mode, 'invalid_path', relative.reason);
  const reserved = reservedPathProblem(relative);
  if (reserved) return mutationFailure(mode, 'reserved_path', reserved);

  let wholeContent = input.mode === 'write' ? input.wholeContent : undefined;
  let argumentDigest: string | undefined;
  if (mode === 'edit') {
    const invalid = editTextProblem(input.oldText, input.newText);
    if (invalid) return mutationFailure(mode, 'invalid_text', invalid);
    if (input.oldText === input.newText) {
      return mutationFailure(mode, 'noop', 'The workspace edit does not change the file');
    }
    argumentDigest = workspaceEditArgumentDigest(input);
  } else {
    const invalid = textProblem(wholeContent, maxBytes);
    if (invalid) return mutationFailure(mode, 'invalid_content', invalid);
  }

  const signal = context.abortSignal ?? new AbortController().signal;
  const authority = await authorizeWorkspaceBinding({
    authorize, root, signal, operation: 'write',
  });

  const resource = resolvePodWorkspaceResourceUrl(relative, workspaceManifest(workspace));
  if (!resource || !resource.startsWith(workspace) || !resource.startsWith(root) ||
      /[?#]/u.test(resource) || reservedPathProblem(resourcePath(resource))) {
    return mutationFailure(mode, 'outside_workspace', 'The requested file is outside the Run workspace');
  }

  // Copy the whole record out of the transaction: a nested draft is a live
  // proxy that must not escape the commit that read it.
  const existing = await api.commit(async tx => snapshot(await tx.doc(WorkspaceWriteDoc, api.taskId)), context);
  const tracked = specification !== undefined || existing.specificationVersion !== undefined;
  let specificationVersion: SpecificationVersion | undefined;
  if (tracked) {
    if (!input.checkSpecification || (existing.path !== undefined && !existing.specificationVersion)) {
      return mutationFailure(mode, 'specification_unavailable',
        'This workspace write has no admitted Worker specification version');
    }
    specificationVersion = await input.checkSpecification(api, context, resource, existing.specificationVersion);
    if (!specificationVersion || (existing.specificationVersion
      && !sameSpecificationVersion(specificationVersion, existing.specificationVersion))) {
      return mutationFailure(mode, 'specification_changed', 'The Worker specification changed after this write was admitted');
    }
  }
  const revalidate = specificationVersion && (async () => {
    const current = await input.checkSpecification!(api, context, resource, specificationVersion);
    if (!sameSpecificationVersion(current, specificationVersion)) {
      throw new Error('The Worker specification changed before the workspace write');
    }
    return authorizeWorkspaceBinding({ authorize, root, signal, operation: 'write' });
  });
  const boundMode = existing.mode ?? 'write';
  if (existing.path !== undefined && (existing.path !== relative || existing.resource !== resource ||
      existing.workspace !== workspace || boundMode !== mode ||
      (mode === 'edit'
        ? existing.argumentDigest !== argumentDigest
        : existing.content !== wholeContent))) {
    return mutationFailure(mode, 'rebound',
      mode === 'edit'
        ? 'The workspace edit is bound to another destination or arguments'
        : 'The workspace write is bound to another destination or body');
  }
  if (existing.intent) {
    return reconcileWorkspaceWrite({ record: existing, authority, api, context, signal, revalidate });
  }

  let record = existing;
  if (record.path === undefined) {
    const baseline = await readBoundedRepresentation(authority, resource, signal);
    if (baseline.status === 'redirect') {
      return mutationFailure(mode, 'redirect',
        'The workspace file lookup was redirected outside the Run workspace');
    }
    if (baseline.status === 'unavailable') {
      return mutationFailure(mode, 'transport', baseline.message);
    }
    if (baseline.status === 'invalid') {
      return mutationFailure(mode, 'invalid_target', baseline.message);
    }
    if (baseline.status === 'too_large') {
      return mutationFailure(mode, 'too_large', baseline.message);
    }
    let operation: WorkspaceWriteOperation;
    if (mode === 'edit') {
      if (baseline.status !== 'present') {
        return mutationFailure(mode, 'missing_file',
          'The workspace file to edit does not exist');
      }
      const match = literalReplacement(baseline.text, input.oldText, input.newText);
      if (match.status === 'no_match') {
        return mutationFailure(mode, 'no_match',
          'The oldText was not found in the workspace file');
      }
      if (match.status === 'ambiguous') {
        return mutationFailure(mode, 'ambiguous_match',
          'The oldText matches more than one location in the workspace file');
      }
      if (match.text === baseline.text) {
        return mutationFailure(mode, 'noop', 'The workspace edit does not change the file');
      }
      const invalid = textProblem(match.text, maxBytes);
      if (invalid) return mutationFailure(mode, 'invalid_content', invalid);
      wholeContent = match.text;
      // An edit never creates: it always replaces the exact baseline it read.
      operation = 'replace';
    } else {
      operation = baseline.status === 'absent' ? 'create' : 'replace';
    }
    record = {
      path: relative,
      resource,
      workspace,
      operation,
      ...(specificationVersion ? { specificationVersion } : {}),
      ...(baseline.status === 'present' ? { baselineEtag: baseline.etag } : {}),
      content: wholeContent,
      mediaType: mode === 'edit' && baseline.status === 'present'
        ? `${baseline.mediaType}; charset=utf-8` : workspaceMediaType(relative),
      ...(mode === 'edit'
        ? { mode: 'edit' as const, argumentDigest }
        : {}),
    };
    // The baseline (and the actual bytes, kept only locally) are durable
    // before the owner is asked, so the approval names a state that exists.
    await api.commit(async tx => {
      const state = await tx.doc(WorkspaceWriteDoc, api.taskId);
      if (state.path !== undefined) return;
      Object.assign(state, record);
    }, context);
  }
  if (!record.path || record.operation === undefined) {
    return mutationFailure(mode, 'unbound', `The workspace ${mode} has no recorded baseline`);
  }

  const approval = await resolveLocalPiApproval({
    args: {
      target: record.resource!,
      action: WRITE_ACTION,
      risk: 'medium',
      description: record.mode === 'edit'
        ? workspaceEditDescription(record.path)
        : workspaceWriteDescription(record.operation, record.path),
    },
    api, context, source: binding, expiresInMs: approvalExpiresInMs,
  });
  if (approval.status === 'pending') return localApprovalPark(approval.gate);
  const outcome = approval.decision?.outcome;
  if (outcome !== 'approved') {
    // Denial, expiry and cancellation all stop before any mutation intent,
    // so the Pod sees zero writes for this call.
    return mutationFailure(mode, 'not_approved',
      `The owner did not approve this workspace ${mode} `
      + `(${outcome ?? 'undecided'})`);
  }

  // A newer acknowledgement cannot approve bytes admitted for the older document.
  if (revalidate) await revalidate();

  const { attempt } = await durableToolContext(api, context);
  const intent = await api.commit(async tx => {
    const state = await tx.doc(WorkspaceWriteDoc, api.taskId);
    state.intent ??= { status: 'pending', attempt, at: api.now() };
    const current = snapshot(state).intent!;
    return current;
  }, context);
  if (intent.status !== 'pending') {
    return mutationFailure(mode, 'closed',
      `The approved workspace ${mode} already ended (${intent.status})`);
  }

  return applyWorkspaceWrite({
    record, attempt, authority, api, context, signal, revalidate,
  });
}

/** A detached deep copy of a task-scoped record. */
function snapshot(record: WorkspaceWriteRecord): WorkspaceWriteRecord {
  return JSON.parse(JSON.stringify(record)) as WorkspaceWriteRecord;
}

/** One PUT attempt, classified without ever assuming an unwritten effect. */
type PutOutcome =
  | { status: 'applied'; evidence: 'put' }
  | { status: 'conflict'; detail: string }
  | { status: 'refused'; detail: string }
  | { status: 'unknown' };

/** Send exactly one conditional mutation for the recorded baseline. */
async function conditionalWrite(input: {
  readonly record: WorkspaceWriteRecord;
  readonly content: string;
  readonly authority: LocalWorkspaceReadAuthority;
  readonly signal: AbortSignal;
}): Promise<PutOutcome> {
  const { record, content, authority, signal } = input;
  const body = new TextEncoder().encode(content);
  if (body.byteLength !== Buffer.byteLength(content, 'utf8') || body.byteLength > MAX_WRITE_BYTES) {
    return { status: 'refused', detail: 'The workspace file body is not valid bounded UTF-8 text' };
  }
  const precondition: Record<string, string> = record.operation === 'create'
    ? { 'if-none-match': '*' }
    : record.baselineEtag === undefined
      ? {}
      : { 'if-match': record.baselineEtag };
  if (record.operation === 'replace' && Object.keys(precondition).length === 0) {
    // A replace without a strong baseline would be an unconditional overwrite.
    return { status: 'refused', detail: 'The workspace file has no version baseline to replace' };
  }

  let response: Response;
  try {
    response = await authority.fetch(record.resource!, {
      method: 'PUT',
      headers: {
        'content-type': record.mediaType ?? 'text/plain; charset=utf-8',
        ...precondition,
      },
      body,
      redirect: 'error',
      cache: 'no-store',
      signal,
    });
  } catch {
    signal.throwIfAborted();
    return { status: 'unknown' };
  }
  await response.body?.cancel().catch(() => undefined);
  signal.throwIfAborted();
  if (response.url && response.url !== record.resource) {
    return { status: 'unknown' };
  }
  if (response.ok) return { status: 'applied', evidence: 'put' };
  if (response.status === 412 || response.status === 409) {
    return { status: 'conflict', detail: `The workspace file changed since it was approved (status ${response.status})` };
  }
  if (response.status >= 500 || response.status === 408 || response.status === 429) {
    return { status: 'unknown' };
  }
  return { status: 'refused', detail: writeStatusMessage(response.status) };
}

/** Record the settled intent and return the tool result for it. */
async function settleWrite(input: {
  readonly outcome: PutOutcome;
  readonly record: WorkspaceWriteRecord;
  readonly api: ToolExecutionApi;
  readonly context: HostContext;
  readonly readback?: boolean;
}) {
  const { outcome, record, api, context, readback } = input;
  const status: IntentStatus = outcome.status === 'unknown'
    ? 'pending'
    : outcome.status === 'applied' ? 'applied' : outcome.status;
  const detail = outcome.status === 'conflict' || outcome.status === 'refused'
    ? outcome.detail : undefined;
  await api.commit(async tx => {
    const state = await tx.doc(WorkspaceWriteDoc, api.taskId);
    if (!state.intent) return;
    state.intent = {
      ...state.intent,
      status,
      at: api.now(),
      ...(outcome.status === 'applied'
        ? { evidence: readback ? 'readback' as const : 'put' as const }
        : detail === undefined ? {} : { detail }),
    };
  }, context);
  return status === 'applied'
    ? writeSuccess(record, readback === true)
    : mutationFailure(record.mode ?? 'write',
      status === 'conflict' ? 'conflict' : 'rejected',
      outcome.status === 'unknown' ? `The workspace ${mutationVerb(record.mode)} outcome is unknown`
        : detail ?? `The workspace ${mutationVerb(record.mode)} failed`);
}

interface WorkspaceWriteExecution {
  readonly revalidate?: () => Promise<LocalWorkspaceReadAuthority>;
  readonly record: WorkspaceWriteRecord;
  readonly authority: LocalWorkspaceReadAuthority;
  readonly api: ToolExecutionApi;
  readonly context: HostContext;
  readonly signal: AbortSignal;
}

async function applyWorkspaceWrite(
  input: WorkspaceWriteExecution & { readonly attempt: number },
): Promise<ToolExecutionResult | ToolPark> {
  const { record, attempt, authority, api, context, signal } = input;
  const intent = await api.commit(async tx => {
    const state = await tx.doc(WorkspaceWriteDoc, api.taskId);
    if (!state.intent || state.intent.status !== 'pending') {
      throw new Error('The workspace write has no pending intent');
    }
    state.intent.attempt = attempt;
    return { ...state.intent };
  }, context);
  const currentAuthority = input.revalidate ? await input.revalidate() : authority;
  const outcome = await conditionalWrite({ record, content: record.content!, authority: currentAuthority, signal });
  if (outcome.status !== 'unknown') return settleWrite({ outcome, record, api, context });
  return reconcileWorkspaceWrite({ ...input, record: { ...record, intent } });
}

async function reconcileWorkspaceWrite(input: WorkspaceWriteExecution): Promise<ToolExecutionResult | ToolPark> {
  const { record, authority, api, context, signal } = input;
  const intent = record.intent!;
  if (intent.status === 'applied') return writeSuccess(record, intent.evidence === 'readback');
  const mode = record.mode ?? 'write';
  if (intent.status === 'conflict') {
    return mutationFailure(mode, 'conflict',
      intent.detail ?? 'The workspace file changed since it was approved');
  }
  if (intent.status === 'refused') {
    return mutationFailure(mode, 'rejected',
      intent.detail ?? 'The Pod rejected the workspace write');
  }
  const current = await readBoundedRepresentation(authority, record.resource!, signal);
  if (current.status === 'present' && current.text === record.content &&
      (record.mode !== 'edit' || current.mediaType === record.mediaType?.split(';', 1)[0])) {
    return settleWrite({
      outcome: { status: 'applied', evidence: 'put' }, record, api, context, readback: true,
    });
  }

  const { attempt } = await durableToolContext(api, context);
  if (attempt > intent.attempt && (current.status === 'absent' || current.status === 'present')) {
    const matchesBaseline = record.operation === 'create' ? current.status === 'absent'
      : current.status === 'present' && current.etag === record.baselineEtag;
    if (matchesBaseline) return applyWorkspaceWrite({ ...input, attempt });
    return settleWrite({
      outcome: { status: 'conflict', detail: 'The workspace file changed after the write was approved' },
      record, api, context,
    });
  }
  return parkDurableEffectRecovery(api, context, {
    tool: mode === 'edit' ? 'edit_workspace_file' : 'write_workspace_file',
    description: mode === 'edit'
      ? `The workspace edit of ${record.path} cannot be confirmed.`
      : `The workspace ${record.operation} of ${record.path} cannot be confirmed.`,
  });
}

type Representation =
  | { readonly status: 'absent' }
  | { readonly status: 'present'; readonly etag: string; readonly text: string; readonly mediaType: string }
  | { readonly status: 'redirect' }
  | { readonly status: 'too_large'; readonly message: string }
  | { readonly status: 'invalid'; readonly message: string }
  | { readonly status: 'unavailable'; readonly message: string };

/** Read the whole current representation, bounded, with its exact strong validator. */
async function readBoundedRepresentation(
  authority: LocalWorkspaceReadAuthority,
  resource: string,
  signal: AbortSignal,
): Promise<Representation> {
  let response: Response;
  try {
    response = await authority.fetch(resource, {
      method: 'GET',
      headers: { accept: '*/*' },
      redirect: 'error',
      cache: 'no-store',
      signal,
    });
  } catch {
    signal.throwIfAborted();
    return { status: 'unavailable', message: 'The workspace file could not be read' };
  }
  if (response.url && response.url !== resource) {
    await response.body?.cancel().catch(() => undefined);
    return { status: 'redirect' };
  }
  if (response.status === 404 || response.status === 410) {
    await response.body?.cancel().catch(() => undefined);
    return { status: 'absent' };
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    if (response.status >= 300 && response.status < 400) return { status: 'redirect' };
    return { status: 'unavailable', message: writeStatusMessage(response.status) };
  }
  const etag = response.headers.get('etag')?.trim();
  if (!etag || !STRONG_ETAG.test(etag)) {
    await response.body?.cancel().catch(() => undefined);
    return { status: 'invalid', message: 'The workspace file has no strong version to replace' };
  }
  const mediaType = (response.headers.get('content-type') ?? '').split(';', 1)[0]!.trim().toLowerCase();
  if (response.status !== 200 || !mediaType || !isTextualMediaType(mediaType)) {
    await response.body?.cancel().catch(() => undefined);
    return { status: 'invalid', message: 'The workspace resource is not a text file' };
  }
  const read = await readBoundedText(response, MAX_READBACK_BYTES, UTF8).catch(() => undefined);
  signal.throwIfAborted();
  if (!read) return { status: 'invalid', message: 'The workspace file is not valid UTF-8 text' };
  if (read === 'too_large') {
    return { status: 'too_large', message: 'The workspace file is larger than this tool may replace' };
  }
  if (read.text.includes('\u0000')) {
    return { status: 'invalid', message: 'The workspace resource is not a text file' };
  }
  return { status: 'present', etag, text: read.text, mediaType };
}

/** Only a canonical relative path that cannot name a Pod control resource. */
function reservedPathProblem(path: string): string | undefined {
  if (/%/u.test(path)) {
    // Any escape could decode into a reserved name or a separator; the write
    // path must be the exact spelling a user typed.
    return 'The requested path is not a canonical workspace path';
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return 'The requested path is not a canonical workspace path';
  }
  for (const segment of decoded.split('/')) {
    // A resource pathname has one leading empty segment; the relative form does not.
    if (segment.length === 0) continue;
    if (RESERVED_SEGMENT.test(segment) || RESERVED_SUFFIX.test(segment)) {
      return 'The requested path is a reserved Pod control or metadata resource';
    }
  }
  if (RESERVED_SUFFIX.test(decoded)) return 'The requested path is a reserved Pod control or metadata resource';
  return undefined;
}

function textProblem(content: unknown, maxBytes: number): string | undefined {
  if (typeof content !== 'string') return 'The workspace file body must be text';
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes === 0 && content.length > 0) return 'The workspace file body is not valid UTF-8 text';
  if (bytes > maxBytes) return `The workspace file body is larger than ${maxBytes} bytes`;
  if (content.includes('\u0000')) return 'The workspace file body is not text';
  // A lone surrogate would be written as U+FFFD, so the stored bytes would not
  // be the bytes this call was approved for.
  const encoded = new TextEncoder().encode(content);
  if (UTF8.decode(encoded) !== content) {
    return 'The workspace file body is not valid UTF-8 text';
  }
  return undefined;
}

/** Validate the edit operands before any Pod request or approval. */
function editTextProblem(oldText: unknown, newText: unknown): string | undefined {
  if (typeof oldText !== 'string' || oldText.length === 0) {
    return 'The workspace edit requires nonempty oldText';
  }
  if (typeof newText !== 'string') return 'The workspace edit requires UTF-8 newText';
  for (const [label, text] of [['oldText', oldText], ['newText', newText]] as const) {
    if (text.includes('\u0000')) return `The workspace ${label} is not text`;
    if (Buffer.byteLength(text, 'utf8') > MAX_READBACK_BYTES) {
      return `The workspace ${label} is larger than ${MAX_READBACK_BYTES} bytes`;
    }
    // A lone surrogate would be written as U+FFFD, so the stored bytes would
    // not be the bytes this call was approved for.
    if (UTF8.decode(new TextEncoder().encode(text)) !== text) {
      return `The workspace ${label} is not valid UTF-8 text`;
    }
  }
  return undefined;
}

/**
 * Bind an edit call to its exact arguments. The digest, never the text itself,
 * is what the task record keeps, so a retry or resume cannot substitute a
 * different replacement or recompute a different baseline.
 */
function workspaceEditArgumentDigest(args: WorkspaceEditArgs): string {
  return createHash('sha256').update(JSON.stringify([
    'xpod.local-pi.workspace-edit.v1', args.path, args.oldText, args.newText,
  ])).digest('hex');
}

/**
 * One literal replacement against the whole current representation.
 *
 * Overlapping occurrences count as separate matches, so a replacement is only
 * admitted when exactly one start position matches; `"aa"` in `"aaa"` is
 * ambiguous rather than silently taking the first one.
 */
function literalReplacement(
  text: string,
  oldText: string,
  newText: string,
): { status: 'unique'; text: string } | { status: 'no_match' } | { status: 'ambiguous' } {
  const found = text.indexOf(oldText);
  if (found === -1) return { status: 'no_match' };
  if (text.indexOf(oldText, found + 1) !== -1) return { status: 'ambiguous' };
  return {
    status: 'unique',
    text: `${text.slice(0, found)}${newText}${text.slice(found + oldText.length)}`,
  };
}

function resourcePath(resource: string): string {
  try {
    return decodeURIComponent(new URL(resource).pathname);
  } catch {
    return resource;
  }
}

function workspaceMediaType(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return 'text/markdown; charset=utf-8';
  if (lower.endsWith('.json')) return 'application/json; charset=utf-8';
  if (lower.endsWith('.ttl')) return 'text/turtle; charset=utf-8';
  if (lower.endsWith('.csv')) return 'text/csv; charset=utf-8';
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'text/html; charset=utf-8';
  if (lower.endsWith('.xml')) return 'application/xml; charset=utf-8';
  return 'text/plain; charset=utf-8';
}

function workspaceWriteDescription(operation: WorkspaceWriteOperation, path: string): string {
  // Destination and operation only: no bytes, digest, transcript or private id.
  return operation === 'create'
    ? `Create the workspace file "${path}".`
    : `Replace the workspace file "${path}".`;
}

function workspaceEditDescription(path: string): string {
  // Destination and operation only: never the old/new text or its digest.
  return `Edit the workspace file "${path}".`;
}

/** The operation noun used in stable messages and diagnostics. */
function mutationVerb(mode: WorkspaceMutationMode | undefined): 'write' | 'edit' {
  return mode === 'edit' ? 'edit' : 'write';
}

function writeStatusMessage(status: number): string {
  if (status === 401 || status === 403) return 'The Pod refused access to the workspace file';
  if (status === 412 || status === 409) return 'The workspace file changed since it was approved (status 412)';
  if (status === 413) return 'The Pod refused the workspace file because it is too large';
  if (status === 428) return 'The Pod requires a conditional write, which this call did not have';
  if (status >= 300 && status < 400) return 'The workspace file write requires a redirect, which is not permitted';
  return `The workspace file could not be written (status ${status})`;
}

function writeSuccess(record: WorkspaceWriteRecord, readback: boolean) {
  const bytes = Buffer.byteLength(record.content ?? '', 'utf8');
  const details: Record<string, string | number> = {
    path: record.path ?? '',
    operation: record.operation ?? 'create',
    bytes,
    verified: readback ? 'readback' : 'conditional-put',
  };
  if (record.mediaType !== undefined) details.mediaType = record.mediaType;
  // The installed write tool keeps its exact original API and result wording;
  // the edit tool reports its own operation without changing that shape.
  const text = record.mode === 'edit'
    ? `Edited ${record.path} (${bytes} bytes, `
      + `${readback ? 'verified by read-back' : 'conditional write applied'}).`
    : `${record.operation === 'create' ? 'Created' : 'Replaced'} ${record.path} `
      + `(${bytes} bytes, ${readback ? 'verified by read-back' : 'conditional write applied'}).`;
  if (record.mode === 'edit') details.operation = 'edit';
  return {
    output: [{ type: 'text' as const, text }],
    details,
  };
}

function writeFailure(code: string, message: string) {
  return {
    isError: true as const,
    output: [{ type: 'text' as const, text: message }],
    diagnostics: [{ severity: 'error' as const, code, message }],
  };
}

/** A refusal whose code keeps the exact `workspace_write_*` names, and adds `workspace_edit_*` ones. */
function mutationFailure(mode: WorkspaceMutationMode, code: string, message: string) {
  return writeFailure(`workspace_${mode}_${code}`, message);
}
