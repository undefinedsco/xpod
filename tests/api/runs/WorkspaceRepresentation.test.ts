import { describe, expect, it, vi } from 'vitest';
import { MAX_WORKSPACE_REPRESENTATION_BYTES, readBoundedRepresentation, readBoundedText } from '../../../src/api/runs/WorkspaceRepresentation';

const resource = 'https://pod.example/alice/workspaces/default/spec.md';
const headers = { 'content-type': 'text/markdown; charset=utf-8', etag: '"v1"' };
const read = (response: Response) => readBoundedRepresentation({ fetch: vi.fn(async () => response) as typeof fetch }, resource);

describe('complete workspace representation', () => {
  it('reads UTF-8 text with its quoted strong ETag using the authorized fetch without redirects or caches', async () => {
    const fetch = vi.fn(async () => new Response('规范', { headers }));
    const signal = new AbortController().signal;
    await expect(readBoundedRepresentation({ fetch }, resource, signal)).resolves.toEqual({
      status: 'present', etag: '"v1"', text: '规范', mediaType: 'text/markdown',
    });
    expect(fetch).toHaveBeenCalledWith(resource, expect.objectContaining({ method: 'GET', redirect: 'error', cache: 'no-store', signal }));
  });

  it.each(['', 'W/"weak"', 'unquoted', '"first", "second"', '"has space"'])('refuses invalid ETag %j', async etag => {
    expect((await read(new Response('body', { headers: { ...headers, etag } }))).status).toBe('invalid');
  });

  it.each([404, 410])('reports a missing file for HTTP %s', async status => {
    expect((await read(new Response(null, { status }))).status).toBe('absent');
  });

  it.each([301, 302, 307, 308])('refuses HTTP %s redirects', async status => {
    expect((await read(new Response(null, { status, headers: { location: 'https://foreign.example/spec.md' } }))).status).toBe('redirect');
  });

  it('refuses a redirected or foreign response even if the fetch implementation followed the redirect', async () => {
    const response = new Response('foreign body', { headers });
    Object.defineProperty(response, 'url', { value: 'https://foreign.example/spec.md' });
    expect((await read(response)).status).toBe('redirect');
  });

  it.each([401, 403, 500])('reports unavailable HTTP %s', async status => {
    expect((await read(new Response(null, { status }))).status).toBe('unavailable');
  });

  it.each([
    { status: 206, headers },
    { headers: { ...headers, 'content-range': 'bytes 0-2/100' } },
    { headers: { etag: '"v1"' } },
    { headers: { ...headers, 'content-type': 'application/octet-stream' } },
    { headers: { ...headers, 'content-length': '999' } },
    { headers: { ...headers, 'content-length': 'invalid' } },
  ])('refuses incomplete or non-text representations %#', async init => {
    expect((await read(new Response(new TextEncoder().encode('body'), init))).status).toBe('invalid');
  });

  it.each([new Uint8Array([0xff]), new Uint8Array([0x61, 0x00, 0x62])])('refuses invalid UTF-8 and NUL text %#', async body => {
    expect((await read(new Response(body, { headers }))).status).toBe('invalid');
  });

  it('does not compare decoded compressed bytes against the wire content length', async () => {
    expect((await read(new Response('decoded', { headers: { ...headers, 'content-encoding': 'gzip', 'content-length': '1' } }))).status).toBe('present');
  });

  it('cancels a declared oversized response before reading its body', async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ cancel });
    const result = await read(new Response(body, { headers: { ...headers, 'content-length': String(MAX_WORKSPACE_REPRESENTATION_BYTES + 1) } }));
    expect(result.status).toBe('too_large');
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('cancels a streamed oversized body and never returns a truncated prefix', async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(MAX_WORKSPACE_REPRESENTATION_BYTES + 1)); }, cancel,
    });
    expect((await read(new Response(body, { headers }))).status).toBe('too_large');
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('decodes UTF-8 split across streamed chunks only after collecting the complete bounded body', async () => {
    const bytes = new TextEncoder().encode('规范');
    const body = new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(bytes.slice(0, 1)); controller.enqueue(bytes.slice(1)); controller.close();
    } });
    await expect(readBoundedText(new Response(body), bytes.length, new TextDecoder('utf-8', { fatal: true })))
      .resolves.toEqual({ text: '规范', bytes: bytes.length });
  });

  it('propagates cancellation instead of converting it into unavailable success', async () => {
    const controller = new AbortController(); controller.abort();
    const fetch = vi.fn(async () => { controller.signal.throwIfAborted(); return new Response('unreachable'); });
    await expect(readBoundedRepresentation({ fetch }, resource, controller.signal)).rejects.toThrow();
  });
});
