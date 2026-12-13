import { describe, expect, it } from 'vitest';

import {
  assertTaskExecutionDeviceId,
  decideTaskExecutionBindingAttach,
  hasEndedTaskStatus,
  isRecurringTaskTrigger,
  parseTaskAuthBindingSnapshot,
  sameTaskAuthBinding,
  taskExecutionDevice,
  TASK_EXECUTION_DEVICE_METADATA,
  type TaskExecutionBindingState,
} from '../../../src/api/tasks/store';
import type { TaskAuthBindingSnapshot } from '../../../src/api/tasks/TaskAuthBinding';
import { DEFAULT_TASK_AGENT } from '../../../src/api/tasks/TaskAgentBinding';

const now = 1_790_000_000;
const binding: TaskAuthBindingSnapshot = {
  id: 'taskcred_one',
  kind: 'solid-client-credentials',
  webId: 'https://pod.test/alice/profile/card#me',
  clientId: 'task-client',
  displayName: 'Daily bot',
  status: 'active',
  createdAt: now - 100,
  expiresAt: now + 1_000,
};

function state(overrides: Partial<TaskExecutionBindingState> = {}): TaskExecutionBindingState {
  return {
    exists: true,
    metadataObjects: 1,
    metadataOwned: true,
    ambiguous: false,
    ambiguousDocument: false,
    deviceId: undefined,
    authBinding: binding,
    workspace: 'file:///work',
    status: 'active',
    runner: DEFAULT_TASK_AGENT.runner,
    triggerKind: 'interval',
    createdAt: now - 500,
    updatedAt: now - 60,
    ...overrides,
  };
}

const input = {
  deviceId: 'mini',
  runner: DEFAULT_TASK_AGENT.runner,
  workspace: 'file:///work',
  expectedAuthBinding: binding,
  expectedUpdatedAt: now - 60,
};

describe('Task execution binding device marker', () => {
  it('accepts one trimmed device id and rejects blank, padded or oversized values', () => {
    expect(assertTaskExecutionDeviceId('mini')).toBe('mini');
    expect(assertTaskExecutionDeviceId('a'.repeat(256))).toBe('a'.repeat(256));
    // Padding is a refused value, never silently trimmed into a different device.
    for (const invalid of ['', ' ', 'mini ', ' mini', 'a'.repeat(257), undefined, null, 7]) {
      expect(() => assertTaskExecutionDeviceId(invalid)).toThrow('Invalid Task execution device binding');
    }
  });

  it('reads the stored marker without inventing one', () => {
    expect(taskExecutionDevice({ metadata: { [TASK_EXECUTION_DEVICE_METADATA]: 'mini' } })).toBe('mini');
    expect(taskExecutionDevice({ metadata: {} })).toBeUndefined();
    expect(taskExecutionDevice({})).toBeUndefined();
    expect(() => taskExecutionDevice({ metadata: { [TASK_EXECUTION_DEVICE_METADATA]: '' } }))
      .toThrow('Invalid Task execution device binding');
  });
});

describe('Task auth binding snapshot parsing', () => {
  it('round-trips the typed snapshot the Task persists', () => {
    expect(parseTaskAuthBindingSnapshot(binding)).toEqual(binding);
  });

  it('rejects values that cannot be an authoritative grant revision', () => {
    for (const value of [
      undefined, null, 'taskcred_one', [], {},
      { ...binding, id: '' },
      { ...binding, webId: '' },
      { ...binding, createdAt: Number.NaN },
      { ...binding, createdAt: '1' },
      { ...binding, displayName: 7 },
      { ...binding, expiresAt: Number.POSITIVE_INFINITY },
    ]) {
      expect(parseTaskAuthBindingSnapshot(value)).toBeUndefined();
    }
  });

  it('compares every identity field, so a reissued credential is a new grant', () => {
    expect(sameTaskAuthBinding(binding, { ...binding })).toBe(true);
    expect(sameTaskAuthBinding(binding, undefined)).toBe(false);
    for (const changed of [
      { id: 'taskcred_two' }, { kind: 'other' as never }, { webId: 'https://pod.test/bob/profile/card#me' },
      { clientId: 'other' }, { status: 'revoked' as never }, { createdAt: binding.createdAt + 1 },
      { expiresAt: binding.expiresAt! + 1 }, { displayName: 'Renamed' }, { displayName: undefined },
    ]) {
      expect(sameTaskAuthBinding(binding, { ...binding, ...changed })).toBe(false);
    }
  });
});

describe('Task execution binding trigger and lifecycle guards', () => {
  it('treats interval, cron and event Tasks as recurring', () => {
    expect(['interval', 'cron', 'event'].every(isRecurringTaskTrigger)).toBe(true);
    expect(['once', '', undefined, 'ONCE'].some(isRecurringTaskTrigger)).toBe(false);
  });

  it('treats only completed, failed and cancelled as ended', () => {
    expect(['completed', 'failed', 'cancelled'].every(hasEndedTaskStatus)).toBe(true);
    expect(['open', 'ready', 'active', 'blocked', undefined].some(hasEndedTaskStatus)).toBe(false);
  });
});

describe('decideTaskExecutionBindingAttach', () => {
  it('attaches one verified device to an unbound recurring Task at the exact revision', () => {
    expect(decideTaskExecutionBindingAttach(input, state(), now)).toEqual({
      decision: 'attach',
      updatedAt: now,
    });
  });

  it('bumps updatedAt past the revision it read even when the clock has not advanced', () => {
    expect(decideTaskExecutionBindingAttach(input, state(), now - 600)).toEqual({
      decision: 'attach',
      updatedAt: input.expectedUpdatedAt + 1,
    });
  });

  it('reports the same device as an idempotent duplicate instead of a conflict', () => {
    expect(decideTaskExecutionBindingAttach(input, state({ deviceId: 'mini' }), now))
      .toEqual({ decision: 'duplicate' });
    // A retry after a lost write response still holds the pre-attach revision.
    expect(decideTaskExecutionBindingAttach(input, state({
      deviceId: 'mini', updatedAt: input.expectedUpdatedAt + 60,
    }), now)).toEqual({ decision: 'duplicate' });
  });

  it('does not certify the same device once the Task has ended', () => {
    expect(decideTaskExecutionBindingAttach(input, state({ deviceId: 'mini', status: 'cancelled' }), now))
      .toEqual({ decision: 'refused', reason: 'task-ended' });
    expect(decideTaskExecutionBindingAttach(input, state({ deviceId: 'mini', triggerKind: 'once' }), now))
      .toEqual({ decision: 'refused', reason: 'not-recurring' });
  });

  it('refuses a second device even when it presents a valid grant', () => {
    expect(decideTaskExecutionBindingAttach(input, state({ deviceId: 'other-device' }), now))
      .toEqual({ decision: 'refused', reason: 'device-conflict' });
  });

  it('refuses an absent Task, merged metadata or any unreadable binding fact', () => {
    expect(decideTaskExecutionBindingAttach(input, state({ exists: false }), now))
      .toEqual({ decision: 'refused', reason: 'not-found' });
    expect(decideTaskExecutionBindingAttach(input, state({ metadataObjects: 2 }), now))
      .toEqual({ decision: 'refused', reason: 'ambiguous-metadata' });
    expect(decideTaskExecutionBindingAttach(input, state({ ambiguous: true }), now))
      .toEqual({ decision: 'refused', reason: 'ambiguous-metadata' });
  });

  it('refuses merged metadata that belongs to the document rather than this Task', () => {
    // Pre-0.3.25 documents linked every Task to one `#metadata-1` node, so the
    // stored grant and schedule there cannot be attributed to this Task.
    expect(decideTaskExecutionBindingAttach(input, state({
      metadataOwned: false,
      authBinding: { ...binding, id: 'another-tasks-grant' },
    }), now)).toEqual({ decision: 'refused', reason: 'metadata-not-owned' });
    expect(decideTaskExecutionBindingAttach(input, state({ metadataObjects: 0, metadataOwned: false }), now))
      .toEqual({ decision: 'attach', updatedAt: now });
  });

  it('refuses a workspace or runner the caller did not verify', () => {
    expect(decideTaskExecutionBindingAttach({ ...input, workspace: 'file:///other' }, state(), now))
      .toEqual({ decision: 'refused', reason: 'workspace-mismatch' });
    expect(decideTaskExecutionBindingAttach({ ...input, runner: 'pi:other' }, state(), now))
      .toEqual({ decision: 'refused', reason: 'runner-mismatch' });
    expect(decideTaskExecutionBindingAttach(input, state({ workspace: undefined }), now))
      .toEqual({ decision: 'refused', reason: 'workspace-mismatch' });
  });

  it('refuses a grant revision that no longer matches the stored credential', () => {
    expect(decideTaskExecutionBindingAttach({
      ...input, expectedAuthBinding: { ...binding, id: 'taskcred_other' },
    }, state(), now)).toEqual({ decision: 'refused', reason: 'grant-mismatch' });
    expect(decideTaskExecutionBindingAttach(input, state({ authBinding: undefined }), now))
      .toEqual({ decision: 'refused', reason: 'grant-mismatch' });
    expect(decideTaskExecutionBindingAttach(input, state({ authBinding: { ...binding, status: 'revoked' } }), now))
      .toEqual({ decision: 'refused', reason: 'grant-mismatch' });
  });

  it('refuses a document whose own row properties cannot be proven', () => {
    expect(decideTaskExecutionBindingAttach(input, state({ ambiguousDocument: true }), now))
      .toEqual({ decision: 'refused', reason: 'ambiguous-document' });
  });

  it('refuses a one-shot Task and an ended Task', () => {
    expect(decideTaskExecutionBindingAttach(input, state({ triggerKind: 'once' }), now))
      .toEqual({ decision: 'refused', reason: 'not-recurring' });
    expect(decideTaskExecutionBindingAttach(input, state({ triggerKind: undefined }), now))
      .toEqual({ decision: 'refused', reason: 'not-recurring' });
    for (const status of ['completed', 'failed', 'cancelled']) {
      expect(decideTaskExecutionBindingAttach(input, state({ status }), now))
        .toEqual({ decision: 'refused', reason: 'task-ended' });
    }
  });

  it('refuses a stale or unprovable revision, never relying on wall-clock due time', () => {
    expect(decideTaskExecutionBindingAttach(input, state({ updatedAt: input.expectedUpdatedAt + 1 }), now))
      .toEqual({ decision: 'refused', reason: 'revision-changed' });
    expect(decideTaskExecutionBindingAttach(input, state({ updatedAt: undefined }), now))
      .toEqual({ decision: 'refused', reason: 'revision-changed' });
    // A due Task is still attachable: the guard is the revision, not the schedule.
    expect(decideTaskExecutionBindingAttach(input, state({ status: 'ready' }), now).decision).toBe('attach');
  });
});
