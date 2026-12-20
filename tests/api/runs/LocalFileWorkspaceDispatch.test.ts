import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { InMemoryStore, type StoreContext } from '../../../src/api/chatkit/store';
import { advanceCausalChain, createRootCausalChain } from '../../../src/api/runs/CausalChain';
import { isAllowedLocalFileWorkspace, InstalledPiDevices } from '../../../src/api/runs/InstalledPiDevices';
import { RunStatus } from '../../../src/api/runs/schema';
import { SuperAgentHost, type SuperAgentHostStore } from '../../../src/api/runs/SuperAgentHost';
import type { AgentRuntimeEvent } from '../../../src/api/runs/AgentRuntimeTypes';
import type { RunExecutionBackend, RunExecutionInput } from '../../../src/api/runs/RunExecutionBackend';
import {
  TaskAuthBindingKind, TaskAuthBindingStatus, type TaskAuthBindingSnapshot,
} from '../../../src/api/tasks/TaskAuthBinding';
import { TaskService, type CreateTaskInput, type CreateTaskResult } from '../../../src/api/tasks/TaskService';
import { TaskStatus, TaskTriggerKind } from '../../../src/api/tasks/schema';
import { TASK_EXECUTION_DEVICE_METADATA, type TaskRecordData } from '../../../src/api/tasks/store';

const webId = 'https://pod.example.test/owner/card#me';
const podIri = 'https://pod.example.test/owner/';
const deviceId = 'local-device-1';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'xpod-local-workspace-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function fileWorkspace(dir: string): string {
  return pathToFileURL(dir).href;
}

function localhostFileWorkspace(dir: string): string {
  return `file://localhost${pathToFileURL(dir).href.slice('file://'.length)}`;
}

const authBinding: TaskAuthBindingSnapshot = {
  id: 'grant-1',
  kind: TaskAuthBindingKind.SOLID_CLIENT_CREDENTIALS,
  webId,
  clientId: 'client-1',
  status: TaskAuthBindingStatus.ACTIVE,
  createdAt: 100,
};

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('isAllowedLocalFileWorkspace', () => {
  it('allows an existing directory inside os.tmpdir() and os.homedir()', () => {
    const root = makeTempDir();
    const fakeHome = path.join(root, 'home');
    const fakeTmp = path.join(root, 'tmp');
    const homeWorkspace = path.join(fakeHome, 'workspace');
    const tmpWorkspace = path.join(fakeTmp, 'workspace');
    mkdirSync(homeWorkspace, { recursive: true });
    mkdirSync(tmpWorkspace, { recursive: true });
    vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);
    vi.spyOn(os, 'tmpdir').mockReturnValue(fakeTmp);

    expect(isAllowedLocalFileWorkspace(fileWorkspace(tmpWorkspace))).toBe(true);
    expect(isAllowedLocalFileWorkspace(fileWorkspace(homeWorkspace))).toBe(true);
  });

  it('rejects managed pairings, non-file URLs, bad URL components, and roots', () => {
    const tmpWorkspace = makeTempDir();
    const url = fileWorkspace(tmpWorkspace);
    const missing = path.join(tmpWorkspace, 'missing');

    expect(isAllowedLocalFileWorkspace(url, true)).toBe(false);
    expect(isAllowedLocalFileWorkspace('http://example.test/workspace')).toBe(false);
    expect(isAllowedLocalFileWorkspace('https://example.test/workspace')).toBe(false);
    expect(isAllowedLocalFileWorkspace(pathToFileURL(os.homedir()).href)).toBe(false);
    expect(isAllowedLocalFileWorkspace(pathToFileURL(os.tmpdir()).href)).toBe(false);
    expect(isAllowedLocalFileWorkspace(fileWorkspace(missing))).toBe(false);
    expect(isAllowedLocalFileWorkspace(`${url}?query=1`)).toBe(false);
    expect(isAllowedLocalFileWorkspace(`${url}#fragment`)).toBe(false);
    expect(isAllowedLocalFileWorkspace(`file://user${tmpWorkspace}`)).toBe(false);
    expect(isAllowedLocalFileWorkspace(`file://user:pass@localhost${tmpWorkspace}`)).toBe(false);
    expect(isAllowedLocalFileWorkspace(`file://example.test${tmpWorkspace}`)).toBe(false);
  });

  it('rejects sensitive directories under the home directory', () => {
    const root = makeTempDir('xpod-fake-home-');
    const fakeHome = path.join(root, 'home');
    const fakeTmp = path.join(root, 'tmp');
    const ssh = path.join(fakeHome, '.ssh');
    const sshNested = path.join(ssh, 'keys');
    const xpodConfig = path.join(fakeHome, '.config', 'xpod');
    const normalWorkspace = path.join(fakeHome, 'workspace');
    mkdirSync(fakeTmp, { recursive: true });
    mkdirSync(sshNested, { recursive: true });
    mkdirSync(xpodConfig, { recursive: true });
    mkdirSync(normalWorkspace, { recursive: true });
    vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);
    vi.spyOn(os, 'tmpdir').mockReturnValue(fakeTmp);

    expect(isAllowedLocalFileWorkspace(fileWorkspace(homeDirFor(fakeHome, '.gnupg')))).toBe(false);
    expect(isAllowedLocalFileWorkspace(fileWorkspace(homeDirFor(fakeHome, '.aws')))).toBe(false);
    expect(isAllowedLocalFileWorkspace(fileWorkspace(homeDirFor(fakeHome, '.kube')))).toBe(false);
    expect(isAllowedLocalFileWorkspace(fileWorkspace(ssh))).toBe(false);
    expect(isAllowedLocalFileWorkspace(fileWorkspace(sshNested))).toBe(false);
    expect(isAllowedLocalFileWorkspace(fileWorkspace(xpodConfig))).toBe(false);
    expect(isAllowedLocalFileWorkspace(fileWorkspace(normalWorkspace))).toBe(true);
  });

  it('rejects case-variant spellings of sensitive directories', () => {
    const root = makeTempDir('xpod-fake-home-case-');
    const fakeHome = path.join(root, 'home');
    const fakeTmp = path.join(root, 'tmp');
    const ssh = path.join(fakeHome, '.ssh');
    const sshKeys = path.join(ssh, 'keys');
    const xpodConfig = path.join(fakeHome, '.config', 'xpod');
    const normalWorkspace = path.join(fakeHome, 'workspace');
    mkdirSync(sshKeys, { recursive: true });
    mkdirSync(xpodConfig, { recursive: true });
    mkdirSync(normalWorkspace, { recursive: true });
    mkdirSync(fakeTmp, { recursive: true });
    vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);
    vi.spyOn(os, 'tmpdir').mockReturnValue(fakeTmp);

    const sshVariant = path.join(fakeHome, '.SSH');
    const sshKeysVariant = path.join(fakeHome, '.SSH', 'keys');
    const xpodVariant = path.join(fakeHome, '.Config', 'Xpod');
    // On case-sensitive filesystems these spellings are distinct directories.
    if (existsSync(sshVariant)) {
      expect(isAllowedLocalFileWorkspace(fileWorkspace(sshVariant))).toBe(false);
      expect(isAllowedLocalFileWorkspace(localhostFileWorkspace(sshVariant))).toBe(false);
      expect(isAllowedLocalFileWorkspace(fileWorkspace(sshKeysVariant))).toBe(false);
      expect(isAllowedLocalFileWorkspace(localhostFileWorkspace(sshKeysVariant))).toBe(false);
    }
    if (existsSync(xpodVariant)) {
      expect(isAllowedLocalFileWorkspace(fileWorkspace(xpodVariant))).toBe(false);
      expect(isAllowedLocalFileWorkspace(localhostFileWorkspace(xpodVariant))).toBe(false);
    }
    expect(isAllowedLocalFileWorkspace(fileWorkspace(normalWorkspace))).toBe(true);
    expect(isAllowedLocalFileWorkspace(localhostFileWorkspace(normalWorkspace))).toBe(true);
  });

  it('rejects a symlink inside an allowed directory that targets a sensitive directory', () => {
    const root = makeTempDir('xpod-symlink-home-');
    const fakeHome = path.join(root, 'home');
    const fakeTmp = path.join(root, 'tmp');
    const ssh = path.join(fakeHome, '.ssh');
    const workspace = path.join(fakeTmp, 'workspace');
    const alias = path.join(workspace, 'home-alias');
    mkdirSync(ssh, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    symlinkSync(ssh, alias, process.platform === 'win32' ? 'junction' : 'dir');
    vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);
    vi.spyOn(os, 'tmpdir').mockReturnValue(fakeTmp);

    expect(isAllowedLocalFileWorkspace(fileWorkspace(workspace))).toBe(true);
    expect(isAllowedLocalFileWorkspace(fileWorkspace(alias))).toBe(false);
  });
});

function homeDirFor(home: string, name: string): string {
  const dir = path.join(home, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

describe('InstalledPiDevices local file workspace dispatch', () => {
  function makeFixture(options: { managedPairings?: boolean } = {}) {
    const storageRoot = makeTempDir('xpod-pi-state-');
    const workspaceDir = makeTempDir();
    const workspace = fileWorkspace(workspaceDir);
    const grant = {
      credentialRef: authBinding.id,
      version: 1,
      clientId: authBinding.clientId,
      clientSecret: 'fixture-secret',
    };
    const devices = new InstalledPiDevices({
      storageRoot,
      deviceId,
      pod: {} as never,
      resolvePod: async (_webId, requested) => (
        requested === podIri || requested === undefined ? podIri : undefined
      ),
      ...(options.managedPairings ? { managedPairings: true } : {}),
      grants: {
        activeFor: async () => undefined,
        forRef: async ({ credentialRef, version }) => (
          credentialRef === authBinding.id && (version === undefined || version === grant.version)
            ? grant
            : undefined
        ),
      },
      invocationKeys: { issue: async () => ({ baseUrl: 'https://gateway.example.test/v1', apiKey: 'fixture' }) },
      gateway: { canonicalBaseUrl: 'https://gateway.example.test', runtimeBaseUrl: 'https://gateway.example.test' },
    });
    const context: StoreContext = {
      userId: webId,
      auth: { type: 'solid', webId, authorizedPodUrl: podIri },
      taskCredential: { credentialRef: authBinding.id, version: grant.version },
    };
    const task: TaskRecordData & { deviceId: string } = {
      id: 'index.ttl#task_local_file',
      prompt: 'run in a local file workspace',
      thread: 'index.ttl#thread_local_file',
      workspace,
      runner: 'pi:pi',
      status: TaskStatus.ACTIVE,
      triggerKind: TaskTriggerKind.INTERVAL,
      intervalSeconds: 3600,
      authBinding,
      metadata: { [TASK_EXECUTION_DEVICE_METADATA]: deviceId },
      createdAt: 100,
      updatedAt: 100,
      deviceId,
    };
    return { devices, context, task };
  }

  it('admits a bound local file task for assignment but never schedules it on the device', async () => {
    const { devices, context, task } = makeFixture();
    try {
      await expect(devices.bindTaskExecution(task, context)).resolves.toBe(true);
      expect(devices.acceptsManagedTask(task, context)).toBe(true);
      await expect(devices.resolveScheduledDevice(task, context)).resolves.toBeUndefined();
    } finally {
      await devices.close();
    }
  });

  it('rejects managed pairings for a valid local file workspace', async () => {
    const { devices, context, task } = makeFixture({ managedPairings: true });
    try {
      await expect(devices.bindTaskExecution(task, context)).resolves.toBe(false);
      expect(devices.acceptsManagedTask(task, context)).toBe(false);
    } finally {
      await devices.close();
    }
  });
});

class RecordingRunBackend implements RunExecutionBackend {
  public readonly inputs: RunExecutionInput[] = [];

  public async *start(input: RunExecutionInput): AsyncIterable<AgentRuntimeEvent> {
    this.inputs.push(input);
    yield { type: 'text', text: 'ok' };
  }
}

describe('TaskService local inline file execution', () => {
  it('runs an assigned pi:pi local file task inline through localInlineDeviceId', async () => {
    const store = new InMemoryStore<StoreContext>();
    const workspace = fileWorkspace(makeTempDir());
    const context: StoreContext = {
      userId: webId,
      auth: { type: 'solid', webId, clientId: authBinding.clientId, clientSecret: 'fixture-secret' },
    };
    const backend = new RecordingRunBackend();
    const issue = vi.fn(async () => ({ baseUrl: 'https://gateway.example.test/v1', apiKey: 'fixture' }));
    const service = new TaskService<StoreContext>({
      store,
      executionBackend: backend,
      executeRuns: true,
      localInlineDeviceId: deviceId,
      resolveScheduledDevice: async () => undefined,
      bindExecutionDevice: async () => true,
      aiConnectionInvocationKeyIssuer: { issue },
    });
    const { task } = await service.createTask({
      prompt: 'run inline',
      workspace,
      runner: 'pi:pi',
      triggerKind: TaskTriggerKind.INTERVAL,
      intervalSeconds: 3600,
      executionDeviceId: deviceId,
      authBinding,
    }, context);

    expect(task.metadata?.[TASK_EXECUTION_DEVICE_METADATA]).toBe(deviceId);
    await expect(service.runNow(task.id, context)).resolves.toMatchObject({ task: { id: task.id } });
    await vi.waitFor(() => expect(backend.inputs).toHaveLength(1));
    expect(backend.inputs[0]).toMatchObject({
      taskId: task.id,
      config: { runner: { protocol: 'pi', type: 'pi' } },
    });
    await vi.waitFor(async () => {
      const runs = await store.listRuns({ task: task.id }, context);
      expect(runs).toHaveLength(1);
      expect(runs[0].status).toBe(RunStatus.COMPLETED);
    });
  });

  it('rejects an assigned local file task whose auth binding is not active', async () => {
    const store = new InMemoryStore<StoreContext>();
    const workspace = fileWorkspace(makeTempDir());
    const context: StoreContext = {
      userId: webId,
      auth: { type: 'solid', webId, clientId: authBinding.clientId, clientSecret: 'fixture-secret' },
    };
    const backend = new RecordingRunBackend();
    const service = new TaskService<StoreContext>({
      store,
      executionBackend: backend,
      executeRuns: true,
      localInlineDeviceId: deviceId,
      resolveScheduledDevice: async () => undefined,
      bindExecutionDevice: async () => true,
    });
    const { task } = await service.createTask({
      prompt: 'run inline',
      workspace,
      runner: 'pi:pi',
      triggerKind: TaskTriggerKind.INTERVAL,
      intervalSeconds: 3600,
      executionDeviceId: deviceId,
      authBinding,
    }, context);

    await store.saveTask({
      ...task,
      authBinding: { ...authBinding, status: TaskAuthBindingStatus.REVOKED },
    }, context);
    await expect(service.runNow(task.id, context)).rejects
      .toThrow('An assigned task requires its registered execution device');
    expect(backend.inputs).toHaveLength(0);
  });
});

describe('SuperAgentHost worker runner inheritance', () => {
  const workspace = `file://${os.homedir()}/workspace`;
  const parentBinding = authBinding;

  function makeHost(parentRunner: string) {
    const parentTask: TaskRecordData = {
      id: 'index.ttl#parent_task',
      prompt: 'parent',
      thread: 'index.ttl#parent_thread',
      workspace,
      runner: parentRunner,
      status: TaskStatus.ACTIVE,
      triggerKind: TaskTriggerKind.ONCE,
      authBinding: parentBinding,
      metadata: {},
      createdAt: 100,
      updatedAt: 100,
    };
    const store = {
      loadTask: async (taskId: string) => {
        if (taskId !== parentTask.id) throw new Error(`Task not found: ${taskId}`);
        return parentTask;
      },
    } as unknown as SuperAgentHostStore<StoreContext>;
    const createTask = vi.fn(async (input: CreateTaskInput) => ({
      task: {
        id: 'index.ttl#worker_task',
        thread: 'index.ttl#worker_thread',
        workspace: input.workspace,
        runner: input.runner,
        status: TaskStatus.ACTIVE,
      },
      run: { id: 'index.ttl#worker_run', status: RunStatus.QUEUED },
    }) as unknown as CreateTaskResult);
    const host = new SuperAgentHost<StoreContext>({
      store,
      taskService: { createTask },
    });
    const dispatch = (runner?: string) => host.dispatchWorkerTask({
      instruction: 'do the work',
      targetAgentId: 'worker-1',
      workspace,
      ...(runner !== undefined ? { runner } : {}),
      agentRole: 'worker',
      parentTaskId: parentTask.id,
      parentRunId: 'index.ttl#parent_run',
      parentThreadId: parentTask.thread,
      causalChain: advanceCausalChain(
        createRootCausalChain({ rootTriggerId: 'root-trigger', agentId: 'superagent' }),
        'worker-1',
      ),
      storeContext: { userId: webId, auth: { type: 'solid', webId } },
    });
    return { dispatch, createTask };
  }

  it('does not inherit an acp:* parent runner and falls back to pi:pi', async () => {
    const { dispatch, createTask } = makeHost('acp:claude');
    await dispatch();
    expect(createTask).toHaveBeenCalledWith(expect.objectContaining({ runner: 'pi:pi' }), expect.anything());
  });

  it('keeps an explicit worker runner even when the parent is acp:*', async () => {
    const { dispatch, createTask } = makeHost('acp:claude');
    await dispatch('acp:codex');
    expect(createTask).toHaveBeenCalledWith(expect.objectContaining({ runner: 'acp:codex' }), expect.anything());
  });

  it('inherits a non-acp parent runner when no worker runner is given', async () => {
    const { dispatch, createTask } = makeHost('pi:pi');
    await dispatch();
    expect(createTask).toHaveBeenCalledWith(expect.objectContaining({ runner: 'pi:pi' }), expect.anything());
  });
});
