import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { expect, it } from 'vitest';
import { getSqliteRuntime } from '../../src/storage/SqliteRuntime';
import type { EventLocalRunReference } from '../../src/api/runs/ScheduledLocalRun';
import { LocalTaskEventStore } from '../../src/api/tasks/LocalTaskEventStore';

it('recovers staged event scope, matches and input through restart until an exact confirmation', async () => {
  const fixtures = path.resolve('.test-data', 'device-task-events');
  await mkdir(fixtures, { recursive: true });
  const root = await mkdtemp(path.join(fixtures, 'event-'));
  const filename = path.join(root, 'events.sqlite');
  const storage = getSqliteRuntime();
  let db = storage.openDatabase(filename);
  const scope = { webId: 'https://issuer.example/me#owner', podIri: 'https://storage.example/mini/', deviceId: 'mini' };
  const event = { id: 'source-event', eventName: 'deployment.ready', payload: { name: 'private source fixture' }, at: 100 };
  const run: EventLocalRunReference = {
    kind: 'scheduled-task', taskId: 'index.ttl#task_a', schedule: 'event', scheduledFor: event.at,
    eventId: event.id, eventName: event.eventName, targetDeviceId: scope.deviceId, hasPayload: true,
  };
  try {
    const source = new LocalTaskEventStore(db);
    const ref = source.stage(scope, event);
    expect(source.find(scope, event.eventName, ref).selectTasks([run.taskId])).toEqual([run.taskId]);
    db.close();
    db = storage.openDatabase(filename);
    const recovered = new LocalTaskEventStore(db);
    expect(recovered.pending()).toEqual([{ scope, eventName: event.eventName, reference: ref }]);
    expect(recovered.readPayload(scope, run)).toEqual(event.payload);
    expect(() => recovered.readPayload({ ...scope, podIri: 'https://storage.example/cloud/' }, run)).toThrow('No matching');
    const binding = recovered.find(scope, event.eventName, ref);
    expect(binding.selectTasks(['index.ttl#new_task'])).toEqual([run.taskId]);
    expect(binding.confirmed).toBe(false);
    binding.confirm();
    expect(recovered.pending()).toEqual([]);
    expect(() => recovered.readPayload(scope, run)).toThrow('Event payload is not available');
    expect(recovered.stage(scope, event)).toEqual(ref);
    expect(recovered.find(scope, event.eventName, ref).confirmed).toBe(true);
    expect(() => recovered.stage(scope, { ...event, payload: { name: 'changed' } })).toThrow('different input');
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});
