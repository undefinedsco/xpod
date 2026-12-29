import { defineTool, type ToolExecutionApi, type ToolRegistration } from '@earendil-works/pi-durable';
import { arr, int, obj, oneOf, opt, str } from '@earendil-works/pi-schema';
import { Parser as TurtleParser } from 'n3';
import { normalizeVerifiedPodRoot } from '../ai-gateway/pod/normalizeVerifiedPodRoot';
import { resolvePodWorkspaceResourceUrl } from '../../solidfs/PodSolidFsHttpClient';
import {
  selectLocalPiApprovalBinding,
  type LocalPiApprovalSelectionFailure,
} from './LocalPiApprovalBinding';
import type {
  LocalRunApprovalCandidate,
  LocalRunDispatchReceipt,
  LocalRunNativeSubmission,
} from './LocalRunDispatchStore';
import type { RunProjectionScope } from './RunProjectionOutbox';
import { defineDurableTool } from './PiDurableToolRecovery';

/** Longest path accepted in one call; a Pod relative path never needs more. */
const MAX_PATH_LENGTH = 512;

/** Bytes and lines a single read may return to the model. */
const MAX_READ_BYTES = 64 * 1024;
const MAX_READ_LINES = 400;

/**
 * Slack the SDK's own output bound needs so it never trims the truncation
 * marker this tool appends when it returns an excerpt instead of the file.
 */
const TRUNCATION_NOTE_BYTES = 512;
const TRUNCATION_NOTE_LINES = 4;

/** Bounds for one directory listing: metadata body, direct children and output. */
const MAX_DIRECTORY_BYTES = 256 * 1024;
const MAX_DIRECTORY_ENTRIES = 500;
const MAX_DIRECTORY_OUTPUT_BYTES = 64 * 1024;

/** The only containment predicate this tool reads. */
const LDP_CONTAINS = 'http://www.w3.org/ns/ldp#contains';

/** Turtle media types a Pod may use for an LDP container representation. */
const DIRECTORY_MEDIA_TYPES = new Set([
  'text/turtle', 'application/x-turtle', 'application/n-triples', 'text/n3',
]);

/** The one runner whose accepted Run may read this device's workspace. */
const LOCAL_PI_RUNNER = 'pi:pi';

type WorkspaceManifest = Parameters<typeof resolvePodWorkspaceResourceUrl>[1];
type ToolContext = Parameters<ToolRegistration['execute']>[2];
type WorkspaceOperation = 'read' | 'list' | 'write';
type WorkspaceEntryType = 'file' | 'directory';

/** One direct child name relative to the listed directory. */
type WorkspaceEntry = {
  name: string;
  type: WorkspaceEntryType;
};

/**
 * The exact accepted Run behind one native tool call.
 *
 * `listCandidates` is the same program-owned source the approval tool uses: the
 * local dispatch rows for this conversation, which exclude terminal
 * projections. `acceptedRun` resolves the durable acceptance for a selected
 * Run, so the tool never trusts the model for identity, workspace or attempt.
 */
export interface LocalWorkspaceReadBindingSource {
  listCandidates(
    conversationId: number,
  ): readonly LocalRunApprovalCandidate[] | Promise<readonly LocalRunApprovalCandidate[]>;
  acceptedRun(runId: string): {
    readonly receipt: LocalRunDispatchReceipt;
    readonly workspace: string;
    readonly runner: string;
    readonly task?: string;
    readonly specification?: string;
    readonly submission?: LocalRunNativeSubmission;
  } | undefined;
}

/**
 * The verified owner transport for one device scope.
 *
 * `root` is the authoritative Pod root the transport is bound to; the tool
 * refuses to read unless it equals the verified Pod root of this device scope,
 * and the accepted Run's workspace must be that root or a canonical descendant.
 * `fetch` is an already authenticated owner transport, so this module never
 * holds, copies or returns a token.
 */
export interface LocalWorkspaceReadAuthority {
  readonly root: string;
  readonly fetch: typeof fetch;
}

interface LocalWorkspaceToolBindingOptions {
  /** The program-owned device scope this tool was installed for. */
  readonly scope: RunProjectionScope;
  readonly binding: LocalWorkspaceReadBindingSource;
  /**
   * Re-resolve the current authorized Pod transport. Returning `undefined`
   * fails the call closed: no unauthenticated or cached-authority read runs.
   */
  authorize(signal: AbortSignal): Promise<LocalWorkspaceReadAuthority | undefined>;
}

export interface LocalWorkspaceReadToolOptions extends LocalWorkspaceToolBindingOptions {
  readonly maxBytes?: number;
  readonly maxLines?: number;
}

export interface LocalWorkspaceListToolOptions extends LocalWorkspaceToolBindingOptions {
  /** Metadata body bound; oversized containers are refused, never truncated. */
  readonly maxBytes?: number;
  /** Direct-child bound; a larger container is refused. */
  readonly maxEntries?: number;
  /** Bound for the model-visible listing text and its details. */
  readonly maxOutputBytes?: number;
}

const WORKSPACE_READ_ARGUMENTS_SCHEMA = obj({
  path: str({
    minLength: 1,
    maxLength: MAX_PATH_LENGTH,
    description: 'Workspace-relative path inside the Run\'s Pod workspace, for example '
      + '"notes/plan.md". Absolute paths, remote URLs and ".." segments are refused.',
  }),
});

const WORKSPACE_DIRECTORY_ARGUMENTS_SCHEMA = obj({
  path: opt(str({
    minLength: 1,
    maxLength: MAX_PATH_LENGTH,
    description: 'Workspace-relative directory inside the Run\'s Pod workspace, for example '
      + '"notes". Omit it, or pass ".", to list the workspace root. A single trailing slash is '
      + 'ignored. Absolute paths, remote URLs, queries, fragments and ".." segments are refused.',
  })),
});

const WORKSPACE_DIRECTORY_OUTPUT_SCHEMA = obj({
  directory: str({
    minLength: 1,
    maxLength: MAX_PATH_LENGTH,
    description: 'The listed directory relative to the workspace root; "." is the root.',
  }),
  entries: arr(obj({
    name: str({
      minLength: 1,
      maxLength: MAX_PATH_LENGTH,
      description: 'Direct child name relative to the listed directory; never an absolute IRI.',
    }),
    type: oneOf(['file', 'directory']),
  })),
  count: int({ minimum: 0 }),
});

/**
 * The installed read-only workspace file tool for durable local Pi Runs.
 *
 * Identity is never an argument. The call is bound, inside one durable commit,
 * to the accepted Run receipt, its exact attempt, the active native submission
 * and the calling `pi.tool` task, using the same fail-closed selection the
 * approval gate uses. The accepted workspace must be the verified Pod root of
 * the device scope or a canonical descendant of it (an ordinary scoped Run
 * workspace), the transport must be bound to that exact Pod root, and the
 * resolved resource must stay inside the accepted workspace.
 *
 * It is a `readonly` tool: it has no external effect, so a rerun after a crash
 * simply reads again. The response is bounded in bytes and lines; oversized
 * resources are refused instead of partially returned.
 */
export function createLocalWorkspaceReadTool(
  options: LocalWorkspaceReadToolOptions,
): ToolRegistration<typeof WORKSPACE_READ_ARGUMENTS_SCHEMA> {
  assertWorkspaceToolBinding(options, 'read');
  const { scope, binding, authorize } = options;
  const root = normalizeVerifiedPodRoot(scope.podIri);
  const maxBytes = positiveBound(options.maxBytes ?? MAX_READ_BYTES, 'byte');
  const maxLines = positiveBound(options.maxLines ?? MAX_READ_LINES, 'line');

  const tool = defineTool({
    name: 'read_workspace_file',
    description: 'Read one text file from the workspace of the current Run. '
      + 'Pass a path relative to the workspace root.',
    parameters: WORKSPACE_READ_ARGUMENTS_SCHEMA,
    replay: 'safe',
    // The body already returns a bounded excerpt with its own marker. These
    // limits stay just above that bound so the SDK keeps the excerpt and its
    // marker rather than cutting the marker off the end of the tail.
    outputLimits: {
      maxBytes: maxBytes + TRUNCATION_NOTE_BYTES,
      maxLines: maxLines + TRUNCATION_NOTE_LINES,
      retain: 'head',
    },
    async execute(args, api, context) {
      const { workspace } = await selectWorkspaceBinding({
        scope, binding, root, api, context, operation: 'read',
      });
      const relative = canonicalWorkspaceSelector(args.path, 'read');
      if (typeof relative !== 'string') return workspaceReadFailure(relative.reason);

      const signal = context.abortSignal ?? new AbortController().signal;
      const authority = await authorizeWorkspaceBinding({
        authorize, root, signal, operation: 'read',
      });

      const resource = resolvePodWorkspaceResourceUrl(relative, workspaceManifest(workspace));
      if (!resource || !resource.startsWith(workspace) || !resource.startsWith(root)) {
        return workspaceReadFailure('The requested path is outside the Run workspace');
      }

      let response: Response;
      try {
        response = await authority.fetch(resource, {
          method: 'GET',
          headers: { accept: 'text/plain, text/markdown, text/turtle, application/json, application/ld+json' },
          redirect: 'error',
          cache: 'no-store',
          signal,
        });
      } catch (error) {
        signal.throwIfAborted();
        return workspaceReadFailure(`The workspace file could not be read (${transportMessage(error)})`);
      }
      if (response.url && response.url !== resource) {
        await response.body?.cancel().catch(() => undefined);
        return workspaceReadFailure('The workspace file read was redirected outside the Run workspace');
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return workspaceReadFailure(readStatusMessage(response.status));
      }
      const mediaType = (response.headers.get('content-type') ?? '').split(';', 1)[0]!.trim().toLowerCase();
      if (!isTextualMediaType(mediaType)) {
        await response.body?.cancel().catch(() => undefined);
        return workspaceReadFailure('The workspace resource is not a text file');
      }
      const read = await readBoundedText(response, maxBytes);
      if (read === 'too_large') {
        return workspaceReadFailure(`The workspace file is larger than ${maxBytes} bytes`);
      }
      if (read.text.includes('\u0000')) {
        return workspaceReadFailure('The workspace resource is not a text file');
      }
      const bounded = boundLines(read.text, maxLines);
      return {
        output: [{ type: 'text', text: bounded.text }],
        details: {
          path: relative,
          mediaType,
          bytes: read.bytes,
          lines: bounded.lines,
          truncated: bounded.truncated,
        },
      };
    },
  });
  // `defineDurableTool` widens its parameter to any registration so it can serve
  // every tool; this one keeps its own parameter and details type.
  return defineDurableTool(tool, { policy: 'readonly' }) as ToolRegistration<typeof WORKSPACE_READ_ARGUMENTS_SCHEMA>;
}

/** Read the immediate children of a directory within the accepted Run workspace. */
export function createLocalWorkspaceListTool(
  options: LocalWorkspaceListToolOptions,
): ToolRegistration<
  typeof WORKSPACE_DIRECTORY_ARGUMENTS_SCHEMA,
  { directory: string; entries: WorkspaceEntry[]; count: number }
> {
  assertWorkspaceToolBinding(options, 'list');
  const { scope, binding, authorize } = options;
  const root = normalizeVerifiedPodRoot(scope.podIri);
  const maxBytes = positiveBound(options.maxBytes ?? MAX_DIRECTORY_BYTES, 'byte', 'listing');
  const maxEntries = positiveBound(options.maxEntries ?? MAX_DIRECTORY_ENTRIES, 'entry', 'listing');
  const maxOutputBytes = positiveBound(options.maxOutputBytes ?? MAX_DIRECTORY_OUTPUT_BYTES, 'output byte', 'listing');

  const tool = defineTool({
    name: 'list_workspace_directory',
    description: 'List the direct children of one directory in the workspace of the current Run. '
      + 'Omit path, or pass ".", to list the workspace root. A workspace-relative directory is '
      + 'listed with one trailing slash ignored. Names are relative to the listed directory.',
    parameters: WORKSPACE_DIRECTORY_ARGUMENTS_SCHEMA,
    structuredOutputSchema: WORKSPACE_DIRECTORY_OUTPUT_SCHEMA,
    replay: 'safe',
    outputLimits: {
      maxBytes: maxOutputBytes + 1024,
      maxLines: maxEntries + 4,
      retain: 'head',
    },
    async execute(args, api, context) {
      const { workspace } = await selectWorkspaceBinding({
        scope, binding, root, api, context, operation: 'list',
      });
      const relative = canonicalWorkspaceSelector(args.path, 'list');
      if (typeof relative !== 'string') {
        return workspaceListFailure('workspace_list_invalid_path', relative.reason);
      }

      const signal = context.abortSignal ?? new AbortController().signal;
      const authority = await authorizeWorkspaceBinding({
        authorize, root, signal, operation: 'list',
      });

      const directory = resolveWorkspaceDirectoryUrl(relative, workspace);
      if (!directory || !directory.startsWith(workspace) || !directory.startsWith(root)) {
        return workspaceListFailure(
          'workspace_list_outside_workspace',
          'The requested directory is outside the Run workspace',
        );
      }

      let response: Response;
      try {
        response = await authority.fetch(directory, {
          method: 'GET',
          headers: { accept: 'text/turtle' },
          redirect: 'error',
          cache: 'no-store',
          signal,
        });
      } catch {
        signal.throwIfAborted();
        return workspaceListFailure(
          'workspace_list_transport',
          'The workspace directory could not be listed',
        );
      }
      // A response that landed anywhere else is not the container that was
      // authorized, so it is refused before a single child is emitted.
      if (response.url && response.url !== directory) {
        await response.body?.cancel().catch(() => undefined);
        return workspaceListFailure(
          'workspace_list_redirect',
          'The workspace directory listing was redirected outside the Run workspace',
        );
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return workspaceListFailure('workspace_list_status', listStatusMessage(response.status));
      }
      const mediaType = (response.headers.get('content-type') ?? '').split(';', 1)[0]!.trim().toLowerCase();
      if (!DIRECTORY_MEDIA_TYPES.has(mediaType)) {
        await response.body?.cancel().catch(() => undefined);
        return workspaceListFailure(
          'workspace_list_media_type',
          'The workspace directory metadata is not Turtle',
        );
      }
      const read = await readBoundedText(response, maxBytes).catch(() => undefined);
      signal.throwIfAborted();
      if (!read) return workspaceListFailure('workspace_list_transport', 'The Pod directory response could not be read');
      if (read === 'too_large') {
        return workspaceListFailure(
          'workspace_list_too_large',
          `The workspace directory metadata is larger than ${maxBytes} bytes`,
        );
      }
      if (read.text.includes('\u0000')) {
        return workspaceListFailure('workspace_list_invalid_metadata', 'The workspace directory metadata is invalid');
      }

      const entries = directChildren(read.text, directory, maxEntries);
      if (entries === 'invalid') {
        return workspaceListFailure('workspace_list_invalid_metadata', 'The workspace directory metadata is invalid');
      }
      if (entries === 'too_many') {
        return workspaceListFailure(
          'workspace_list_too_large',
          `The workspace directory contains more than ${maxEntries} entries`,
        );
      }
      const output = directoryListingText(relative, entries);
      const details = { directory: relative || '.', entries: [...entries], count: entries.length };
      if (Buffer.byteLength(output) > maxOutputBytes ||
          Buffer.byteLength(JSON.stringify(details)) > maxOutputBytes) {
        return workspaceListFailure(
          'workspace_list_too_large',
          `The workspace directory listing is larger than ${maxOutputBytes} bytes`,
        );
      }
      return {
        output: [{ type: 'text', text: output }],
        structuredOutput: details,
        details,
      };
    },
  });
  return defineDurableTool(tool, { policy: 'readonly' }) as ToolRegistration<
    typeof WORKSPACE_DIRECTORY_ARGUMENTS_SCHEMA,
    { directory: string; entries: WorkspaceEntry[]; count: number }
  >;
}

function assertWorkspaceToolBinding(
  options: LocalWorkspaceToolBindingOptions | undefined,
  operation: WorkspaceOperation,
): void {
  const message = `Local ${workspaceOperationName(operation)} requires a program-owned Run and Pod binding source`;
  if (!options) throw new Error(message);
  const { scope, binding, authorize } = options;
  if (!scope || !binding || typeof binding.listCandidates !== 'function' ||
      typeof binding.acceptedRun !== 'function' || typeof authorize !== 'function') {
    throw new Error(message);
  }
}

/** Resolve the exact local Run, attempt and native submission before using its workspace. */
export async function selectWorkspaceBinding(input: {
  readonly scope: RunProjectionScope;
  readonly binding: LocalWorkspaceReadBindingSource;
  readonly root: string;
  readonly api: ToolExecutionApi;
  readonly context: ToolContext;
  readonly operation: WorkspaceOperation;
}): Promise<{
  workspace: string;
  receipt: LocalRunDispatchReceipt;
  submission: LocalRunNativeSubmission;
  task?: string;
  specification?: string;
}> {
  const { scope, binding, root, api, context, operation } = input;
  const selection = await api.commit(async tx => selectLocalPiApprovalBinding(tx, {
    conversationId: api.conversationId,
    taskId: api.taskId,
    callId: api.callId,
    candidates: await binding.listCandidates(api.conversationId),
  }), context);
  if (selection.status !== 'selected') {
    throw new Error(workspaceBindingMessage(selection, operation));
  }
  const accepted = binding.acceptedRun(selection.binding.runId);
  if (!accepted) throw new Error(`The ${workspaceOperationName(operation)} is not bound to an accepted local Run`);
  const { receipt, submission } = accepted;
  if (receipt.runId !== selection.binding.runId ||
      receipt.requestId !== selection.binding.requestId ||
      receipt.attemptId !== selection.binding.attemptId ||
      receipt.targetDeviceId !== scope.deviceId) {
    throw new Error(`The ${workspaceOperationName(operation)} is bound to another Run attempt`);
  }
  if (!submission || submission.conversationId !== selection.binding.conversationId ||
      submission.submissionId !== selection.binding.submissionId) {
    throw new Error(`The ${workspaceOperationName(operation)} is bound to another native submission`);
  }
  // The accepted workspace is either the verified Pod root itself or an
  // ordinary scoped directory below it. A foreign root, a sibling resource
  // or a non-canonical spelling is refused: this device holds no
  // authorization record for any other storage.
  const workspace = acceptedWorkspaceRoot(accepted.workspace, root);
  if (!workspace) throw new Error('The Run workspace is not inside this device\'s verified Pod root');
  if (accepted.runner !== LOCAL_PI_RUNNER) {
    throw new Error('The Run workspace does not belong to this Pi execution');
  }
  return { workspace, receipt, submission, task: accepted.task, specification: accepted.specification };
}

/** Recheck current Pod access before each tool call. */
export async function authorizeWorkspaceBinding(input: {
  authorize(signal: AbortSignal): Promise<LocalWorkspaceReadAuthority | undefined>;
  readonly root: string;
  readonly signal: AbortSignal;
  readonly operation: WorkspaceOperation;
}): Promise<LocalWorkspaceReadAuthority> {
  const { authorize, root, signal, operation } = input;
  const authority = await authorize(signal);
  signal.throwIfAborted();
  if (!authority) {
    throw new Error(`The ${workspaceOperationName(operation)} is awaiting authorized Pod access`);
  }
  if (normalizeVerifiedPodRoot(authority.root) !== root) {
    throw new Error('The Pod transport does not match this Run\'s workspace');
  }
  return authority;
}

/** A refusal message for a selection that found no unique active Run. */
function workspaceBindingMessage(
  selection: LocalPiApprovalSelectionFailure,
  operation: WorkspaceOperation,
): string {
  if (selection.status === 'absent') {
    return 'No accepted local Run is bound to this Pi conversation';
  }
  const binding = `${capitalize(workspaceOperationName(operation))} binding`;
  if (selection.status === 'ambiguous') {
    return `${binding} is ambiguous (${selection.reason})`;
  }
  return `${binding} is stale (${selection.reason})`;
}

function workspaceOperationName(operation: WorkspaceOperation): string {
  if (operation === 'read') return 'workspace read';
  if (operation === 'write') return 'workspace write';
  return 'workspace directory listing';
}

function capitalize(value: string): string {
  return value.length === 0 ? value : `${value[0]!.toUpperCase()}${value.slice(1)}`;
}

/** Validate a path without resolving parent or encoded separator segments. */
export function canonicalWorkspaceSelector(
  input: string | undefined,
  operation: WorkspaceOperation,
): string | { readonly reason: string } {
  const file = operation !== 'list';
  const noun = file ? 'path' : 'directory';
  const verb = operation === 'read' ? 'read' : operation === 'write' ? 'written' : 'listed';
  if (input === undefined) {
    return file
      ? { reason: `The requested ${noun} is empty or padded` }
      : '';
  }
  if (typeof input !== 'string' || input.length === 0 || input !== input.trim()) {
    return { reason: `The requested ${noun} is empty or padded` };
  }
  if (input.length > MAX_PATH_LENGTH || /[\u0000-\u001f\u007f]/u.test(input)) {
    return { reason: `The requested ${noun} is not a valid workspace ${noun}` };
  }
  if (input.startsWith('/') || input.startsWith('\\') || /^[a-z][a-z0-9+.-]*:/iu.test(input) ||
      input.includes('://') || input.includes('?') || input.includes('#')) {
    return { reason: `Only a workspace-relative ${noun} may be ${verb}` };
  }
  // Percent-encoded dots and separators reach the Pod as a different resource
  // than the one named here once its own decoder normalizes them, so they are
  // refused rather than forwarded.
  if (/%2e|%2f|%5c/iu.test(input)) {
    return { reason: `The requested ${noun} is not a canonical workspace path` };
  }
  // Exactly one trailing separator is the container spelling of the same
  // directory; a second one is an empty segment and therefore not canonical.
  const trimmed = operation === 'list' && /[\\/]$/u.test(input) ? input.slice(0, -1) : input;
  if (operation === 'list' && (trimmed === '' || trimmed === '.')) return '';
  // A file read keeps its original meaning: repeated separators collapse to
  // one boundary. A directory selector is stricter, so `notes//sub` cannot
  // name two different containers depending on how the Pod decodes it.
  const segments = file
    ? trimmed.split(/[\\/]+/u)
    : trimmed.split(/[\\/]/u);
  if (segments.includes('..')) {
    return { reason: `The requested ${noun} leaves the Run workspace` };
  }
  if (segments.some(segment => segment.length === 0 || segment === '.')) {
    // A file read has always collapsed dot and empty segments away; keep that
    // exact wording and behaviour. A directory selector is refused instead of
    // guessed, so the message names the canonical-path rule it broke.
    return {
      reason: file
        ? `The requested ${noun} leaves the Run workspace`
        : `The requested ${noun} is not a canonical workspace path`,
    };
  }
  return segments.join('/');
}

/**
 * The accepted Run workspace, when it is the verified Pod root or a canonical
 * descendant of it.
 *
 * A scoped workspace below the owner's verified root is an ordinary accepted
 * Run layout, so it may read inside its own directory. Anything else — another
 * Pod, a sibling of the root, an unnormalized spelling, a query or fragment —
 * is not authorized by this device and yields `undefined`.
 */
function acceptedWorkspaceRoot(workspace: string, root: string): string | undefined {
  // An encoded separator or dot segment would reach the Pod as a different
  // directory than the one named here, so it is not a canonical workspace.
  if (/%2e|%2f|%5c/iu.test(workspace)) return undefined;
  let normalized: string;
  try {
    normalized = normalizeVerifiedPodRoot(workspace);
  } catch {
    return undefined;
  }
  return normalized.startsWith(root) ? normalized : undefined;
}

export function workspaceManifest(root: string): WorkspaceManifest {
  // The resolver only consumes `workspace`; the remaining fields make the
  // value a real SolidFS manifest instead of a lookalike.
  return { workspace: root, cwd: root, projection: 'direct', entries: [] };
}

/** Resolve a directory through the common workspace URL resolver. */
function resolveWorkspaceDirectoryUrl(relative: string, workspace: string): string | undefined {
  if (relative === '') return workspace;
  const resolved = resolvePodWorkspaceResourceUrl(relative, workspaceManifest(workspace));
  if (!resolved || !resolved.startsWith(workspace) || /[?#]/u.test(resolved)) return undefined;
  return resolved.endsWith('/') ? resolved : `${resolved}/`;
}

/** Read containment metadata only for the exact directory and direct children. */
function directChildren(
  turtle: string,
  directory: string,
  maxEntries: number,
): readonly WorkspaceEntry[] | 'invalid' | 'too_many' {
  let quads;
  try {
    quads = new TurtleParser({ baseIRI: directory, format: 'text/turtle' }).parse(turtle);
  } catch {
    return 'invalid';
  }
  const byName = new Map<string, WorkspaceEntry>();
  for (const quad of quads) {
    if (quad.predicate.value !== LDP_CONTAINS) continue;
    // Only the exact container that was fetched may contribute children.
    if (quad.subject.termType !== 'NamedNode' || quad.subject.value !== directory) continue;
    if (quad.object.termType !== 'NamedNode') continue;
    const child = directChild(directory, quad.object.value);
    if (!child) continue;
    const existing = byName.get(child.name);
    if (existing) {
      // The same direct name with two kinds is contradictory metadata, not a
      // list this tool may silently pick a winner from.
      if (existing.type !== child.type) return 'invalid';
      continue;
    }
    if (byName.size >= maxEntries) return 'too_many';
    byName.set(child.name, child);
  }
  return [...byName.values()].sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
}

function directChild(directory: string, childIri: string): WorkspaceEntry | undefined {
  if (!childIri.startsWith(directory)) return undefined;
  const remainder = childIri.slice(directory.length);
  if (remainder.length === 0) return undefined;
  const type: WorkspaceEntryType = remainder.endsWith('/') ? 'directory' : 'file';
  const name = type === 'directory' ? remainder.slice(0, -1) : remainder;
  if (name.length === 0 || name.length > MAX_PATH_LENGTH || name === '.' || name === '..') return undefined;
  // One direct segment only: no separators, query, fragment, control character
  // or an encoded separator/dot that a Pod may normalize into another path.
  if (/[\\/?#\u0000-\u001f\u007f]/u.test(name)) return undefined;
  if (/%2e|%2f|%5c/iu.test(name)) return undefined;
  return { name, type };
}

function directoryListingText(directory: string, entries: readonly WorkspaceEntry[]): string {
  const header = `directory ${directory === '' ? '.' : directory}`;
  if (entries.length === 0) return `${header}\n(empty)`;
  return `${header}\n${entries.map(entry => `${entry.type}\t${entry.name}`).join('\n')}`;
}

function workspaceReadFailure(message: string) {
  return {
    isError: true as const,
    output: [{ type: 'text' as const, text: message }],
    diagnostics: [{ severity: 'error' as const, code: 'workspace_read_refused', message }],
  };
}

function workspaceListFailure(code: string, message: string) {
  return {
    isError: true as const,
    output: [{ type: 'text' as const, text: message }],
    diagnostics: [{ severity: 'error' as const, code, message }],
  };
}

export function readStatusMessage(status: number): string {
  if (status === 404 || status === 410) return 'The workspace file was not found';
  if (status === 401 || status === 403) return 'The Pod refused access to the workspace file';
  if (status >= 300 && status < 400) return 'The workspace file read requires a redirect, which is not permitted';
  return `The workspace file could not be read (status ${status})`;
}

function listStatusMessage(status: number): string {
  if (status === 404 || status === 410) return 'The workspace directory was not found';
  if (status === 401 || status === 403) return 'The Pod refused access to the workspace directory';
  if (status >= 300 && status < 400) {
    return 'The workspace directory listing requires a redirect, which is not permitted';
  }
  return `The workspace directory could not be listed (status ${status})`;
}

function transportMessage(error: unknown): string {
  // Only the stable transport code is reported; URLs, headers and tokens never
  // enter the model transcript or the Run details.
  if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') {
    return error.code;
  }
  return 'transport_error';
}

export function isTextualMediaType(mediaType: string): boolean {
  // The Pod does not always label a resource; an unlabeled body still has to
  // pass the NUL/byte checks, so it is treated as text rather than hidden.
  if (!mediaType) return true;
  if (mediaType.startsWith('text/')) return true;
  if (mediaType.endsWith('+json') || mediaType.endsWith('+xml')) return true;
  return new Set([
    'application/json', 'application/ld+json', 'application/xml', 'application/x-turtle',
    'application/n-triples', 'application/n-quads', 'application/sparql-query',
    'application/sparql-update', 'application/yaml', 'application/toml',
    'application/javascript', 'application/x-www-form-urlencoded', 'application/csv',
  ]).has(mediaType);
}

/**
 * Read at most `maxBytes` of a resource.
 *
 * A declared oversized length is refused before the body is read, and a body
 * that crosses the limit in flight is cancelled. A partial file is never
 * returned as if it were the whole one.
 */
export async function readBoundedText(
  response: Response,
  maxBytes: number,
  decoder = new TextDecoder(),
): Promise<{ readonly text: string; readonly bytes: number } | 'too_large'> {
  const declared = Number(response.headers.get('content-length') ?? Number.NaN);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    return 'too_large';
  }
  const reader = response.body?.getReader();
  if (!reader) return { text: '', bytes: 0 };
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return 'too_large';
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: decoder.decode(merged), bytes };
}

function boundLines(text: string, maxLines: number): {
  readonly text: string;
  readonly lines: number;
  readonly truncated: boolean;
} {
  const lines = countLines(text);
  if (lines <= maxLines) return { text, lines, truncated: false };
  const kept = text.split('\n').slice(0, maxLines).join('\n');
  return {
    // The marker is outside the file's own content, so the model can tell a
    // complete file from a bounded excerpt.
    text: `${kept}\n\n[truncated: showing ${maxLines} of ${lines} lines]`,
    lines,
    truncated: true,
  };
}

function countLines(text: string): number {
  if (text.length === 0) return 0;
  const breaks = text.split('\n').length - 1;
  return text.endsWith('\n') ? breaks : breaks + 1;
}

function positiveBound(value: number, label: string, tool: 'read' | 'listing' = 'read'): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`Local workspace ${tool} requires a positive ${label} bound`);
  }
  return value;
}
