import { describe, expect, it } from 'vitest';
import { applySupervisorControl, type SupervisorControlOperation } from '../../../src/api/runs/SuperAgentControl';

const fence = { instanceId: 'controller', generation: 1 };
const digest = 'a'.repeat(64);
const message = {
  runId: 'run', messageId: 'message', targetDeviceId: 'device', attemptId: 'attempt', status: 'admitted',
};
const action = { type: 'action', id: 'action', from: fence, action: 'message', digest, message };
const read = (entry: unknown) => applySupervisorControl(JSON.stringify({ current: fence, entries: [entry] }), { type: 'read' });

describe('stored SuperAgent entries', () => {
  it('rejects a null reader', () => {
    expect(() => read({ ...action, reader: null })).toThrow('Malformed SuperAgent control record');
  });

  it('rejects a null message', () => {
    expect(() => read({ ...action, message: null })).toThrow('Malformed SuperAgent control record');
  });

  it('rejects an array digest', () => {
    expect(() => read({ ...action, digest: [digest] })).toThrow('Malformed SuperAgent control record');
  });

  it('rejects an array message status', () => {
    expect(() => read({ ...action, message: { ...message, status: ['admitted'] } })).toThrow('Malformed SuperAgent control record');
  });

  it('reads a valid message action with optional fields', () => {
    expect(read({ ...action, capabilityDigest: digest, reader: { from: fence, digest } }).result)
      .toEqual({ status: 'current', current: fence });
  });

  it('rejects invalid action digests before persisting a record that cannot be read', () => {
    const raw = JSON.stringify({ current: fence, entries: [] });
    const operation = { type: 'admit', from: fence, action: 'dispatch', actionId: 'work', digest: [digest] } as const;
    expect(() => applySupervisorControl(raw, operation as unknown as SupervisorControlOperation))
      .toThrow('Invalid SuperAgent control operation');
  });

  it('refuses non-string message states without changing the stored action', () => {
    const raw = JSON.stringify({ current: fence, entries: [action] });
    const update = { type: 'record-message-status', actionId: action.id, digest, status: ['received'] };
    expect(applySupervisorControl(raw, update as unknown as SupervisorControlOperation))
      .toEqual({ result: { status: 'refused', current: fence } });
  });

  it('reads a valid action without optional fields', () => {
    const { message: _message, ...entry } = action;
    expect(read(entry).result).toEqual({ status: 'current', current: fence });
  });
});
