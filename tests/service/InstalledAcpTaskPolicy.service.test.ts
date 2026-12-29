import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { InstalledAcpDevices } from '../../src/api/runs/InstalledAcpDevices';
import { LocalAcpRunDevice } from '../../src/api/runs/LocalAcpRunDevice';
import { TaskStatus, TaskTriggerKind } from '../../src/api/tasks/schema';
import type { TaskRecordData } from '../../src/api/tasks/store';

it('wires the approved store to task policy when no custom reader is supplied', async () => {
  const scope = { deviceId: 'mini', webId: 'https://id.example.test/me', podIri: 'https://pod.example.test/owner/' };
  const context = { _cachedWebId: scope.webId, _cachedPodBaseUrl: scope.podIri };
  const signal = new AbortController().signal;
  const task: TaskRecordData = {
    id: 'index.ttl#task_review', prompt: 'review', thread: 'thread', workspace: scope.podIri, runner: 'acp:codex',
    status: TaskStatus.ACTIVE, triggerKind: TaskTriggerKind.ONCE, createdAt: 1, updatedAt: 1,
    metadata: { model: 'fixture-model' },
  };
  const loadCommittedTask = vi.fn(async () => task);
  const loadTask = vi.fn();
  const storageRoot = mkdtempSync(join(tmpdir(), 'installed-acp-policy-'));
  const installed = new InstalledAcpDevices({
    storageRoot, deviceId: scope.deviceId, resolvePod: async () => scope.podIri, authorizeScheduledTask: async () => true,
    installation: { registry: { hasProbedRuntime: () => true, start: vi.fn() }, resolveContext: async () => context },
    pod: { loadCommittedTask, loadTask, syncNextLocalRunProjection: vi.fn(),
      isProjectedRunCancellationRequested: vi.fn(), createRunApprovalSource: vi.fn() },
  });
  const stop = new Error('stop before opening a local runner');
  const opening = vi.spyOn(LocalAcpRunDevice, 'open').mockRejectedValue(stop);
  try {
    await expect(installed.resolve(scope, 'codex')).rejects.toBe(stop);
    expect(loadCommittedTask).not.toHaveBeenCalled();
    const read = opening.mock.calls[0][0].resolveTaskPolicy;
    if (!read) throw new Error('Missing installed task policy reader');
    const input = { taskId: task.id, context, signal };
    await expect(read(input)).resolves.toEqual({ model: 'fixture-model' });
    expect(loadCommittedTask).toHaveBeenCalledWith(task.id, context, signal);
    loadCommittedTask.mockRejectedValueOnce(new Error('temporarily unavailable'));
    await expect(read(input)).rejects.toThrow('temporarily unavailable');
    expect(loadTask).not.toHaveBeenCalled();
  } finally {
    opening.mockRestore();
    await installed.close();
    rmSync(storageRoot, { recursive: true, force: true });
  }
});
