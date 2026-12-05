import { describe, expect, it } from 'vitest';

import {
  decideTaskOccurrenceClaim,
  TaskOccurrenceScheduleKind,
  type TaskOccurrenceClaim,
  type TaskOccurrenceClaimDecisionInput,
  type TaskOccurrenceClaimOwner,
  type TaskOccurrenceClaimTaskState,
  type TaskOccurrenceIdentity,
} from '../../src/api/tasks/TaskOccurrenceClaimDecision';
import { generateRunResourceId } from '../../src/api/runs/store';

const taskId = 'index.ttl#task_daily';
const otherTaskId = 'index.ttl#task_other';
const dueAt = 1_790_000_000;

const occurrence: TaskOccurrenceIdentity = {
  taskId,
  scheduleKind: TaskOccurrenceScheduleKind.CRON,
  dueAt,
};

const runId = generateRunResourceId({
  key: 'run_occurrence', parentKind: 'task', parentKey: 'task_daily', createdAt: dueAt,
});
const otherTaskRunId = generateRunResourceId({
  key: 'run_occurrence', parentKind: 'task', parentKey: 'task_other', createdAt: dueAt,
});
const alternateRunId = generateRunResourceId({
  key: 'run_other_occurrence', parentKind: 'task', parentKey: 'task_daily', createdAt: dueAt,
});
const chatRunId = generateRunResourceId({
  key: 'run_occurrence', parentKind: 'chat', parentKey: 'default', createdAt: dueAt,
});

const legacy: TaskOccurrenceClaimOwner = { kind: 'legacy' };
const mini: TaskOccurrenceClaimOwner = { kind: 'device', deviceId: 'mini' };
const otherDevice: TaskOccurrenceClaimOwner = { kind: 'device', deviceId: 'other-device' };

function taskState(overrides: Partial<TaskOccurrenceClaimTaskState> = {}): TaskOccurrenceClaimTaskState {
  return {
    id: taskId,
    activeSchedule: { kind: occurrence.scheduleKind, dueAt: occurrence.dueAt },
    ...overrides,
  };
}

function input(overrides: Partial<TaskOccurrenceClaimDecisionInput> = {}): TaskOccurrenceClaimDecisionInput {
  return {
    occurrence,
    task: taskState(),
    claimant: legacy,
    persistedClaim: null,
    expectedRunId: runId,
    ...overrides,
  };
}

function persistedClaim(overrides: Partial<TaskOccurrenceClaim> = {}): TaskOccurrenceClaim {
  return {
    ...occurrence,
    runId,
    owner: legacy,
    ...overrides,
  };
}

describe('decideTaskOccurrenceClaim', () => {
  it('creates the claim for an unassigned Task with the trusted Run id', () => {
    expect(decideTaskOccurrenceClaim(input())).toEqual({
      decision: 'new-claim',
      claim: { ...occurrence, runId, owner: { kind: 'legacy' } },
    });
  });

  it('creates the claim for an interval occurrence owned by its assigned device', () => {
    const interval: TaskOccurrenceIdentity = {
      taskId, scheduleKind: TaskOccurrenceScheduleKind.INTERVAL, dueAt,
    };
    expect(decideTaskOccurrenceClaim(input({
      occurrence: interval,
      task: taskState({
        activeSchedule: { kind: interval.scheduleKind, dueAt: interval.dueAt },
        assignedDeviceId: 'mini',
      }),
      claimant: mini,
    }))).toEqual({
      decision: 'new-claim',
      claim: { ...interval, runId, owner: { kind: 'device', deviceId: 'mini' } },
    });
  });

  it('returns the original Run id for an existing claim after the schedule advanced', () => {
    expect(decideTaskOccurrenceClaim(input({
      task: taskState({ activeSchedule: { kind: occurrence.scheduleKind, dueAt: dueAt + 60 } }),
      persistedClaim: persistedClaim(),
    }))).toEqual({
      decision: 'existing-claim',
      claim: { ...occurrence, runId, owner: { kind: 'legacy' } },
    });
  });

  it('returns the original device-owned claim after the Task assignment changed or vanished', () => {
    for (const task of [
      taskState({ assignedDeviceId: 'other-device', activeSchedule: null }),
      taskState({ activeSchedule: { kind: occurrence.scheduleKind, dueAt: dueAt + 60 } }),
    ]) {
      expect(decideTaskOccurrenceClaim(input({
        task,
        claimant: otherDevice,
        persistedClaim: persistedClaim({ owner: { kind: 'device', deviceId: 'mini' } }),
      }))).toEqual({
        decision: 'existing-claim',
        claim: { ...occurrence, runId, owner: { kind: 'device', deviceId: 'mini' } },
      });
    }
  });

  it('keeps ownership in both commit orders instead of producing a second claim', () => {
    // Device claim commits first; the legacy scheduler retries the same occurrence.
    const deviceFirst = decideTaskOccurrenceClaim(input({
      task: taskState({ assignedDeviceId: 'mini' }),
      claimant: legacy,
      persistedClaim: persistedClaim({ owner: mini }),
    }));
    expect(deviceFirst).toEqual({
      decision: 'existing-claim',
      claim: { ...occurrence, runId, owner: mini },
    });

    // Legacy claim commits first; a device is adopted before the scheduler retries.
    const legacyFirst = decideTaskOccurrenceClaim(input({
      task: taskState({ assignedDeviceId: 'mini' }),
      claimant: mini,
      persistedClaim: persistedClaim({ owner: legacy }),
    }));
    expect(legacyFirst).toEqual({
      decision: 'existing-claim',
      claim: { ...occurrence, runId, owner: legacy },
    });
  });

  it('refuses a legacy claimant once a current device assignment exists', () => {
    expect(decideTaskOccurrenceClaim(input({
      task: taskState({ assignedDeviceId: 'mini' }),
    }))).toEqual({ decision: 'refused', reason: 'legacy-claim-assigned' });
  });

  it('refuses a device claimant that is not the exact current assignment', () => {
    expect(decideTaskOccurrenceClaim(input({
      task: taskState({ assignedDeviceId: 'mini' }),
      claimant: otherDevice,
    }))).toEqual({ decision: 'refused', reason: 'device-claim-mismatch' });
    expect(decideTaskOccurrenceClaim(input({
      task: taskState(),
      claimant: mini,
    }))).toEqual({ decision: 'refused', reason: 'device-claim-mismatch' });
    // A padded device id is a different device, never silently trimmed.
    expect(decideTaskOccurrenceClaim(input({
      task: taskState({ assignedDeviceId: 'mini' }),
      claimant: { kind: 'device', deviceId: 'mini ' },
    }))).toEqual({ decision: 'refused', reason: 'invalid-claimant' });
  });

  it('refuses a snapshot for another Task, schedule or due instant', () => {
    expect(decideTaskOccurrenceClaim(input({ task: taskState({ id: otherTaskId }) })))
      .toEqual({ decision: 'refused', reason: 'scope-mismatch' });
    expect(decideTaskOccurrenceClaim(input({
      task: taskState({ activeSchedule: { kind: occurrence.scheduleKind, dueAt: dueAt + 60 } }),
    }))).toEqual({ decision: 'refused', reason: 'schedule-mismatch' });
    expect(decideTaskOccurrenceClaim(input({
      task: taskState({ activeSchedule: { kind: TaskOccurrenceScheduleKind.INTERVAL, dueAt } }),
    }))).toEqual({ decision: 'refused', reason: 'schedule-mismatch' });
    expect(decideTaskOccurrenceClaim(input({
      task: taskState({ activeSchedule: null }),
    }))).toEqual({ decision: 'refused', reason: 'schedule-inactive' });
  });

  it('refuses an unreadable Task snapshot instead of guessing its schedule', () => {
    expect(decideTaskOccurrenceClaim(input({
      task: { id: taskId } as unknown as TaskOccurrenceClaimTaskState,
    }))).toEqual({ decision: 'refused', reason: 'invalid-task-snapshot' });
    expect(decideTaskOccurrenceClaim(input({
      task: taskState({ assignedDeviceId: ' mini' }),
    }))).toEqual({ decision: 'refused', reason: 'invalid-task-snapshot' });
    expect(decideTaskOccurrenceClaim(input({
      task: null as unknown as TaskOccurrenceClaimTaskState,
    }))).toEqual({ decision: 'refused', reason: 'invalid-task-snapshot' });
  });

  it('refuses a persisted claim for another occurrence or another Run id', () => {
    expect(decideTaskOccurrenceClaim(input({
      persistedClaim: persistedClaim({ dueAt: dueAt + 60 }),
    }))).toEqual({ decision: 'refused', reason: 'scope-mismatch' });
    expect(decideTaskOccurrenceClaim(input({
      persistedClaim: persistedClaim({ taskId: otherTaskId, runId: otherTaskRunId }),
    }))).toEqual({ decision: 'refused', reason: 'scope-mismatch' });
    expect(decideTaskOccurrenceClaim(input({
      persistedClaim: persistedClaim({ runId: alternateRunId }),
    }))).toEqual({ decision: 'refused', reason: 'claim-run-mismatch' });
    // A Run id for another Task is not a valid claim for this scope at all.
    expect(decideTaskOccurrenceClaim(input({
      persistedClaim: persistedClaim({ runId: otherTaskRunId }),
    }))).toEqual({ decision: 'refused', reason: 'invalid-claim' });
  });

  it('refuses invalid persisted claim data', () => {
    for (const claim of [
      { ...occurrence, owner: legacy },
      { ...occurrence, runId: 'not-a-run-id', owner: legacy },
      { ...occurrence, runId: chatRunId, owner: legacy },
      { ...occurrence, runId, owner: { kind: 'device', deviceId: '' } },
      { ...occurrence, runId, owner: { kind: 'legacy', deviceId: 'mini' } },
    ]) {
      expect(decideTaskOccurrenceClaim(input({
        persistedClaim: claim as unknown as TaskOccurrenceClaim,
      }))).toEqual({ decision: 'refused', reason: 'invalid-claim' });
    }
  });

  it('never derives another Run id and refuses a non-canonical trusted id', () => {
    expect(decideTaskOccurrenceClaim(input({ expectedRunId: otherTaskRunId })))
      .toEqual({ decision: 'refused', reason: 'invalid-expected-run' });
    expect(decideTaskOccurrenceClaim(input({ expectedRunId: chatRunId })))
      .toEqual({ decision: 'refused', reason: 'invalid-expected-run' });
    expect(decideTaskOccurrenceClaim(input({ expectedRunId: 'run_occurrence' })))
      .toEqual({ decision: 'refused', reason: 'invalid-expected-run' });
    // A Task whose local key is a prefix of this one is still a different scope.
    const prefixed = generateRunResourceId({
      key: 'run_occurrence', parentKind: 'task', parentKey: 'task_daily_archive', createdAt: dueAt,
    });
    expect(decideTaskOccurrenceClaim(input({ expectedRunId: prefixed })))
      .toEqual({ decision: 'refused', reason: 'invalid-expected-run' });
  });

  it('refuses an occurrence that is not an exact cron/interval identity', () => {
    for (const invalid of [
      { ...occurrence, scheduleKind: 'event' },
      { ...occurrence, scheduleKind: 'once' },
      { ...occurrence, taskId: 'task_daily' },
      { ...occurrence, dueAt: -1 },
      { ...occurrence, dueAt: 1.5 },
      { ...occurrence, dueAt: Number.NaN },
    ]) {
      expect(decideTaskOccurrenceClaim(input({
        occurrence: invalid as unknown as TaskOccurrenceIdentity,
      }))).toEqual({ decision: 'refused', reason: 'invalid-occurrence' });
    }
  });

  it('does not mutate the supplied facts', () => {
    const task = taskState({ assignedDeviceId: 'mini' });
    const claim = persistedClaim({ owner: mini });
    const supplied = input({ task, claimant: mini, persistedClaim: claim });
    const snapshot = structuredClone(supplied);
    decideTaskOccurrenceClaim(supplied);
    decideTaskOccurrenceClaim(input());
    expect(supplied).toEqual(snapshot);
  });
});
