export type {
  DeviceTaskExecutors as TaskExecutors, TaskExecutorReasonCode,
} from '@undefineds.co/extension-sdk/web';
import type { DeviceTaskExecutors as TaskExecutors } from '@undefineds.co/extension-sdk/web';

/** HTTP projections of shared Pod resources. Timestamps are Unix seconds. */
export interface TaskSummary {
  id: string; iri?: string; title?: string; instruction: string; assignedTo?: string; source?: string;
  runner?: string; deviceId?: string; status: string; waiting?: boolean; dueAt?: number; completedAt?: number; notes?: string; priority?: string;
  createdAt: number; updatedAt: number;
  schedule?: { kind: 'once' | 'cron' | 'interval' | 'event'; cron?: string; intervalSeconds?: number;
    eventName?: string; nextRunAt?: number; paused: boolean };
}
export interface TaskRun { id: string; runner?: string; thread?: string; waitingToolCallId?: string; status: string; deliveryState?: 'pending' | 'accepted'; error?: string; createdAt: number; completedAt?: number; cancelRequestedAt?: number }
export interface TaskStep { id: string; type: string; message?: string; createdAt: number }
export interface TaskCapabilities { createAi: boolean; resumeStep: boolean; handoff: boolean; approve: boolean }
export type CreateTask = {
  prompt: string; workspace: string; source?: string;
} & (
  { kind: 'todo'; dueAt?: number; runner?: never; deviceId?: never }
  | {
    kind: 'cron' | 'interval' | 'event'; runner: string; deviceId: string;
    cron?: string; intervalSeconds?: number; eventName?: string;
  }
);
export interface TaskRunInvocation {
  requestId: string;
  requestedAt: number;
}

export function createTaskRunInvocation(): TaskRunInvocation {
  return { requestId: crypto.randomUUID(), requestedAt: Math.floor(Date.now() / 1000) };
}

/** True only for a successful receipt of this exact Task and device with a nonempty Run id. */
export function isMatchingTaskRunReceipt(
  taskId: string,
  deviceId: string,
  receipt: { task?: { id?: string; deviceId?: string }; run?: { id?: string } } | null | undefined,
): boolean {
  return receipt?.task?.id === taskId && receipt.task.deviceId === deviceId &&
    typeof receipt.run?.id === 'string' && receipt.run.id.length > 0;
}

export interface PendingTaskRunInvocation {
  taskId: string;
  deviceId: string;
  invocation: TaskRunInvocation;
}

/** Pending identity for one exact [WebID, Pod IRI, task, device] scope. */
export interface TaskRunInvocationStore {
  getOrCreate(taskId: string, deviceId: string): TaskRunInvocation;
  acknowledge(taskId: string, deviceId: string, invocation: TaskRunInvocation): void;
  /** Enumerate this exact scope when the host storage supports key enumeration. */
  listPending?(): PendingTaskRunInvocation[];
}

/** The created store always enumerates; hosts may still accept any TaskRunInvocationStore. */
export type TaskRunInvocationStoreWithPending = TaskRunInvocationStore & {
  listPending(): PendingTaskRunInvocation[];
};

export interface TaskRunInvocationStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  /** Host enumeration is optional; without it the store has no pending listing. */
  keys?(): Iterable<string>;
}

export interface TaskRunInvocationStoreOptions {
  webId: string;
  podIri: string;
  storage: TaskRunInvocationStorage;
}

const taskRunInvocationKeyPrefix = 'xpod.tasks.run-invocation:';

function invalidTaskRunInvocation() {
  return new Error('无法读取或保存本次运行的请求标识，请稍后重试。');
}

function isTaskRunInvocation(value: unknown): value is TaskRunInvocation {
  if (!value || typeof value !== 'object') return false;
  const { requestId, requestedAt } = value as Record<string, unknown>;
  return typeof requestId === 'string' && requestId.length > 0 &&
    typeof requestedAt === 'number' && Number.isSafeInteger(requestedAt) && requestedAt >= 0;
}

/**
 * Keeps a pending Run identity in caller-provided Storage until the matching
 * successful response acknowledges it. Unreadable or malformed entries throw
 * instead of silently sending a fresh identity. Listing is best-effort: it only
 * returns valid entries for this exact WebID/Pod and skips anything else
 * without removing it or creating a new identity. No prompt, credential or
 * token is stored, and there is intentionally no expiry for an unacknowledged Run.
 */
export function createTaskRunInvocationStore({ webId, podIri, storage }: TaskRunInvocationStoreOptions): TaskRunInvocationStoreWithPending {
  const keyFor = (taskId: string, deviceId: string) =>
    `${taskRunInvocationKeyPrefix}${JSON.stringify([webId, podIri, taskId, deviceId])}`;
  const read = (key: string): TaskRunInvocation | undefined => {
    let raw: string | null;
    try { raw = storage.getItem(key); } catch { throw invalidTaskRunInvocation(); }
    if (raw === null) return undefined;
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { throw invalidTaskRunInvocation(); }
    if (!isTaskRunInvocation(parsed)) throw invalidTaskRunInvocation();
    return { requestId: parsed.requestId, requestedAt: parsed.requestedAt };
  };
  const listPending = (): PendingTaskRunInvocation[] => {
    let keys: Iterable<string>;
    try {
      if (!storage.keys) return [];
      keys = storage.keys();
    } catch { return []; }
    const pending: PendingTaskRunInvocation[] = [];
    const seen = new Set<string>();
    try {
      for (const key of keys) {
        if (seen.has(key)) continue;
        seen.add(key);
        if (!key.startsWith(taskRunInvocationKeyPrefix)) continue;
        let tuple: unknown;
        try { tuple = JSON.parse(key.slice(taskRunInvocationKeyPrefix.length)); } catch { continue; }
        if (!Array.isArray(tuple) || tuple.length !== 4 || !tuple.every(part => typeof part === 'string')) continue;
        const [keyWebId, keyPodIri, taskId, deviceId] = tuple as string[];
        if (keyWebId !== webId || keyPodIri !== podIri || !taskId || !deviceId) continue;
        if (keyFor(taskId, deviceId) !== key) continue;
        let invocation: TaskRunInvocation | undefined;
        try { invocation = read(key); } catch { continue; }
        if (invocation) pending.push({ taskId, deviceId, invocation });
      }
    } catch { return []; }
    return pending;
  };
  return {
    getOrCreate(taskId, deviceId) {
      const key = keyFor(taskId, deviceId);
      const existing = read(key);
      if (existing) return existing;
      const invocation = createTaskRunInvocation();
      try { storage.setItem(key, JSON.stringify(invocation)); } catch { throw invalidTaskRunInvocation(); }
      return invocation;
    },
    acknowledge(taskId, deviceId, invocation) {
      const key = keyFor(taskId, deviceId);
      let existing: TaskRunInvocation | undefined;
      try { existing = read(key); } catch { return; }
      if (!existing || existing.requestId !== invocation.requestId || existing.requestedAt !== invocation.requestedAt) return;
      try { storage.removeItem(key); } catch { /* Retain this exact identity; a retry still deduplicates. */ }
    },
    listPending,
  };
}

export interface TodoChanges { completed?: boolean; dueAt?: number | null; notes?: string; priority?: string }
export interface TasksClient {
  resumeRun(id: string, approval: string): Promise<{ run: TaskRun; resumed: boolean; duplicate?: boolean }>;
  selection(id: string): Promise<{ taskId: string; run: TaskRun }>;
  list(): Promise<{ tasks: TaskSummary[]; capabilities: TaskCapabilities; execution?: TaskExecutors }>;
  create(input: CreateTask): Promise<{ task: TaskSummary }>;
  update(id: string, input: TodoChanges): Promise<{ task: TaskSummary }>;
  pause(id: string, paused: boolean): Promise<{ task: TaskSummary }>;
  run(id: string, invocation?: TaskRunInvocation): Promise<{ task: TaskSummary; run: TaskRun }>;
  runs(id: string): Promise<{ runs: TaskRun[] }>;
  steps(id: string): Promise<{ steps: TaskStep[] }>;
  stop(id: string): Promise<{ run: TaskRun }>;
}
export function createTasksClient(options: { fetch: typeof fetch; baseUrl?: string }): TasksClient {
  const request = async <T>(path: string, method = 'GET', input?: unknown, id?: string): Promise<T> => {
    const response = await options.fetch(`${(options.baseUrl ?? '').replace(/\/$/, '')}/api/tasks${path}${id ? `?id=${encodeURIComponent(id)}` : ''}`, {
      method, headers: input === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: input === undefined ? undefined : JSON.stringify(input),
    });
    if (!response.ok) {
      const error = await response.json().catch(() => undefined) as { error?: string } | undefined;
      throw new Error(response.status === 401 ? '登录已失效，请重新登录' : response.status === 403 ? '暂时无法访问任务，请检查连接与授权' : response.status >= 500 ? '任务服务暂时不可用，请稍后重试' : error?.error && /[\u4e00-\u9fff]/.test(error.error) ? error.error : '任务操作未完成，请检查输入后重试');
    }
    return response.json() as Promise<T>;
  };
  return {
    resumeRun: (id, approval) => request('/resume', 'POST', { approval }, id),
    selection: id => request('/selection', 'GET', undefined, id),
    list: () => request(''), create: input => request('', 'POST', input),
    update: (id, input) => request('', 'PATCH', input, id), pause: (id, paused) => request('/pause', 'POST', { paused }, id),
    run: (id, invocation = createTaskRunInvocation()) => request('/run', 'POST', invocation, id),
    runs: id => request('/runs', 'GET', undefined, id),
    steps: id => request('/steps', 'GET', undefined, id), stop: id => request('/stop', 'POST', {}, id),
  };
}
