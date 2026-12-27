import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { expect, it } from 'vitest';
import { PodChatKitStore } from '../../src/api/chatkit/pod-store';
import { generateRunResourceId, resolveDataResource, type RunRecordData } from '../../src/api/runs/store';
import { XpodTestStack } from '../helpers/XpodTestStack';
import { loginWithClientCredentials, setupAccount } from './helpers/solidAccount';

const test = process.env.XPOD_RUN_INTEGRATION_TESTS === 'true' ? it : it.skip;

test('keeps B’s committed Pod Run when expired owner A finishes late', async () => {
  const fixtures = path.resolve('.test-data/owned-run');
  await mkdir(fixtures, { recursive: true });
  const profile = await mkdtemp(path.join(fixtures, 'pod-'));
  const stack = new XpodTestStack();
  let session: Awaited<ReturnType<typeof loginWithClientCredentials>> | undefined;
  try {
    await stack.start('local', {
      transport: 'port', apiOpen: false, runtimeRoot: profile, logLevel: 'warn',
      env: { XPOD_INNGEST_ENABLED: 'false', XPOD_RESERVED_PORTS: '3000' },
    }, plan => {
      if ([plan.gatewayPort, plan.cssPort, plan.apiPort].includes(3000)) {
        throw new Error('The isolated test must not bind reserved port 3000');
      }
      return {};
    });
    const account = await setupAccount(stack.baseUrl, 'owned-run');
    if (!account) throw new Error('Unable to create an isolated test account');
    session = await loginWithClientCredentials(account);
    const a = new PodChatKitStore({});
    const b = new PodChatKitStore({});
    const [aContext, bContext] = await Promise.all([a, b].map(store => store.createTrustedContext({
      webId: account.webId, podUrl: account.podUrl, fetch: session!.fetch,
    })));
    const now = Math.floor(Date.now() / 1000);
    const thread = 'task/owned-run/index.ttl#thread_owned';
    await a.saveThread({
      id: thread, parent: 'task/index.ttl#owned-run', workspace: account.podUrl,
      status: { type: 'active' }, created_at: now - 120, updated_at: now - 120,
    }, aContext);
    const initial: RunRecordData = {
      id: generateRunResourceId({ parentKind: 'task', parentKey: 'owned-run', key: 'run_owned', createdAt: now - 120 }), task: 'index.ttl#owned-run',
      thread, workspace: account.podUrl, runner: 'pi:pi', status: 'running',
      leaseOwner: 'owner-a', leaseExpiresAt: now - 1, heartbeatAt: now - 60,
      createdAt: now - 120, startedAt: now - 60, updatedAt: now - 60,
      metadata: { control: 'original-a' },
    };
    await a.saveRun(initial, aContext);
    const stale = structuredClone(await a.loadCommittedRun(initial.id, aContext));
    expect(stale.leaseExpiresAt).toBeLessThan(now);

    // Explicitly install the replacement through the public persistence API.
    // This tests completion fencing, not automatic reclamation: claimRun does
    // not steal RUNNING Runs and stale recovery makes them terminal instead.
    const replacement = await b.loadCommittedRun(initial.id, bContext);
    Object.assign(replacement, {
      leaseOwner: 'owner-b', leaseExpiresAt: now + 120, heartbeatAt: now, updatedAt: now,
      metadata: { control: 'replacement-b' },
    });
    await b.saveRun(replacement, bContext);
    expect(await b.loadCommittedRun(initial.id, bContext)).toMatchObject({ status: 'running', leaseOwner: 'owner-b' });
    const early = { ...structuredClone(stale), status: 'completed' as const, completedAt: now, updatedAt: now };
    const earlyBefore = structuredClone(early);
    expect(await a.finishOwnedRun(early, 'owner-a', aContext)).toBe(false);
    expect(early).toEqual(earlyBefore);

    const winner = { ...replacement, status: 'completed' as const, completedAt: now + 1, updatedAt: now + 1 };
    expect(await b.finishOwnedRun(winner, 'owner-b', bContext)).toBe(true);
    const committed = await b.loadCommittedRun(initial.id, bContext);
    expect(committed).toMatchObject({ status: 'completed', completedAt: now + 1, metadata: { control: 'replacement-b' } });
    expect(committed.leaseOwner).toBeUndefined();
    expect(committed.leaseExpiresAt).toBeUndefined();
    const document = resolveDataResource(account.podUrl, initial.id).split('#')[0];
    const readDocument = async () => {
      const response = await session!.fetch(document, { headers: { accept: 'text/turtle' }, cache: 'no-store' });
      expect(response.status).toBe(200);
      const etag = response.headers.get('etag');
      expect(etag).toMatch(/^"[^"\r\n]+"$/);
      return { etag, body: await response.text() };
    };
    const before = await readDocument();
    for (const status of ['completed', 'failed'] as const) {
      const late: RunRecordData = { ...structuredClone(stale), status, completedAt: now + 10, updatedAt: now + 10,
        ...(status === 'failed' ? { error: 'late failure from A', metadata: { failureDiagnostic: 'stale-a' } } : {}) };
      const proposalBefore = structuredClone(late);
      expect(await a.finishOwnedRun(late, 'owner-a', aContext)).toBe(false);
      expect(late).toEqual(proposalBefore);
      expect(await b.loadCommittedRun(initial.id, bContext)).toEqual(committed);
      expect(await readDocument()).toEqual(before);
    }
  } finally {
    try { await session?.logout(); } finally {
      try { await stack.stop(); } finally { await rm(profile, { recursive: true, force: true }); }
    }
  }
}, 90_000);
