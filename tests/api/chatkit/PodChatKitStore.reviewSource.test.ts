import { describe, expect, it, vi } from 'vitest';
import { drizzle } from '@undefineds.co/drizzle-solid';
import { PodChatKitStore } from '../../../src/api/chatkit/pod-store';
import type { EvidenceRecordData, StoreContext } from '../../../src/api/chatkit/store';
import { Run } from '../../../src/api/runs/schema';
import type { RunRecordData } from '../../../src/api/runs/store';
import { MAX_WORKSPACE_REPRESENTATION_BYTES } from '../../../src/api/runs/WorkspaceRepresentation';

const pod = 'https://pod.example.test/owner/';
const owner = pod + 'profile/card#me';
const workspace = pod + 'workspace/';
const source = workspace + 'proof.txt';

function fixture() {
  const events: string[] = [];
  const run: RunRecordData = {
    id: 'task/work/2026/12/26/runs.ttl#run_one', task: 'index.ttl#work',
    thread: 'task/work/index.ttl#thread_one', workspace, runner: 'pi:pi', status: 'completed',
    executionDeviceId: 'device-one', executionAttemptId: 'attempt-one',
    createdAt: 1, updatedAt: 2, completedAt: 2,
  };
  const evidence: EvidenceRecordData = {
    id: 'evidence/2026/12/26.ttl#one', evidenceKind: 'test', about: run.task!, task: run.task,
    run: run.id, thread: run.thread, source, summary: 'Test output', createdAt: new Date(2000),
  };
  const podFetch = vi.fn(async () => {
    events.push('source');
    return new Response('complete proof', { headers: { 'content-type': 'text/plain', etag: '"v1"' } });
  });
  const db = drizzle({ fetch: podFetch as typeof fetch, info: { webId: owner, isLoggedIn: true } } as never,
    { podUrl: pod, schema: { run: Run } });
  const context: StoreContext = { userId: owner, auth: { type: 'solid', webId: owner },
    _cachedDb: db, _cachedFetch: podFetch, _cachedPodBaseUrl: pod };
  const store = new PodChatKitStore({});
  const readRun = vi.spyOn(store, 'loadCommittedRun').mockImplementation(async () => {
    events.push('run');
    return structuredClone(run);
  });
  return { store, context, run, evidence, podFetch, readRun, events };
}

describe('PodChatKitStore review source reads', () => {
  it('reads only after confirming the owner and committed Run identity', async () => {
    const f = fixture();
    expect(await f.store.readReviewSource(f.context, f.run, f.evidence)).toBe('complete proof');
    expect(f.events).toEqual(['run', 'source']);
    expect(f.podFetch).toHaveBeenCalledWith(source, expect.objectContaining({
      method: 'GET', redirect: 'error', cache: 'no-store',
    }));
  });

  it.each([
    'https://other.example.test/owner/workspace/proof.txt',
    pod + 'outside/proof.txt', pod + 'workspace-other/proof.txt', workspace,
    workspace + '.secret', workspace + 'settings/proof.txt', workspace + 'credentials/proof.txt',
    workspace + 'proof.acl', workspace + 'proof.acr', workspace + 'proof.meta',
    workspace + '%2e%2e/secret.txt', workspace + '%252e%252e/secret.txt',
    workspace + 'proof.txt?download=1', workspace + 'proof.txt#part', 'file:///tmp/proof.txt',
  ])('rejects unsafe source %s without fetching it', async candidate => {
    const f = fixture();
    await expect(f.store.readReviewSource(f.context, f.run, { ...f.evidence, source: candidate })).rejects.toThrow();
    expect(f.podFetch).not.toHaveBeenCalled();
  });

  it('refuses credentials or owner bindings that changed before source lookup', async () => {
    const f = fixture();
    f.context.auth = { type: 'solid', webId: 'https://other.example.test/profile#me' };
    await expect(f.store.readReviewSource(f.context, f.run, f.evidence)).rejects.toThrow(/binding|owner/i);
    expect(f.readRun).not.toHaveBeenCalled();
    expect(f.podFetch).not.toHaveBeenCalled();
  });

  it('refuses a changed cached Pod binding before source lookup', async () => {
    const f = fixture();
    f.context.podUrl = 'https://other.example.test/owner/';
    await expect(f.store.readReviewSource(f.context, f.run, f.evidence)).rejects.toThrow(/binding/i);
    expect(f.readRun).not.toHaveBeenCalled();
    expect(f.podFetch).not.toHaveBeenCalled();
  });

  it.each([
    { workspace: pod + 'elsewhere/' }, { status: 'running' }, { updatedAt: 3 },
    { executionAttemptId: 'different-attempt' }, { executionDeviceId: 'different-device' },
  ])('refuses a stale or different committed Run %j', async change => {
    const f = fixture();
    f.readRun.mockResolvedValueOnce({ ...f.run, ...change } as RunRecordData);
    await expect(f.store.readReviewSource(f.context, f.run, f.evidence)).rejects.toThrow(/Run|run/);
    expect(f.podFetch).not.toHaveBeenCalled();
  });

  it('rejects evidence for a different Run or Task without source access', async () => {
    const f = fixture();
    await expect(f.store.readReviewSource(f.context, f.run, { ...f.evidence, run: f.run.id.replace('run_one', 'run_two') })).rejects.toThrow();
    await expect(f.store.readReviewSource(f.context, f.run, { ...f.evidence, task: 'index.ttl#other' })).rejects.toThrow();
    expect(f.podFetch).not.toHaveBeenCalled();
  });

  it.each<ResponseInit>([
    { status: 302, headers: { location: 'https://other.example.test/proof', etag: '"v1"', 'content-type': 'text/plain' } },
    { status: 206, headers: { 'content-range': 'bytes 0-3/100', etag: '"v1"', 'content-type': 'text/plain' } },
    { status: 200, headers: { 'content-range': 'bytes 0-3/100', etag: '"v1"', 'content-type': 'text/plain' } },
    { status: 200, headers: { etag: 'W/"v1"', 'content-type': 'text/plain' } },
    { status: 200, headers: { 'content-type': 'text/plain' } },
    { status: 200, headers: { etag: '"v1"', 'content-type': 'application/octet-stream' } },
    { status: 200, headers: { etag: '"v1"', 'content-type': 'text/plain', 'content-length': '100' } },
    { status: 403, headers: {} }, { status: 404, headers: {} },
  ])('rejects incomplete, redirected or untrusted representations %j', async response => {
    const f = fixture();
    f.podFetch.mockResolvedValueOnce(new Response('proof', response));
    await expect(f.store.readReviewSource(f.context, f.run, f.evidence)).rejects.toThrow();
    expect(f.podFetch).toHaveBeenCalledTimes(1);
  });

  it('rejects an opaque redirect or mismatched final URL even if the response is 200', async () => {
    const f = fixture();
    const response = new Response('proof', { headers: { etag: '"v1"', 'content-type': 'text/plain' } });
    Object.defineProperty(response, 'url', { value: 'https://other.example.test/proof' });
    f.podFetch.mockResolvedValueOnce(response);
    await expect(f.store.readReviewSource(f.context, f.run, f.evidence)).rejects.toThrow();
  });

  it('bounds both declared and streamed content and rejects invalid text', async () => {
    for (const body of [
      new Response('proof', { headers: { etag: '"v1"', 'content-type': 'text/plain', 'content-length': String(MAX_WORKSPACE_REPRESENTATION_BYTES + 1) } }),
      new Response('x'.repeat(MAX_WORKSPACE_REPRESENTATION_BYTES + 1), { headers: { etag: '"v1"', 'content-type': 'text/plain' } }),
      new Response(new Uint8Array([255]), { headers: { etag: '"v1"', 'content-type': 'text/plain' } }),
      new Response('nul\0byte', { headers: { etag: '"v1"', 'content-type': 'text/plain' } }),
      new Response('', { headers: { etag: '"v1"', 'content-type': 'text/plain' } }),
    ]) {
      const f = fixture();
      f.podFetch.mockResolvedValueOnce(body);
      await expect(f.store.readReviewSource(f.context, f.run, f.evidence)).rejects.toThrow();
    }
  });
});
