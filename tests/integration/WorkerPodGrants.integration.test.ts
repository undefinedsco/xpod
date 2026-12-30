import fs from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { drizzle } from '@undefineds.co/drizzle-solid';
import { grantResource, WorkerAction } from '@undefineds.co/models';
import { expect, it, vi } from 'vitest';
import { PodChatKitStore } from '../../src/api/chatkit/pod-store';
import type { AcpPermissionRequest } from '../../src/api/chatkit/runtime/AcpAgentRuntime';
import type { AgentProcessPolicy } from '../../src/api/runs/AgentProcessSupervisor';
import { createReviewedAcpInstallation } from '../../src/api/runs/createReviewedAcpInstallation';
import { parseRoutineWorkspaceScope } from '../../src/api/runs/RoutineWorkspaceApprovals';
import { XpodTestStack } from '../helpers/XpodTestStack';
import { launchFixture, reviewedClaudeFixture } from '../helpers/fixtureAcpLaunch';
import { loginWithClientCredentials, setupAccount } from './helpers/solidAccount';

/** A short cache so the test can step over it; the product's own bound is 60 seconds. */
const CACHE_MS = 1_500;

it('answers a routine request only while the owner has a live write grant in the Pod, and asks again after it is revoked', async () => {
  const parent = path.resolve('.test-data', 'worker-pod-grants');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(path.join(parent, 'pod-'));
  const stack = new XpodTestStack();
  try {
    await stack.start('local', {
      runtimeRoot: root, rdfIndexPath: path.join(root, 'index.sqlite'), transport: 'port', logLevel: 'warn',
    });
    const account = await setupAccount(stack.baseUrl, 'worker-pod-grants');
    if (!account) throw new Error('Could not create the grant fixture account');
    const session = await loginWithClientCredentials(account);
    const scope = { webId: account.webId, podIri: account.podUrl, deviceId: 'grant-fixture-device' };
    const workspace = new URL('work/', scope.podIri).href;
    const pod = new PodChatKitStore({});
    const context = await pod.createTrustedContext({ webId: scope.webId, podUrl: scope.podIri, fetch: session.fetch });
    const grants = () => drizzle({ info: { webId: scope.webId, isLoggedIn: true }, fetch: session.fetch },
      { podUrl: scope.podIri, schema: { grantResource } });
    const grantIri = (id: string) => `${scope.podIri}settings/autonomy/grants/${id}`;
    const writeGrant = (id: string, patch: Partial<typeof grantResource.$inferInsert> = {}) => grants().insert(grantResource).values({
      id, target: workspace, action: WorkerAction.READ, effect: 'allow', decisionBy: scope.webId, decisionRole: 'human',
      riskCeiling: 'low', ...patch,
    });

    // The real read: rows come back from the owner's Pod with the IRI of the grant resource.
    const signal = new AbortController().signal;
    expect(await pod.listAutonomyGrants(context, { signal })).toEqual([]);
    await writeGrant('worker-read');
    const rows = await pod.listAutonomyGrants(context, { signal });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      iri: `${scope.podIri}settings/autonomy/grants/worker-read`, target: workspace, action: WorkerAction.READ,
      effect: 'allow', decisionBy: scope.webId, decisionRole: 'human',
    });
    await grants().updateById(grantResource, 'worker-read', { revokedAt: new Date() });
    expect(await pod.listAutonomyGrants(context, { signal })).toEqual([ expect.objectContaining({ revokedAt: expect.anything() }) ]);
    await grants().deleteByIri(grantResource, grantIri('worker-read'));
    expect(await pod.listAutonomyGrants(context, { signal })).toEqual([]);

    // The same chain a Run takes: device ceiling, Pod grant, sandbox, then the real command.
    const workdir = path.join(root, 'approved-workspace');
    fs.mkdirSync(workdir, { recursive: true });
    const requestPermission = vi.fn(async (_request: AcpPermissionRequest) => ({ outcome: 'cancelled' as const }));
    const launch = vi.fn((policy: AgentProcessPolicy) => launchFixture({ ...policy, env: { ...policy.env, HOME: policy.sessionDir } }));
    const installed = await createReviewedAcpInstallation({
      storageRoot: path.join(root, 'private'), executors: [ reviewedClaudeFixture(root).reviewed ],
      resolveWorkspace: async () => ({ workdir, routine: parseRoutineWorkspaceScope({ readCommands: [ 'git' ] }) }),
      resolveContext: async () => context, supervisor: { launch }, podGrants: pod, podGrantCacheMs: CACHE_MS,
    });
    const effect = path.join(workdir, 'fixture-approval-effect');
    let turns = 0;
    const turn = async () => {
      turns += 1;
      fs.rmSync(effect, { force: true });
      const before = requestPermission.mock.calls.length;
      for await (const _event of installed.registry.start({
        runId: `run-${turns}`, threadId: `thread-${turns}`, prompt: 'fixture-request-command:git status --short', conversation: [], context,
        config: { workspace, runner: { type: 'claude', protocol: 'acp' } },
        localExecution: { scope, requestId: `request-${turns}`, attemptId: `attempt-${turns}`, permissionBridge: { requestPermission } },
      })) { /* drain */ }
      return { asked: requestPermission.mock.calls.length - before, ran: fs.existsSync(effect) };
    };
    try {
      expect(installed.registry.hasProbedRuntime('claude')).toBe(true);
      // The device ceiling alone allows nothing.
      expect(await turn()).toEqual({ asked: 1, ran: false });

      await writeGrant('worker-read');
      await delay(CACHE_MS + 200);
      expect(await turn()).toEqual({ asked: 0, ran: true });

      // A deny beside the allow refuses it; removing the deny brings the allow back.
      await writeGrant('worker-no-read', { effect: 'deny' });
      await delay(CACHE_MS + 200);
      expect(await turn()).toEqual({ asked: 1, ran: false });
      await grants().deleteByIri(grantResource, grantIri('worker-no-read'));
      await delay(CACHE_MS + 200);
      expect(await turn()).toEqual({ asked: 0, ran: true });

      // Revoked in the owner's Pod: the next operation after the cache expires is asked again.
      await grants().updateById(grantResource, 'worker-read', { revokedAt: new Date() });
      await delay(CACHE_MS + 200);
      expect(await turn()).toEqual({ asked: 1, ran: false });
    } finally {
      await installed.close?.();
    }
  } finally {
    try {
      await stack.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
}, 120_000);
