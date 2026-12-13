import { describe, expect, it, vi } from 'vitest';
import {
  DeliverableContentConflictError,
  DeliverableDestinationError,
  DeliverableWriteRejectedError,
  DeliverableWriteUnconfirmedError,
  resolveDeliverableDestination,
  saveSelectedDeliverable,
  type DeliverableFileDraft,
} from '../../ui/src/pages/tasks/run-deliverable-file';

const webId = 'https://pod.test/alice/profile/card#me';
const podIri = 'https://pod.test/alice/';
const scope = { webId, podIri, runId: 'task/work/2026/11/25/runs.ttl#run_one' };

function draft(destination: string, text = 'selected review\n', overrides: Partial<DeliverableFileDraft> = {}): DeliverableFileDraft {
  return {
    fileName: 'review.md',
    bytes: new TextEncoder().encode(text),
    destination,
    ...overrides,
  };
}

function podFetch(options: { existing?: Map<string, Uint8Array>; losePutReceipt?: boolean; mutateAfterPut?: boolean } = {}) {
  const resources = options.existing ?? new Map<string, Uint8Array>();
  let loseReceipt = options.losePutReceipt === true;
  const puts: Array<{ uri: string; init: RequestInit }> = [];
  const gets: string[] = [];
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const uri = String(input);
    if (init?.method === 'PUT') {
      puts.push({ uri, init });
      if (new Headers(init.headers).get('if-none-match') !== '*') return new Response(null, { status: 428 });
      if (resources.has(uri)) return new Response(null, { status: 412 });
      resources.set(uri, new Uint8Array(init.body as ArrayBuffer));
      if (loseReceipt) {
        loseReceipt = false;
        throw new TypeError('Network connection lost after the Pod committed the write');
      }
      return new Response(null, { status: 201 });
    }
    gets.push(uri);
    const bytes = options.mutateAfterPut ? new TextEncoder().encode('someone else wrote this') : resources.get(uri);
    return bytes ? new Response(bytes, { status: 200 }) : new Response(null, { status: 404 });
  }) as typeof globalThis.fetch;
  return {
    fetch,
    resources,
    puts,
    gets,
    setLoseReceipt(value: boolean) { loseReceipt = value; },
  };
}

describe('selected deliverable raw resource write', () => {
  it('resolves a user-selected destination below the active Pod and saves exactly one file', async () => {
    const pod = podFetch();
    const destination = resolveDeliverableDestination(podIri, 'reports/review.md', 'review.md');
    expect(destination).toBe('https://pod.test/alice/reports/review.md');

    const result = await saveSelectedDeliverable({ fetch: pod.fetch, scope, draft: draft(destination) });

    expect(result).toEqual({
      uri: destination, fileName: 'review.md', byteLength: 16,
      contentType: 'application/octet-stream', confirmedExisting: false,
    });
    expect(pod.puts).toHaveLength(1);
    expect(pod.puts[0]).toMatchObject({ uri: destination });
    expect(new Headers(pod.puts[0].init.headers).get('content-type')).toBe('application/octet-stream');
    expect(new Headers(pod.puts[0].init.headers).get('if-none-match')).toBe('*');
    expect(new TextDecoder().decode(pod.resources.get(destination))).toBe('selected review\n');
    expect(pod.gets).toEqual([destination]);
  });

  it('retries the exact URI and bytes after a lost receipt instead of creating a duplicate', async () => {
    const pod = podFetch({ losePutReceipt: true });
    const target = resolveDeliverableDestination(podIri, 'reports/review.md', 'review.md');
    const selected = draft(target);

    await expect(saveSelectedDeliverable({ fetch: pod.fetch, scope, draft: selected }))
      .rejects.toBeInstanceOf(DeliverableWriteUnconfirmedError);
    expect([...pod.resources.keys()]).toEqual([target]);

    const confirmed = await saveSelectedDeliverable({ fetch: pod.fetch, scope, draft: selected });
    expect(confirmed).toMatchObject({ uri: target, confirmedExisting: true });
    expect(pod.puts.map(write => write.uri)).toEqual([target, target]);
    expect(pod.resources.size).toBe(1);
    expect(await new Response(pod.resources.get(target)).text()).toBe('selected review\n');
  });

  it('never silently overwrites an existing file with different bytes', async () => {
    const target = 'https://pod.test/alice/reports/review.md';
    const pod = podFetch({ existing: new Map([[target, new TextEncoder().encode('existing owner content')]]) });
    const selected = draft(target);

    await expect(saveSelectedDeliverable({ fetch: pod.fetch, scope, draft: selected }))
      .rejects.toBeInstanceOf(DeliverableContentConflictError);
    expect(await new Response(pod.resources.get(target)).text()).toBe('existing owner content');
    expect(pod.puts).toHaveLength(1);
  });

  it('reports a content conflict when a successful PUT no longer holds the selected bytes', async () => {
    const pod = podFetch({ mutateAfterPut: true });
    const target = resolveDeliverableDestination(podIri, 'reports/', 'review.md');
    await expect(saveSelectedDeliverable({ fetch: pod.fetch, scope, draft: draft(target) }))
      .rejects.toBeInstanceOf(DeliverableContentConflictError);
    expect(pod.puts).toHaveLength(1);
  });

  it('rejects destinations outside the active Pod, foreign paths, credentials, queries, fragments and traversal', () => {
    for (const value of [
      'https://other.test/alice/review.md',
      '/../other/review.md',
      'https://pod.test/bob/review.md',
      'https://user:secret@pod.test/alice/review.md',
      'reports/review.md?download=1',
      'reports/review.md#fragment',
      'reports/%2e%2e/other.md',
      'reports/../other.md',
      'file:///tmp/review.md',
    ]) {
      expect(() => resolveDeliverableDestination(podIri, value, 'review.md'), value).toThrow(DeliverableDestinationError);
    }
    expect(resolveDeliverableDestination(podIri, 'reports/', 'review.md')).toBe('https://pod.test/alice/reports/review.md');
  });

  it('keeps file saves away from access-control and metadata resources', async () => {
    const pod = podFetch();
    for (const name of ['.acr', 'note.acl', 'note.%6deta']) {
      const destination = new URL(name, podIri).href;
      await expect(saveSelectedDeliverable({ fetch: pod.fetch, scope, draft: draft(destination) }))
        .rejects.toBeInstanceOf(DeliverableDestinationError);
    }
    expect(() => resolveDeliverableDestination(podIri, 'reports/', 'report.acl')).toThrow(DeliverableDestinationError);
    expect(pod.fetch).not.toHaveBeenCalled();
  });

  it('rejects an invalid source Run or account scope without making a request', async () => {
    const pod = podFetch();
    const target = resolveDeliverableDestination(podIri, 'reports/review.md', 'review.md');
    for (const invalid of [
      { ...scope, runId: '' },
      { ...scope, runId: 'run\nwith-control' },
      { webId: 'https://user:secret@pod.test/alice/profile/card#me', podIri, runId: scope.runId },
      { ...scope, podIri: 'https://user:secret@pod.test/alice/' },
    ]) {
      await expect(saveSelectedDeliverable({ fetch: pod.fetch, scope: invalid, draft: draft(target) }))
        .rejects.toBeInstanceOf(DeliverableDestinationError);
    }
    expect(pod.fetch).not.toHaveBeenCalled();
  });

  it('does not classify a definite 4xx rejection as a retryable lost receipt', async () => {
    const target = resolveDeliverableDestination(podIri, 'reports/review.md', 'review.md');
    const fetch = vi.fn(async () => new Response(null, { status: 403 })) as typeof globalThis.fetch;
    await expect(saveSelectedDeliverable({ fetch, scope, draft: draft(target) }))
      .rejects.toBeInstanceOf(DeliverableWriteRejectedError);
  });

  it('rejects a draft whose resolved destination differs from the pending exact URI', async () => {
    const pod = podFetch();
    await expect(saveSelectedDeliverable({
      fetch: pod.fetch, scope, draft: draft('https://pod.test/alice/reports/', 'changed bytes'),
    })).rejects.toBeInstanceOf(DeliverableDestinationError);
    expect(pod.fetch).not.toHaveBeenCalled();
  });
});
