import { describe, expect, it, vi } from 'vitest';
import { WorkerAction } from '@undefineds.co/models';
import {
  grantTargets, matchPodGrants, parsePodGrantRows, PodGrantAuthority, POD_GRANT_CACHE_MS,
  type PodGrantRecord,
} from '../../../src/api/runs/WorkerPodGrants';

const owner = 'https://pod.example/alice/profile/card#me';
const workspace = 'https://pod.example/alice/work/';
const scope = { webId: owner, podIri: 'https://pod.example/alice/', deviceId: 'device-1' };

const row = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({
  iri: 'https://pod.example/alice/settings/autonomy/grants/g1.ttl', target: workspace, action: WorkerAction.EDIT,
  effect: 'allow', decisionBy: owner, decisionRole: 'human', riskCeiling: 'medium', revokedAt: null, ...patch,
});
const records = (...rows: Record<string, unknown>[]): PodGrantRecord[] => parsePodGrantRows(rows);
const query = (actions: ('read' | 'edit' | 'test')[] = ['edit'], targets = [workspace]) => ({ owner, targets, actions });

describe('matching Pod grants', () => {
  it('matches an unrevoked human allow of the owner on the exact target and action', () => {
    expect(matchPodGrants(records(row()), query())).toEqual([{ grant: row().iri, action: 'edit' }]);
  });

  it.each([
    ['another target', { target: 'https://pod.example/alice/other/' }],
    ['a container of the target', { target: 'https://pod.example/alice/' }],
    ['a longer target', { target: 'https://pod.example/alice/work/sub/' }],
    ['a target without the trailing slash', { target: 'https://pod.example/alice/work' }],
    ['another action', { action: WorkerAction.READ }],
    ['an ask effect', { effect: 'ask' }],
    ['a deny effect', { effect: 'deny' }],
    ['a revoked grant', { revokedAt: new Date('2026-01-01T00:00:00Z') }],
    ['a grant decided by someone else', { decisionBy: 'https://pod.example/mallory/profile/card#me' }],
    ['a secretary decision', { decisionRole: 'secretary' }],
    ['a system decision', { decisionRole: 'system' }],
    ['a risk ceiling below the operation', { riskCeiling: 'low' }],
    ['an unknown risk ceiling', { riskCeiling: 'extreme' }],
    ['a grant given to one named assistant', { context: '{"agent":"https://pod.example/agents/a"}' }],
  ])('does not match %s', (_label, patch) => {
    expect(matchPodGrants(records(row(patch)), query())).toBeUndefined();
  });

  it('treats an absent risk ceiling as no ceiling and accepts a ceiling at or above the risk', () => {
    expect(matchPodGrants(records(row({ riskCeiling: undefined })), query())).toBeDefined();
    for (const context of [ null, '', 'free text', '{"linx":1}', '{"agent":" "}' ]) {
      expect(matchPodGrants(records(row({ context })), query()), String(context)).toBeDefined();
    }
    expect(matchPodGrants(records(row({ riskCeiling: 'high' })), query())).toBeDefined();
    expect(matchPodGrants(records(row({ riskCeiling: 'low', action: WorkerAction.READ })), query(['read']))).toBeDefined();
    expect(matchPodGrants(records(row({ riskCeiling: 'low', action: WorkerAction.TEST })), query(['test']))).toBeUndefined();
  });

  it('lets a matching deny win over any allow, whoever decided it and whatever its ceiling', () => {
    const allow = row();
    for (const deny of [ row({ effect: 'deny', iri: 'g2' }), row({ effect: 'deny', iri: 'g2', decisionBy: 'https://x.example/#me', riskCeiling: 'low' }) ]) {
      expect(matchPodGrants(records(allow, deny), query())).toBeUndefined();
      expect(matchPodGrants(records(deny, allow), query())).toBeUndefined();
    }
    // A revoked deny no longer denies; a deny for another action or target does not affect this one.
    expect(matchPodGrants(records(allow, row({ effect: 'deny', iri: 'g2', revokedAt: new Date(1) })), query())).toBeDefined();
    expect(matchPodGrants(records(allow, row({ effect: 'deny', iri: 'g2', action: WorkerAction.READ })), query())).toBeDefined();
    expect(matchPodGrants(records(allow, row({ effect: 'deny', iri: 'g2', target: 'https://pod.example/alice/other/' })), query())).toBeDefined();
  });

  it('needs every requested action to be covered and reports each grant', () => {
    const read = row({ iri: 'g-read', action: WorkerAction.READ, riskCeiling: 'low' });
    const edit = row({ iri: 'g-edit' });
    expect(matchPodGrants(records(read, edit), query(['read', 'edit']))).toEqual([
      { grant: 'g-read', action: 'read' }, { grant: 'g-edit', action: 'edit' },
    ]);
    expect(matchPodGrants(records(read), query(['read', 'edit']))).toBeUndefined();
    // A deny of one action refuses the whole operation.
    expect(matchPodGrants(records(read, edit, row({ iri: 'g-no', action: WorkerAction.EDIT, effect: 'deny' })), query(['read', 'edit']))).toBeUndefined();
  });

  it('matches the repository IRI when a task has one and the workspace IRI otherwise, never both', () => {
    expect(grantTargets({ workspace })).toEqual([ workspace ]);
    const repository = 'https://pod.example/alice/repos/xpod.ttl#it';
    expect(grantTargets({ workspace, repository })).toEqual([ repository ]);
    expect(matchPodGrants(records(row({ target: repository })), query(['edit'], grantTargets({ workspace, repository })))).toBeDefined();
    expect(matchPodGrants(records(row()), query(['edit'], grantTargets({ workspace, repository })))).toBeUndefined();
  });

  it('refuses a document it cannot parse instead of ignoring the row', () => {
    for (const broken of [
      row({ target: undefined }), row({ action: 3 }), row({ effect: undefined }), row({ decisionBy: undefined }),
      row({ decisionRole: null }), row({ iri: '' }), row({ riskCeiling: 7 }), row({ revokedAt: 'yesterday-ish' }),
    ]) expect(() => parsePodGrantRows([ broken ]), JSON.stringify(broken)).toThrow();
    expect(() => parsePodGrantRows('nope' as unknown as unknown[])).toThrow();
  });
});

describe('Pod grant authority', () => {
  const evidence = [ { grant: row().iri, action: 'edit' } ];
  const harness = (read: (...args: never[]) => Promise<readonly unknown[] | undefined>, over: Record<string, unknown> = {}) => {
    let now = 1_000_000;
    const authority = new PodGrantAuthority({ read: read as never, now: () => now, ...over });
    return { authority, advance: (ms: number) => { now += ms; } };
  };
  const signal = () => new AbortController().signal;
  const ask = (a: PodGrantAuthority, over: Partial<typeof scope> = {}, actions: ('read' | 'edit' | 'test')[] = ['edit']) =>
    a.authorize({ ...scope, ...over }, { targets: [ workspace ], actions }, signal());

  it('reads once and serves the same answer for up to 60 seconds', async () => {
    const read = vi.fn(async () => [ row() ]);
    const { authority, advance } = harness(read);
    expect(POD_GRANT_CACHE_MS).toBe(60_000);
    await expect(ask(authority)).resolves.toEqual(evidence);
    advance(59_999);
    await expect(ask(authority)).resolves.toEqual(evidence);
    expect(read).toHaveBeenCalledTimes(1);
    advance(1);
    await ask(authority);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('asks again within 60 seconds of a revocation', async () => {
    let revoked = false;
    const read = vi.fn(async () => [ row(revoked ? { revokedAt: new Date() } : {}) ]);
    const { authority, advance } = harness(read);
    await expect(ask(authority)).resolves.toEqual(evidence);
    revoked = true;
    advance(60_000);
    await expect(ask(authority)).resolves.toBeUndefined();
  });

  it('never reuses an expired answer when the read fails, times out or cannot be parsed', async () => {
    for (const failure of [
      () => Promise.reject(new Error('Pod unreachable')),
      () => new Promise<never>(() => undefined),
      async () => [ row({ target: 42 }) ],
      async () => 'not a list' as never,
    ]) {
      let broken = false;
      const read = vi.fn(async (..._args: unknown[]) => broken ? failure() : [ row() ]);
      const { authority, advance } = harness(read as never, { timeoutMs: 20 });
      await expect(ask(authority)).resolves.toEqual(evidence);
      advance(60_000);
      broken = true;
      await expect(ask(authority)).resolves.toBeUndefined();
      // The failure is not cached as an answer: the next ask reads again and recovers.
      broken = false;
      await expect(ask(authority)).resolves.toEqual(evidence);
      expect(read).toHaveBeenCalledTimes(3);
    }
  });

  it('treats a missing Pod context as no grant and bounds the read with a deadline', async () => {
    const { authority } = harness(async () => undefined);
    await expect(ask(authority)).resolves.toBeUndefined();
    const hung = harness(() => new Promise<never>(() => undefined), { timeoutMs: 30 });
    const started = Date.now();
    await expect(ask(hung.authority)).resolves.toBeUndefined();
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('passes the read an abort signal that fires at the deadline and stops waiting when the caller aborts', async () => {
    let readSignal: AbortSignal | undefined;
    const { authority } = harness(async (_scope: never, abort: AbortSignal) => {
      readSignal = abort;
      return new Promise<never>(() => undefined);
    }, { timeoutMs: 30 });
    await expect(ask(authority)).resolves.toBeUndefined();
    expect(readSignal?.aborted).toBe(true);

    const caller = new AbortController();
    const waiting = harness(() => new Promise<never>(() => undefined), { timeoutMs: 60_000 });
    const pending = waiting.authority.authorize(scope, { targets: [ workspace ], actions: [ 'edit' ] }, caller.signal);
    caller.abort();
    await expect(pending).resolves.toBeUndefined();
    await expect(waiting.authority.authorize(scope, { targets: [ workspace ], actions: [ 'edit' ] }, caller.signal)).resolves.toBeUndefined();
  });

  it('shares one read between concurrent requests', async () => {
    let release!: (rows: unknown[]) => void;
    const read = vi.fn(() => new Promise<unknown[]>(resolve => { release = resolve; }));
    const { authority } = harness(read as never);
    const all = Promise.all([ ask(authority), ask(authority, {}, ['read']), ask(authority) ]);
    await new Promise(resolve => setTimeout(resolve, 5));
    release([ row(), row({ iri: 'g-read', action: WorkerAction.READ, riskCeiling: 'low' }) ]);
    await expect(all).resolves.toEqual([ evidence, [ { grant: 'g-read', action: 'read' } ], evidence ]);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('keeps one cache per owner, Pod and device', async () => {
    const read = vi.fn(async (who: typeof scope) => who.webId === owner ? [ row() ] : []);
    const { authority } = harness(read as never);
    await expect(ask(authority)).resolves.toEqual(evidence);
    const other = { webId: 'https://pod.example/bob/profile/card#me', podIri: 'https://pod.example/bob/' };
    await expect(ask(authority, other)).resolves.toBeUndefined();
    await expect(ask(authority, { podIri: 'https://pod.example/elsewhere/' })).resolves.toEqual(evidence);
    await expect(ask(authority, { deviceId: 'device-2' })).resolves.toEqual(evidence);
    expect(read).toHaveBeenCalledTimes(4);
    await ask(authority);
    await ask(authority, other);
    expect(read).toHaveBeenCalledTimes(4);
  });

  it('only accepts grants decided by the owner of the scope it was asked for', async () => {
    const read = vi.fn(async () => [ row({ decisionBy: owner }) ]);
    const { authority } = harness(read as never);
    const bob = { webId: 'https://pod.example/bob/profile/card#me', podIri: 'https://pod.example/bob/' };
    await expect(ask(authority, bob)).resolves.toBeUndefined();
  });
});
