import { describe, expect, it, vi } from 'vitest';
import { PodChatKitStore } from '../../../src/api/chatkit/pod-store';
import type { StoreContext } from '../../../src/api/chatkit/store';
import { TaskStatus, TaskTriggerKind } from '../../../src/api/tasks/schema';
import { RunStatus } from '../../../src/api/runs/schema';

const WEB_ID = 'https://pod.example/alice/profile/card#me';
const POD_URL = 'https://pod.example/alice/';

function createFakeTaskDb() {
  const tasks = new Map<string, Record<string, any>>();
  const runs = new Map<string, Record<string, any>>();
  let inlineCacheStale = false;
  let cachedMetadataSnapshot = new Map<string, Record<string, any>>();

  const invalidateHttpCache = vi.fn(async () => {
    inlineCacheStale = false;
  });

  const hydrateRow = (row: Record<string, any>) => {
    if (!inlineCacheStale) {
      return { ...row };
    }
    const staleMeta = cachedMetadataSnapshot.get(row.id);
    return {
      ...row,
      // Mimic drizzle-solid hydrateInlineColumns reading a stale Comunica HTTP cache:
      // newly written tasks have no child triples in the stale document, yielding empty metadata.
      metadata: staleMeta ? { ...staleMeta } : { '@id': `${POD_URL}.data/task/${row.id}/metadata-1` },
    };
  };

  const db = {
    getDialect: () => ({
      getSPARQLExecutor: () => ({ invalidateHttpCache }),
    }),
    findById: vi.fn(async (table: any, id: string) => {
      const name = table?.config?.name ?? table?.name ?? '';
      if (name === 'task') {
        const row = tasks.get(id);
        return row ? hydrateRow(row) : null;
      }
      if (name === 'run') {
        const row = runs.get(id);
        return row ? { ...row } : null;
      }
      return null;
    }),
    select: vi.fn(() => ({
      from: (table: any) => {
        const name = table?.config?.name ?? table?.name ?? '';
        const list = () => {
          if (name === 'task') {
            return Array.from(tasks.values()).map(hydrateRow);
          }
          if (name === 'run') {
            return Array.from(runs.values()).map((row) => ({ ...row }));
          }
          return [];
        };
        const result: any = Promise.resolve(list());
        result.where = vi.fn(async () => list());
        return result;
      },
    })),
    insert: vi.fn((table: any) => ({
      values: vi.fn(async (row: Record<string, any>) => {
        const name = table?.config?.name ?? table?.name ?? '';
        if (name === 'task') {
          tasks.set(row.id, { ...row });
        } else if (name === 'run') {
          runs.set(row.id, { ...row });
        }
      }),
    })),
    updateById: vi.fn(async (table: any, id: string, values: Record<string, any>) => {
      const name = table?.config?.name ?? table?.name ?? '';
      if (name === 'task') {
        const existing = tasks.get(id) ?? { id };
        tasks.set(id, { ...existing, ...values });
      } else if (name === 'run') {
        const existing = runs.get(id) ?? { id };
        runs.set(id, { ...existing, ...values });
      }
    }),
  };

  return {
    db,
    invalidateHttpCache,
    simulateExternalTaskWrite(row: Record<string, any>) {
      // Snapshot current metadata before the external write, then mark cache stale.
      cachedMetadataSnapshot = new Map(
        Array.from(tasks.entries()).map(([id, value]) => [id, value.metadata]),
      );
      tasks.set(row.id, { ...row });
      inlineCacheStale = true;
    },
    seedRun(row: Record<string, any>) {
      runs.set(row.id, { ...row });
    },
  };
}

function contextWithDb(db: unknown): StoreContext {
  return {
    userId: WEB_ID,
    webId: WEB_ID,
    podUrl: POD_URL,
    auth: { type: 'solid', webId: WEB_ID },
    _cachedDb: db,
    _cachedWebId: WEB_ID,
    _cachedPodBaseUrl: POD_URL,
  };
}

describe('PodChatKitStore Task/Run inline metadata cache invalidation (F-13)', () => {
  it('invalidates Comunica HTTP cache before reading Task metadata so cross-context ownedPaths/supersession writes are never lost', async () => {
    const store = new PodChatKitStore({});
    const harness = createFakeTaskDb();
    const ctx = contextWithDb(harness.db);

    await store.saveTask({
      id: 'index.ttl#task_root',
      title: 'T0 Root',
      prompt: 'Plan modules',
      thread: '',
      workspace: 'file:///tmp/ws',
      runner: 'pi:pi',
      status: TaskStatus.ACTIVE,
      triggerKind: TaskTriggerKind.EVENT,
      metadata: { agentId: 'superagent', agentRole: 'superagent' },
      createdAt: 1000,
      updatedAt: 1000,
    }, ctx);

    // Simulate a child execution context writing Worker A with ownedPaths + supersession links
    harness.simulateExternalTaskWrite({
      id: 'index.ttl#task_worker_a',
      title: 'Module A',
      instruction: 'Create modules/auth.json',
      prompt: 'Create modules/auth.json',
      workspace: 'file:///tmp/ws',
      status: TaskStatus.COMPLETED,
      metadata: {
        agentId: 'worker-auth',
        agentRole: 'worker',
        ownedPaths: ['modules/auth.json'],
        superseded: true,
        supersededByTaskId: 'index.ttl#task_worker_a_v2',
        xpod: { runner: 'pi:pi', triggerKind: 'once' },
      },
      createdAt: '2026-12-03T00:00:01.000Z',
      updatedAt: '2026-12-03T00:00:02.000Z',
    });

    const listed = await store.listTasks({}, ctx);
    const workerA = listed.find((t) => t.id === 'index.ttl#task_worker_a');
    expect(workerA).toBeDefined();
    expect(workerA?.metadata?.agentId).toBe('worker-auth');
    expect(workerA?.metadata?.agentRole).toBe('worker');
    expect(workerA?.metadata?.ownedPaths).toEqual(['modules/auth.json']);
    expect(workerA?.metadata?.superseded).toBe(true);
    expect(workerA?.metadata?.supersededByTaskId).toBe('index.ttl#task_worker_a_v2');

    // Simulate another external update before loadTask
    harness.simulateExternalTaskWrite({
      id: 'index.ttl#task_worker_a_v2',
      title: 'Module A-v2',
      instruction: 'Create modules/auth.md',
      prompt: 'Create modules/auth.md',
      workspace: 'file:///tmp/ws',
      status: TaskStatus.COMPLETED,
      metadata: {
        agentId: 'worker-auth-v2',
        agentRole: 'worker',
        ownedPaths: ['modules/auth.md'],
        supersedesTaskId: 'index.ttl#task_worker_a',
        xpod: { runner: 'pi:pi', triggerKind: 'once' },
      },
      createdAt: '2026-12-03T00:00:03.000Z',
      updatedAt: '2026-12-03T00:00:04.000Z',
    });

    const loaded = await store.loadTask('index.ttl#task_worker_a_v2', ctx);
    expect(loaded.metadata?.ownedPaths).toEqual(['modules/auth.md']);
    expect(loaded.metadata?.supersedesTaskId).toBe('index.ttl#task_worker_a');
    expect(harness.invalidateHttpCache).toHaveBeenCalled();
  });

  // loadRun is the proxy's authoritative actor-state read: a stale inline status would let a
  // cancelled or finished Run's token keep acting, so it pays the invalidation like listRuns.
  it('invalidates Comunica HTTP cache before loadRun and listRuns', async () => {
    const store = new PodChatKitStore({});
    const harness = createFakeTaskDb();
    const ctx = contextWithDb(harness.db);

    harness.seedRun({
      id: 'task/t1/2026/12/03/runs.ttl#run_1',
      thread: 'task/t1/index.ttl#thread_1',
      task: 'index.ttl#task_1',
      workspace: 'file:///tmp/ws',
      runner: 'pi:pi',
      status: RunStatus.COMPLETED,
      metadata: { agentRole: 'worker' },
      createdAt: '2026-12-03T00:00:01.000Z',
      updatedAt: '2026-12-03T00:00:02.000Z',
    });

    const loaded = await store.loadRun('task/t1/2026/12/03/runs.ttl#run_1', ctx);
    expect(loaded.status).toBe(RunStatus.COMPLETED);
    expect(harness.invalidateHttpCache).toHaveBeenCalledTimes(1);

    const listed = await store.listRuns({ task: 'index.ttl#task_1' }, ctx);
    expect(listed).toHaveLength(1);
    expect(harness.invalidateHttpCache).toHaveBeenCalledTimes(2);
  });

  it('skips per-task Thread SPARQL queries for terminal tasks in listTasks while keeping active tasks and loadTask hydrated', async () => {
    const store = new PodChatKitStore({});
    const tasks = new Map<string, Record<string, any>>();
    const threadsByParent = new Map<string, Array<Record<string, any>>>();
    const threadQueryParents: string[] = [];

    const authBinding = {
      id: 'cred_1',
      kind: 'client_credentials',
      webId: WEB_ID,
      clientId: 'client_1',
      status: 'active',
      createdAt: 1000,
    };

    const seedTask = (id: string, status: string) => {
      tasks.set(id, {
        id,
        title: id,
        instruction: 'test',
        prompt: 'test',
        workspace: 'file:///tmp/ws',
        status,
        metadata: {
          authBinding,
          xpod: { runner: 'acp:codex', triggerKind: 'once' },
        },
        createdAt: '2026-12-24T00:00:00.000Z',
        updatedAt: '2026-12-24T00:00:00.000Z',
      });
    };

    seedTask('index.ttl#task_failed', TaskStatus.FAILED);
    seedTask('index.ttl#task_cancelled', TaskStatus.CANCELLED);
    seedTask('index.ttl#task_completed', TaskStatus.COMPLETED);
    seedTask('index.ttl#task_active', TaskStatus.ACTIVE);
    seedTask('index.ttl#task_open', TaskStatus.OPEN);
    seedTask('index.ttl#task_blocked', TaskStatus.BLOCKED);

    threadsByParent.set(`${POD_URL}.data/task/index.ttl#task_active`, [
      { id: 'task/active/index.ttl#thread_old', updatedAt: '2026-12-25T00:00:00.000Z' },
      { id: 'task/active/index.ttl#thread_new', updatedAt: '2026-12-26T00:00:00.000Z' },
    ]);
    threadsByParent.set(`${POD_URL}.data/task/index.ttl#task_completed`, [
      { id: 'task/completed/index.ttl#thread_done', updatedAt: '2026-12-25T00:00:00.000Z' },
    ]);

    const db = {
      getDialect: () => ({
        getSPARQLExecutor: () => ({ invalidateHttpCache: vi.fn(async () => {}) }),
      }),
      findById: vi.fn(async (table: any, id: string) => {
        const name = table?.config?.name ?? table?.name ?? '';
        return name === 'task' ? (tasks.get(id) ?? null) : null;
      }),
      select: vi.fn(() => ({
        from: (table: any) => {
          const name = table?.config?.name ?? table?.name ?? '';
          const result: any = Promise.resolve(name === 'task' ? Array.from(tasks.values()) : []);
          result.where = vi.fn(async (cond: any) => {
            if (name === 'thread') {
              const parent = String(cond?.value ?? cond?.right ?? '');
              threadQueryParents.push(parent);
              return threadsByParent.get(parent) ?? [];
            }
            return name === 'task' ? Array.from(tasks.values()) : [];
          });
          return result;
        },
      })),
    };

    const ctx = contextWithDb(db);
    const listed = await store.listTasks({}, ctx);

    expect(listed).toHaveLength(6);
    expect(threadQueryParents).toHaveLength(3);
    expect(threadQueryParents.sort()).toEqual([
      `${POD_URL}.data/task/index.ttl#task_active`,
      `${POD_URL}.data/task/index.ttl#task_blocked`,
      `${POD_URL}.data/task/index.ttl#task_open`,
    ]);
    expect(listed.find((t) => t.id === 'index.ttl#task_active')?.thread).toBe('task/active/index.ttl#thread_new');
    expect(listed.find((t) => t.id === 'index.ttl#task_failed')?.thread).toBe('');
    expect(listed.find((t) => t.id === 'index.ttl#task_cancelled')?.thread).toBe('');
    expect(listed.find((t) => t.id === 'index.ttl#task_completed')?.thread).toBe('');

    // Single-task lookup must still hydrate terminal tasks.
    const completed = await store.loadTask('index.ttl#task_completed', ctx);
    expect(completed.thread).toBe('task/completed/index.ttl#thread_done');
  });
});
