import { describe, expect, it, vi } from 'vitest';
import { AgentWorker } from '../../../src/api/runs/AgentWorker';
import type { NativeAcpReviewDocument } from '../../../src/api/runs/ApprovedNativeAcpReview';
import { TaskStatus, TaskTriggerKind } from '../../../src/api/tasks/schema';
import type { TaskRecordData } from '../../../src/api/tasks/store';

const WORKSPACE = 'https://pod.example/alice/workspaces/app/';
const SCOPE = { webId: 'https://pod.example/alice/profile/card#me', podIri: 'https://pod.example/alice/', deviceId: 'worker-1' };

function createHarness(executors: NativeAcpReviewDocument['executors'], probedRunners: string[] = [ 'codex', 'claude', 'agy', 'dsh' ]) {
  const worker = Object.create(AgentWorker.prototype) as any;
  worker.options = { report: vi.fn() };
  worker.reported = new Map();
  worker.started = new Set();
  const publish = vi.fn(async () => undefined);
  const createTask = vi.fn(async () => undefined);
  const settleOfferedTask = vi.fn(async () => true);
  worker.store = { settleOfferedTask };
  const approvedWorkspaces = vi.fn(async () => executors.map(({ id }) => ({ workspace: WORKSPACE, runner: `acp:${id}` as const })));
  const opened = {
    review: { schemaVersion: 1, deviceId: SCOPE.deviceId, executors, scopes: [] } satisfies NativeAcpReviewDocument,
    scope: SCOPE,
    announcement: { publish },
    approvedWorkspaces,
    installation: {
      registry: {
        hasProbedRuntime: (type: string) => probedRunners.includes(type),
      },
    },
    devices: {
      managedTaskAgent: vi.fn(async () => ({ binding: {}, context: { userId: 'alice' } })),
    },
    tasks: { createTask },
  };
  return { worker, opened, publish, createTask, settleOfferedTask };
}

function makeOffer(metadata: Record<string, unknown>): TaskRecordData {
  return {
    id: 'https://pod.example/alice/.data/task/index.ttl#offer-1',
    title: 'Multi-model task',
    prompt: 'Run check',
    thread: 'https://pod.example/alice/.data/chat/default/index.ttl#thread-1',
    workspace: WORKSPACE as TaskRecordData['workspace'],
    runner: typeof metadata.runner === 'string' ? metadata.runner : 'acp:codex',
    status: TaskStatus.ACTIVE,
    triggerKind: TaskTriggerKind.ONCE,
    createdAt: Date.parse('2026-01-01T00:00:00.000Z'),
    updatedAt: Date.parse('2026-01-01T00:00:00.000Z'),
    metadata,
  };
}

describe('AgentWorker multi-model announcements and validation', () => {
  it('publishes one WorkerTarget per approved model on a multi-model executor and omits model when none is set', async () => {
    const { worker, opened, publish } = createHarness([
      { id: 'codex', version: '1.0.0', models: [ 'gpt-6.3-astra', 'gpt-6.1-terra' ] },
      { id: 'agy', version: '1.0.0', model: 'gemini-helium-medium' },
      { id: 'dsh', version: '1.0.0' },
    ]);

    await worker.announce(opened);

    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledWith([
      { workspace: WORKSPACE, runner: 'acp:codex', model: 'gpt-6.3-astra' },
      { workspace: WORKSPACE, runner: 'acp:codex', model: 'gpt-6.1-terra' },
      { workspace: WORKSPACE, runner: 'acp:agy', model: 'gemini-helium-medium' },
      { workspace: WORKSPACE, runner: 'acp:dsh' },
    ]);
  });

  it('accepts every approved model on a multi-model executor and rejects unapproved models clearly', () => {
    const { worker, opened } = createHarness([
      { id: 'codex', version: '1.0.0', models: [ 'gpt-6.3-astra', 'gpt-6.1-terra' ] },
      { id: 'claude', version: '1.0.0', model: 'fixture-model' },
      { id: 'dsh', version: '1.0.0' },
    ]);

    expect(worker.unapprovedModel(makeOffer({ model: 'gpt-6.3-astra' }), 'acp:codex', opened)).toBeUndefined();
    expect(worker.unapprovedModel(makeOffer({ model: 'gpt-6.1-terra' }), 'acp:codex', opened)).toBeUndefined();
    expect(worker.unapprovedModel(makeOffer({}), 'acp:codex', opened)).toBeUndefined();
    expect(worker.unapprovedModel(makeOffer({ model: 'opus' }), 'acp:codex', opened))
      .toBe('Model opus is not approved on this device; it runs gpt-6.3-astra, gpt-6.1-terra');

    // Backward-compatible single-model and unconfigured error messages.
    expect(worker.unapprovedModel(makeOffer({ model: 'fixture-model' }), 'acp:claude', opened)).toBeUndefined();
    expect(worker.unapprovedModel(makeOffer({ model: 'opus' }), 'acp:claude', opened))
      .toBe('Model opus is not approved on this device; it runs fixture-model');
    expect(worker.unapprovedModel(makeOffer({ model: 'opus' }), 'acp:dsh', opened))
      .toBe('Model opus is not approved on this device');
  });

  it('forwards the requested approved model into createTask metadata', async () => {
    const { worker, opened, createTask } = createHarness([
      { id: 'codex', version: '1.0.0', models: [ 'gpt-6.3-astra', 'gpt-6.1-terra' ] },
    ]);

    await worker.reconcileOffer(
      makeOffer({ runner: 'acp:codex', model: 'gpt-6.1-terra' }),
      opened,
      new Map(),
      false,
      { userId: 'alice' },
    );

    expect(createTask).toHaveBeenCalledTimes(1);
    expect(createTask).toHaveBeenCalledWith(expect.objectContaining({
      workspace: WORKSPACE,
      runner: 'acp:codex',
      metadata: expect.objectContaining({ model: 'gpt-6.1-terra' }),
    }), expect.anything());
  });
});
