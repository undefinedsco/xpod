import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { PodChatKitStore } from '../../src/api/chatkit/pod-store';
import { supervisorInstance } from '../../src/api/runs/SuperAgentControl';
import { SuperAgentHost } from '../../src/api/runs/SuperAgentHost';
import { generateRunResourceId, extractResourceLocalId } from '../../src/api/runs/store';
import { TaskService } from '../../src/api/tasks/TaskService';
import { XpodTestStack } from '../helpers/XpodTestStack';
import { loginWithClientCredentials, setupAccount } from './helpers/solidAccount';

// The Pod outlives this child. Terminate the dispatching process only after
// the service has admitted its intent and before the Task can be created.
const interrupted = String.raw`
import './src/runtime/configure-drizzle-solid';
import { PodChatKitStore } from './src/api/chatkit/pod-store';
import { SuperAgentHost } from './src/api/runs/SuperAgentHost';
import { TaskService } from './src/api/tasks/TaskService';
import { loginWithClientCredentials } from './tests/integration/helpers/solidAccount';
const { account, work } = JSON.parse(await Bun.stdin.text());
const session = await loginWithClientCredentials(account);
const store = new PodChatKitStore({});
const context = await store.createTrustedContext({ webId: account.webId, podUrl: account.podUrl, fetch: session.fetch });
const service = new TaskService({ store, executeRuns: false });
store.admitWorkerTask = async task => {
  if (task.workKey !== work.workKey) throw new Error('Unexpected Task');
  process.kill(process.pid, 'SIGKILL');
};
await new SuperAgentHost({ store, taskService: service }).dispatchWorkerTask({ ...work, storeContext: context });
throw new Error('Did not interrupt before create');
`;

it.skipIf(process.env.XPOD_TEST_DISPATCH_CRASH !== '1')(
  'recovers an admitted dispatch once after its process dies before Task creation', async () => {
    const root = path.resolve('.test-data/dispatch-interruption');
    await mkdir(root, { recursive: true });
    const runtimeRoot = await mkdtemp(path.join(root, 'fixture-'));
    const stack = new XpodTestStack();
    let session: Awaited<ReturnType<typeof loginWithClientCredentials>> | undefined;
    try {
      await stack.start('local', { runtimeRoot, transport: 'port', apiOpen: false, logLevel: 'warn' });
      const owner = await setupAccount(stack.baseUrl, 'admission');
      if (!owner) throw new Error('Missing temporary Pod account');
      const { webId, podUrl, issuer, clientId, clientSecret } = owner;
      session = await loginWithClientCredentials(owner);
      const store = new PodChatKitStore({});
      const context = await store.createTrustedContext({ webId, podUrl, fetch: session.fetch });
      const service = new TaskService({ store, executeRuns: false });
      const host = new SuperAgentHost({ store, taskService: service });
      const { task } = await service.createTask({
        title: 'Interrupted work', prompt: 'Own the dispatch', workspace: podUrl, runner: 'pi:pi',
        triggerKind: 'interval', intervalSeconds: 600, agentRole: 'superagent', agentId: 'superagent',
        authBinding: { id: 'fixture-grant', clientId, webId, kind: 'solid-client-credentials',
          status: 'active', createdAt: Math.floor(Date.now() / 1000) },
      }, context);
      if (!task.thread) throw new Error('Missing parent thread');
      const scope = { taskId: task.id, threadId: task.thread };
      const actor = async (key: string) => {
        const id = generateRunResourceId({
          parentKind: 'task', parentKey: extractResourceLocalId(task.id), key, createdAt: task.createdAt,
        });
        await store.saveRun({
          id, task: task.id, thread: task.thread!, workspace: task.workspace, runner: 'pi:pi', status: 'running',
          createdAt: task.createdAt, updatedAt: task.updatedAt,
          metadata: { agentId: 'superagent', agentRole: 'superagent' },
        }, context);
        return id;
      };
      const a = await actor('run_first');
      const b = await actor('run_second');
      const claim = (id: string) => store.applySuperAgentControl({
        ...scope, operation: { type: 'claim', instanceId: supervisorInstance(id) },
      }, context);
      expect(await claim(a)).toMatchObject({ status: 'current', current: { generation: 1 } });
      const work = (parentRunId: string) => ({
        workKey: 'write-index', instruction: 'Verify the assigned index', targetAgentId: 'index-worker',
        workspace: podUrl, ownedPaths: ['guide.md'], agentRole: 'worker' as const, runner: 'pi:pi',
        parentTaskId: task.id, parentThreadId: scope.threadId, parentRunId,
        causalChain: { rootTriggerId: parentRunId, hopCount: 1, maxHops: 4,
          visitedAgents: ['superagent', 'index-worker'] },
      });
      const child = spawn('bun', ['-e', interrupted], {
        stdio: ['pipe', 'ignore', 'ignore'], timeout: 30_000,
        env: { PATH: process.env.PATH, HOME: process.env.HOME, CI: '1', NO_PROXY: 'localhost,127.0.0.1' },
      });
      const exit = once(child, 'close');
      child.stdin.end(JSON.stringify({ account: { webId, podUrl, issuer, clientId, clientSecret }, work: work(a) }));
      expect(await exit).toEqual([null, 'SIGKILL']);
      const tasks = async () => (await store.listTasks({}, context)).filter(item => item.workKey === 'write-index');
      expect(await tasks()).toHaveLength(0);
      expect(await claim(b)).toMatchObject({ status: 'refused' });
      await vi.waitFor(async () => {
        expect(await store.applySuperAgentControl({ ...scope, operation: { type: 'read' } }, context))
          .toMatchObject({ expired: true });
      }, { timeout: 145_000, interval: 3_000 });
      const from = { instanceId: supervisorInstance(b), generation: 2 };
      expect(await claim(b)).toMatchObject({ status: 'current', current: from, recoveryPending: true });
      const snapshot = await store.applySuperAgentControl({ ...scope, operation: { type: 'read-recovery', from } }, context);
      if (snapshot.status !== 'current' || !snapshot.journalDigest) throw new Error('Missing recovery journal');
      expect(snapshot.pendingActions).toEqual([
        expect.objectContaining({ action: 'dispatch', from: { instanceId: supervisorInstance(a), generation: 1 } }),
      ]);
      expect(await store.applySuperAgentControl({
        ...scope, operation: { type: 'reconcile', from, journalDigest: snapshot.journalDigest },
      }, context)).toMatchObject({ status: 'current', recoveryPending: false });
      const dispatch = (run: string) => host.dispatchWorkerTask({ ...work(run), storeContext: context });
      await expect(dispatch(a)).rejects.toMatchObject({ code: 'DISPATCH_CONFLICT' });
      const first = await dispatch(b);
      expect(first.taskId).toBeTruthy();
      expect(first.runId).toBeTruthy();
      await expect(dispatch(b)).resolves.toMatchObject({ taskId: first.taskId, runId: first.runId, replayed: true });
      expect((await tasks()).map(item => item.id)).toEqual([first.taskId]);
      expect((await store.listRuns({ task: first.taskId }, context)).map(item => item.id)).toEqual([first.runId]);
    } finally {
      try { await session?.logout(); } finally {
        try { await stack.stop(); } finally { await rm(runtimeRoot, { recursive: true, force: true }); }
      }
    }
  }, 220_000);
