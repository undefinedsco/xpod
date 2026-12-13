import { describe, expect, it, vi } from 'vitest';
import {
  IndexRebuildDeferred,
  PodSearchIndexRebuilder,
  type PodSearchIndexRebuildCheckpoint,
  type PodSearchIndexRebuildStep,
} from '../../../src/api/ai-config/PodSearchIndexRebuilder';

describe('PodSearchIndexRebuilder', () => {
  it('walks the owner Pod and rebuilds text sources from actual resource bytes', async () => {
    const indexTextSource = vi.fn(async () => undefined);
    const trustedFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === 'https://pod.example/alice/') {
        return new Response('<> <http://www.w3.org/ns/ldp#contains> <notes/a.md>, <private/> .', { headers: { 'content-type': 'text/turtle' } });
      }
      if (url.endsWith('/private/')) {
        return new Response('<> a <http://www.w3.org/ns/ldp#Container> .', { headers: { 'content-type': 'text/turtle' } });
      }
      return new Response('# Hello\nPod text', { headers: { 'content-type': 'text/markdown', etag: '"v1"' } });
    }) as typeof fetch;
    const rebuilder = new PodSearchIndexRebuilder({ trustedFetch, indexTextSource, maxResources: 20 });

    const result = await rebuilder.rebuildText({ webId: 'https://pod.example/alice/profile/card#me', podUrl: 'https://pod.example/alice/' });

    expect(result).toEqual({ scanned: 3, indexed: 1, skipped: 2, failed: 0 });
    expect(indexTextSource).toHaveBeenCalledWith({
      source: 'https://pod.example/alice/notes/a.md', workspace: 'https://pod.example/alice/',
      contentType: 'text/markdown', sourceVersion: '"v1"',
    }, '# Hello\nPod text');
  });

  it('feeds the same bounded Pod resources to the vector re-embedding executor', async () => {
    const indexVectorSource = vi.fn(async () => undefined);
    const trustedFetch = vi.fn(async (input: RequestInfo | URL) => String(input).endsWith('/')
      ? new Response('<> <http://www.w3.org/ns/ldp#contains> <a.txt> .', { headers: { 'content-type': 'text/turtle' } })
      : new Response('semantic text', { headers: { 'content-type': 'text/plain' } })) as typeof fetch;
    const rebuilder = new PodSearchIndexRebuilder({ trustedFetch, indexVectorSource });

    await expect(rebuilder.rebuildVector({ webId: 'https://pod.example/alice#me', podUrl: 'https://pod.example/' }))
      .resolves.toEqual({ scanned: 2, indexed: 1, skipped: 1, failed: 0 });
    expect(indexVectorSource).toHaveBeenCalledWith(expect.objectContaining({ source: 'https://pod.example/a.txt' }), 'semantic text');
  });

  it('cancels an oversized resource stream and never fetches a link that normalizes outside the Pod', async () => {
    const podUrl = 'https://pod.example/alice/';
    const cancel = vi.fn();
    const indexTextSource = vi.fn(async () => undefined);
    const trustedFetch = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      if (String(input) === podUrl) {
        return new Response('<> <http://www.w3.org/ns/ldp#contains> <huge.txt>, <ok.txt>, <%2e%2e/outside.txt> .', {
          headers: { 'content-type': 'text/turtle' },
        });
      }
      if (String(input).endsWith('/huge.txt')) {
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) { controller.enqueue(new Uint8Array(257)); },
          cancel,
        }), { headers: { 'content-type': 'text/plain' } });
      }
      return new Response('valid', { headers: { 'content-type': 'text/plain' } });
    });
    const rebuilder = new PodSearchIndexRebuilder({
      trustedFetch: trustedFetch as typeof fetch, indexTextSource, maxResourceBytes: 256,
    });

    await expect(rebuilder.rebuildText({ webId: `${podUrl}profile/card#me`, podUrl }))
      .resolves.toEqual({ scanned: 3, indexed: 1, skipped: 2, failed: 0 });
    expect(cancel).toHaveBeenCalledOnce();
    expect(trustedFetch.mock.calls.map(([url]) => url)).toEqual([podUrl, `${podUrl}huge.txt`, `${podUrl}ok.txt`]);
    expect(trustedFetch.mock.calls.every(([, init]) => init?.redirect === 'error')).toBe(true);
    expect(indexTextSource).toHaveBeenCalledTimes(1);
    expect(indexTextSource).toHaveBeenCalledWith(expect.objectContaining({ source: `${podUrl}ok.txt` }), 'valid');
  });

  it('resumes after the last completed batch without indexing or fetching that batch again', async () => {
    const root = 'https://pod.example/alice/';
    const owner = { webId: `${root}profile/card#me`, podUrl: root };
    const content = 'private fixture text';
    const fetch = vi.fn(async (input: RequestInfo | URL) => String(input) === root
      ? new Response('<> <http://www.w3.org/ns/ldp#contains> <first.txt>, <second.txt> .', {
        headers: { 'content-type': 'text/turtle' },
      })
      : new Response(content, { headers: { 'content-type': 'text/plain' } }));
    const indexVectorSource = vi.fn(async () => undefined);
    const persisted = new Map<string, string>();
    let interrupted = false;
    const step: PodSearchIndexRebuildStep = async (key, run) => {
      const checkpoint = persisted.get(key);
      if (checkpoint) return JSON.parse(checkpoint) as PodSearchIndexRebuildCheckpoint;
      if (!interrupted && key === 'index-vector-2') {
        interrupted = true;
        throw new Error('worker interruption');
      }
      const result = await run();
      persisted.set(key, JSON.stringify(result));
      return result;
    };

    const create = () => new PodSearchIndexRebuilder({ trustedFetch: fetch as typeof globalThis.fetch, indexVectorSource, batchSize: 1 });
    await expect(create().rebuildVector(owner, step)).rejects.toThrow('worker interruption');
    expect(indexVectorSource).toHaveBeenCalledTimes(1);
    await expect(create().rebuildVector(owner, step)).resolves.toEqual({
      scanned: 3, indexed: 2, skipped: 1, failed: 0,
    });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([root, `${root}first.txt`, `${root}second.txt`]);
    expect(indexVectorSource).toHaveBeenCalledTimes(2);
    expect([...persisted.keys()]).toEqual(['index-vector-0', 'index-vector-1', 'index-vector-2']);
    expect([...persisted.values()].join('')).not.toContain(content);
  });

  it('preserves completed work and retries only the unread source after a temporary Pod failure', async () => {
    const podUrl = 'https://pod.example/alice/';
    const owner = { webId: `${podUrl}profile/card#me`, podUrl };
    const first = `${podUrl}first.txt`;
    const second = `${podUrl}second.txt`;
    let attempts = 0;
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === podUrl) {
        return new Response('<> <http://www.w3.org/ns/ldp#contains> <first.txt>, <second.txt> .', {
          headers: { 'content-type': 'text/turtle' },
        });
      }
      if (String(input) === second && ++attempts === 1) {
        return new Response('temporary service failure', { status: 503, headers: { 'retry-after': '120' } });
      }
      return new Response('fixture text', { headers: { 'content-type': 'text/plain' } });
    });
    const indexVectorSource = vi.fn(async () => undefined);
    const create = () => new PodSearchIndexRebuilder({ trustedFetch: fetch as typeof globalThis.fetch, indexVectorSource });
    const before = Date.now();
    const failure = await create().rebuildVector(owner).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(IndexRebuildDeferred);
    if (!(failure instanceof IndexRebuildDeferred)) throw new Error('Expected a deferred rebuild');
    expect(failure.reason).toBe('source_temporarily_unavailable');
    expect(failure.retryAt).toBeGreaterThanOrEqual(before + 120_000);
    expect(failure.retryAt).toBeLessThanOrEqual(Date.now() + 120_000);
    expect(failure.checkpoint).toEqual({
      resources: [podUrl, first, second],
      result: { scanned: 2, indexed: 1, skipped: 1, failed: 0 },
    });

    await expect(create().rebuildVector(owner, undefined, failure.checkpoint)).resolves.toEqual({
      scanned: 3, indexed: 2, skipped: 1, failed: 0,
    });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([podUrl, first, second, second]);
    expect(indexVectorSource).toHaveBeenCalledTimes(2);
  });

  it.each(['headers', 'body'] as const)('resumes the interrupted source after the Pod socket closes during %s', async (phase) => {
    const podUrl = 'https://pod.example/alice/';
    const owner = { webId: `${podUrl}profile/card#me`, podUrl };
    let connected = false;
    const trustedFetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === podUrl) {
        return new Response('<> <http://www.w3.org/ns/ldp#contains> <read.txt>, <interrupted.txt>, <forbidden.txt> .', {
          headers: { 'content-type': 'text/turtle' },
        });
      }
      if (String(input).endsWith('/forbidden.txt')) return new Response(null, { status: 403 });
      if (!connected && String(input).endsWith('/interrupted.txt')) {
        if (phase === 'headers') {
          throw Object.assign(new TypeError('fixture disconnect'), { code: 'ECONNRESET' });
        }
        return new Response(new ReadableStream({
          start(controller) {
            controller.error(new TypeError('fixture disconnect', { cause: { code: 'UND_ERR_SOCKET' } }));
          },
        }), { headers: { 'content-type': 'text/plain' } });
      }
      return new Response('fixture text', { headers: { 'content-type': 'text/plain' } });
    });
    const indexVectorSource = vi.fn(async () => undefined);
    const rebuilder = new PodSearchIndexRebuilder({ trustedFetch: trustedFetch as typeof fetch, indexVectorSource });
    const failure = await rebuilder.rebuildVector(owner).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(IndexRebuildDeferred);
    if (!(failure instanceof IndexRebuildDeferred)) throw new Error('Expected a deferred rebuild');
    expect(failure.reason).toBe('source_temporarily_unavailable');
    expect(failure.checkpoint?.result).toEqual({ scanned: 2, indexed: 1, skipped: 1, failed: 0 });

    connected = true;
    await expect(rebuilder.rebuildVector(owner, undefined, failure.checkpoint))
      .resolves.toEqual({ scanned: 4, indexed: 2, skipped: 1, failed: 1 });
    expect(trustedFetch.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
      '/alice/', '/alice/read.txt', '/alice/interrupted.txt', '/alice/interrupted.txt', '/alice/forbidden.txt',
    ]);
    expect(indexVectorSource).toHaveBeenCalledTimes(2);
  });
});
