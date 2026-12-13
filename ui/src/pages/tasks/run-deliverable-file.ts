/**
 * Saves one user-selected local workspace file as an opaque Pod raw resource.
 *
 * Pod has no shared model resource for arbitrary user deliverables, and
 * drizzle-solid's document helper requires a table row plus an RDF mutation.
 * This therefore uses the existing authenticated LDP raw-resource path: an
 * exact URI, opaque bytes, and `If-None-Match: *` so an existing file is never
 * replaced. A lost acknowledgement is recovered by re-reading the same URI
 * and comparing its bytes before reporting the save as confirmed.
 */

export const OPAQUE_DELIVERABLE_CONTENT_TYPE = 'application/octet-stream';

export interface DeliverableScope {
  webId: string;
  podIri: string;
  runId: string;
}

export interface DeliverableFileDraft {
  fileName: string;
  bytes: Uint8Array;
  /** Exact absolute Pod resource URI, already resolved by `resolveDeliverableDestination`. */
  destination: string;
}

export interface SavedDeliverable {
  uri: string;
  fileName: string;
  byteLength: number;
  contentType: string;
  /** The exact content was already present, as happens after a lost write receipt. */
  confirmedExisting: boolean;
}

/** The selected destination is not an exact resource under the active Pod. */
export class DeliverableDestinationError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'DeliverableDestinationError';
  }
}

/** The destination already holds different bytes; nothing was overwritten. */
export class DeliverableContentConflictError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'DeliverableContentConflictError';
  }
}

/** The write may have committed, so retrying must reuse this exact draft. */
export class DeliverableWriteUnconfirmedError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'DeliverableWriteUnconfirmedError';
  }
}

/** The Pod definitively refused the write; no retry of the same request will help. */
export class DeliverableWriteRejectedError extends Error {
  public readonly status: number;

  public constructor(status: number) {
    super(`The Pod rejected the file write: HTTP ${status}`);
    this.name = 'DeliverableWriteRejectedError';
    this.status = status;
  }
}

function httpUrl(value: string, name: string, allowFragment = false): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new DeliverableDestinationError(`${name} must be an absolute HTTP(S) URL`);
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) {
    throw new DeliverableDestinationError(`${name} must be an HTTP(S) URL without credentials`);
  }
  if (url.search || (!allowFragment && url.hash)) {
    throw new DeliverableDestinationError(`${name} must not contain a query or fragment`);
  }
  return url;
}

function podRoot(podIri: string): URL {
  const url = httpUrl(podIri, 'The selected Pod');
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url;
}

/** C0 controls and DEL are never valid in a selected file name or Run id. */
function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function validateFileName(fileName: string): void {
  if (!fileName || fileName === '.' || fileName === '..' || hasControlCharacter(fileName) ||
      fileName.includes('/') || fileName.includes('\\')) {
    throw new DeliverableDestinationError('The selected file name cannot be used as a Pod resource');
  }
}

/** Reject dot segments before URL normalization can silently change the selected path. */
function rejectDotSegments(input: string): void {
  const path = input
    .replace(/^[a-z][a-z\d+.-]*:\/\/[^/]*/iu, '')
    .split(/[?#]/u, 1)[0] ?? '';
  for (const segment of path.split('/')) {
    let decoded = segment;
    try { decoded = decodeURIComponent(segment); } catch {
      throw new DeliverableDestinationError('The Pod destination contains an invalid escape');
    }
    if (decoded === '.' || decoded === '..' || hasControlCharacter(decoded)) {
      throw new DeliverableDestinationError('The Pod destination contains an invalid path segment');
    }
  }
}

/**
 * Resolves an absolute Pod URI or a Pod-relative path. A destination ending in
 * `/` uses the selected file's name; every other destination is the exact
 * resource URI. The caller chooses the location, so no directory convention is
 * introduced here.
 */
export function resolveDeliverableDestination(podIri: string, input: string, fileName: string): string {
  const pod = podRoot(podIri);
  validateFileName(fileName);
  const trimmed = input.trim();
  if (!trimmed || trimmed.startsWith('//') || hasControlCharacter(trimmed)) {
    throw new DeliverableDestinationError('Choose an exact resource in the active Pod');
  }
  if (/%2f|%5c/iu.test(trimmed) || trimmed.includes('\\')) {
    throw new DeliverableDestinationError('The Pod destination contains an encoded path separator');
  }
  rejectDotSegments(trimmed);

  let destination: URL;
  if (/^[a-z][a-z\d+.-]*:/iu.test(trimmed)) {
    destination = httpUrl(trimmed, 'The Pod destination');
  } else {
    try {
      destination = new URL(trimmed.replace(/^\/+/u, ''), pod);
    } catch {
      throw new DeliverableDestinationError('The Pod destination is invalid');
    }
  }
  if (destination.protocol !== 'http:' && destination.protocol !== 'https:') {
    throw new DeliverableDestinationError('The Pod destination must use HTTP(S)');
  }
  if (destination.username || destination.password || destination.search || destination.hash) {
    throw new DeliverableDestinationError('The Pod destination must not contain credentials, a query, or a fragment');
  }
  if (destination.origin !== pod.origin || !destination.pathname.startsWith(pod.pathname)) {
    throw new DeliverableDestinationError('The Pod destination is outside the active Pod');
  }
  if (destination.pathname.endsWith('/')) {
    destination.pathname += encodeURIComponent(fileName);
  }
  // CSS reserves these auxiliary resources for access control and server metadata.
  if (/\.(?:acl|acr|meta)$/iu.test(decodeURIComponent(destination.pathname))) {
    throw new DeliverableDestinationError('Choose a file destination, not a Pod control resource');
  }
  return destination.href;
}

function validateScope(scope: DeliverableScope): void {
  httpUrl(scope.webId, 'The active WebID', true);
  if (!scope.runId.trim() || hasControlCharacter(scope.runId)) {
    throw new DeliverableDestinationError('A source Run is required');
  }
  podRoot(scope.podIri);
}

function validateDraft(scope: DeliverableScope, draft: DeliverableFileDraft): string {
  if (!(draft.bytes instanceof Uint8Array)) {
    throw new DeliverableDestinationError('The selected deliverable draft is invalid');
  }
  const destination = resolveDeliverableDestination(scope.podIri, draft.destination, draft.fileName);
  if (destination !== draft.destination) throw new DeliverableDestinationError('The selected deliverable destination changed');
  return destination;
}

/** Compare in chunks so an occupied URI cannot force an unbounded read into memory. */
async function matchesStoredBytes(response: Response, expected: Uint8Array): Promise<boolean> {
  if (!response.body) return expected.byteLength === 0;
  const reader = response.body.getReader();
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return offset === expected.byteLength;
      if (value.length > expected.byteLength - offset || value.some((byte, index) => byte !== expected[offset + index])) {
        await reader.cancel();
        return false;
      }
      offset += value.length;
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * Writes exactly `draft.bytes` to `draft.destination` and verifies the stored
 * bytes. It never replaces an existing resource: a 412 response is resolved by
 * reading that exact URI, which makes a retry after a lost receipt idempotent.
 */
export async function saveSelectedDeliverable(input: {
  fetch: typeof globalThis.fetch;
  scope: DeliverableScope;
  draft: DeliverableFileDraft;
  signal?: AbortSignal;
}): Promise<SavedDeliverable> {
  validateScope(input.scope);
  const uri = validateDraft(input.scope, input.draft);
  input.signal?.throwIfAborted();

  let response: Response;
  try {
    response = await input.fetch(uri, {
      method: 'PUT',
      headers: {
        'content-type': OPAQUE_DELIVERABLE_CONTENT_TYPE,
        'if-none-match': '*',
      },
      body: input.draft.bytes.slice().buffer,
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      signal: input.signal,
    });
  } catch {
    input.signal?.throwIfAborted();
    throw new DeliverableWriteUnconfirmedError(`The write to ${uri} was not confirmed`);
  }
  await response.body?.cancel().catch(() => undefined);
  input.signal?.throwIfAborted();

  const confirmedExisting = response.status === 412;
  if (!confirmedExisting && !response.ok) {
    if (response.status >= 500) {
      throw new DeliverableWriteUnconfirmedError(`The Pod did not confirm the write to ${uri}`);
    }
    throw new DeliverableWriteRejectedError(response.status);
  }

  let matches: boolean;
  try {
    const stored = await input.fetch(uri, {
      method: 'GET', headers: { accept: '*/*' }, credentials: 'omit', redirect: 'error', cache: 'no-store', signal: input.signal,
    });
    if (!stored.ok) {
      await stored.body?.cancel();
      throw new Error('Pod readback unavailable');
    }
    matches = await matchesStoredBytes(stored, input.draft.bytes);
  } catch {
    input.signal?.throwIfAborted();
    throw new DeliverableWriteUnconfirmedError(`Could not verify the stored file at ${uri}`);
  }
  input.signal?.throwIfAborted();
  if (!matches) throw new DeliverableContentConflictError(`The stored content differs from the selected file: ${uri}`);
  return {
    uri,
    fileName: input.draft.fileName,
    byteLength: input.draft.bytes.byteLength,
    contentType: OPAQUE_DELIVERABLE_CONTENT_TYPE,
    confirmedExisting,
  };
}
