import { describe, expect, it } from 'vitest';

import { selectExecutionTarget } from '../../scripts/accept-live-superagent-e2e';

const ready = { runner: 'acp:codex', installed: true, probed: true, availability: 'unverified' };

describe('live SuperAgent acceptance execution binding', () => {
  it('binds the Task to the authorized device and its first ready runner', () => {
    const catalog = { execution: { deviceId: 'device-1', acceptsTaskAssignments: true,
      executors: [{ ...ready, runner: 'acp:gemini', installed: false }, ready] } };
    expect(selectExecutionTarget(catalog)).toEqual({ deviceId: 'device-1', runner: 'acp:codex' });
    expect(selectExecutionTarget(catalog, { runner: 'acp:codex', deviceId: 'device-1' }))
      .toEqual({ deviceId: 'device-1', runner: 'acp:codex' });
  });

  it('refuses a missing device, a foreign device id, or an unready runner', () => {
    const device = { deviceId: 'device-1', acceptsTaskAssignments: true, executors: [ready] };
    expect(() => selectExecutionTarget({})).toThrow('No execution device');
    expect(() => selectExecutionTarget({ execution: device }, { deviceId: 'other' })).toThrow('--device-id');
    expect(() => selectExecutionTarget({ execution: device }, { runner: 'acp:claude' })).toThrow('--runner');
    expect(() => selectExecutionTarget({ execution: { ...device, acceptsTaskAssignments: false } })).toThrow('Task assignments');
    expect(() => selectExecutionTarget({ execution: { ...device, executors: [{ ...ready, probed: false }] } }))
      .toThrow('no installed and probed runner');
  });
});
