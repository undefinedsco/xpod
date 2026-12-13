import { describe, expect, it } from 'vitest';
import { acceptScheduledLocalRun, scheduledLocalRunIdentity, scheduledTaskOccurrenceIdentity, scheduledTaskOccurrenceMetadataKey } from '../../src/api/runs/ScheduledLocalRun';

const occurrence = {
  taskId: 'index.ttl#legacy_schedule',
  schedule: 'interval',
  scheduledFor: 1_795_902_720,
} as const;

describe('scheduled Task occurrence identity', () => {
  it('preserves the deployed device identity when no execution owner has been chosen', () => {
    const digest = '13c649f11f75b7336912acabcf1efaee25f950966c1018894049b8f4e7dbec15';
    const identity = scheduledTaskOccurrenceIdentity(occurrence);
    expect(identity).toEqual({
      requestId: `task-${digest}`,
      runId: `task/legacy_schedule/2026/11/28/runs.ttl#run_${digest}`,
    });
    for (const targetDeviceId of ['mini-a', 'mini-b']) {
      expect(scheduledLocalRunIdentity({
        ...occurrence, kind: 'scheduled-task', targetDeviceId,
      })).toEqual(identity);
    }
  });

  it('distinguishes tasks, schedule kinds and consecutive occurrences', () => {
    const identities = [
      occurrence,
      { ...occurrence, taskId: 'index.ttl#other' },
      { ...occurrence, schedule: 'cron' } as const,
      { ...occurrence, scheduledFor: occurrence.scheduledFor + 120 },
    ].map(value => scheduledTaskOccurrenceIdentity(value));
    expect(new Set(identities.map(value => value.requestId)).size).toBe(4);
    expect(new Set(identities.map(value => value.runId)).size).toBe(4);
  });

  it('refuses a fresh device delivery for a legacy-owned occurrence and admits its recorded device owner', async () => {
    const scope = { webId: 'https://pod.example/profile#me', podIri: 'https://pod.example/', deviceId: 'mini' };
    const dueAt = Math.floor(Date.now() / 1000) - 60;
    const reference = { ...occurrence, scheduledFor: dueAt, kind: 'scheduled-task', targetDeviceId: scope.deviceId } as const;
    const identity = scheduledLocalRunIdentity(reference);
    const key = scheduledTaskOccurrenceMetadataKey(identity.requestId);
    let owner: { kind: 'legacy' } | { kind: 'device'; deviceId: string } = { kind: 'legacy' };
    let starts = 0;
    const deliver = () => acceptScheduledLocalRun({
      reference, scope, requireOccurrenceClaim: true,
      receipt: async () => undefined,
      loadTask: async () => ({
        id: occurrence.taskId, status: 'active', triggerKind: occurrence.schedule, nextRunAt: dueAt,
        prompt: 'test', thread: 'task/legacy_schedule/index.ttl#thread', workspace: 'file:///work', runner: 'pi:pi',
        createdAt: dueAt, updatedAt: dueAt,
        metadata: { [key]: { taskId: occurrence.taskId, scheduleKind: occurrence.schedule,
          dueAt, runId: identity.runId, owner } },
      }),
      accept: async () => {
        starts++;
        return { ...identity, targetDeviceId: scope.deviceId, attemptId: 'admitted' };
      },
    });
    await expect(deliver()).rejects.toThrow('not claimed by this execution device');
    expect(starts).toBe(0);
    owner = { kind: 'device', deviceId: scope.deviceId };
    await expect(deliver()).resolves.toMatchObject(identity);
    expect(starts).toBe(1);
  });

  it.each([-1, 0.5, Infinity])('rejects an invalid due time %s', scheduledFor => {
    expect(() => scheduledTaskOccurrenceIdentity({ ...occurrence, scheduledFor })).toThrow();
  });
});
