/** Largest complete UTF-8 workspace representation accepted by the host. */
export const MAX_WORKSPACE_REPRESENTATION_BYTES = 128 * 1024;
const MAX_READBACK_BYTES = MAX_WORKSPACE_REPRESENTATION_BYTES;
const STRONG_ETAG = /^"[\x21\x23-\x7e\xa0-\xff]*"$/u;
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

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

export type Representation =
  | { readonly status: 'absent' }
  | { readonly status: 'present'; readonly etag: string; readonly text: string; readonly mediaType: string }
  | { readonly status: 'redirect' }
  | { readonly status: 'too_large'; readonly message: string }
  | { readonly status: 'invalid'; readonly message: string }
  | { readonly status: 'unavailable'; readonly message: string };

/** Read the whole current representation, bounded, with its exact strong validator. */
export async function readBoundedRepresentation(
  authority: { readonly fetch: typeof fetch },
  resource: string,
  signal?: AbortSignal,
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
    signal?.throwIfAborted();
    return { status: 'unavailable', message: 'The workspace file could not be read' };
  }
  if (response.redirected || (response.url && response.url !== resource)) {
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
    return { status: 'unavailable', message: response.status === 401 || response.status === 403
      ? 'The Pod refused access to the workspace file'
      : `The workspace file could not be read (status ${response.status})` };
  }
  const etag = response.headers.get('etag');
  if (!etag || (!STRONG_ETAG.test(etag) || !etag.endsWith('"'))) {
    await response.body?.cancel().catch(() => undefined);
    return { status: 'invalid', message: 'The workspace file has no strong version to replace' };
  }
  const mediaType = (response.headers.get('content-type') ?? '').split(';', 1)[0]!.trim().toLowerCase();
  if (response.status !== 200 || response.headers.has('content-range') || !mediaType || !isTextualMediaType(mediaType)) {
    await response.body?.cancel().catch(() => undefined);
    return { status: 'invalid', message: 'The workspace resource is not a text file' };
  }
  const read = await readBoundedText(response, MAX_READBACK_BYTES, UTF8).catch(() => undefined);
  signal?.throwIfAborted();
  if (!read) return { status: 'invalid', message: 'The workspace file is not valid UTF-8 text' };
  if (read === 'too_large') {
    return { status: 'too_large', message: 'The workspace file is larger than this tool may replace' };
  }
  // Fetch decodes compression before delivering bytes. Only identity responses
  // can be compared directly to their wire Content-Length.
  const length = response.headers.get('content-length');
  const coding = response.headers.get('content-encoding')?.toLowerCase();
  if (length !== null && (!coding || coding === 'identity') && (!/^\d+$/u.test(length) || Number(length) !== read.bytes)) {
    return { status: 'invalid', message: 'The workspace file length does not match its response' };
  }
  if (read.text.includes('\u0000')) {
    return { status: 'invalid', message: 'The workspace resource is not a text file' };
  }
  return { status: 'present', etag, text: read.text, mediaType };
}
