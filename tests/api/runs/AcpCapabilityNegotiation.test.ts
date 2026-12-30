import { spawn } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';

const warn = vi.hoisted(() => vi.fn());
vi.mock('global-logger-factory', () => ({
  getLoggerFor: () => ({ warn, info: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));

import { negotiateAcpCapabilities, summarizeProbeStderr } from '../../../src/api/runs/AcpCapabilityNegotiation';
import type { AgentProcessLaunch } from '../../../src/api/runs/AgentProcessSupervisor';

describe('summarizeProbeStderr', () => {
  it('collapses user directories, drops tokens and truncates', () => {
    const text = [
      'Error [ERR_MODULE_NOT_FOUND]: Cannot find package \'@deepseek-ai/dsh-acp\' imported from /Users/alice/code/repo/bin.js',
      'at /home/bob/.cache/x.js Bearer abc.def-ghi sk-abcdefghijklmnop1234',
      'x'.repeat(2000),
    ].join('\n');
    const out = summarizeProbeStderr(text, '/Users/alice');
    expect(out).toContain('Cannot find package');
    expect(out).toContain('~/code/repo/bin.js');
    expect(out).not.toMatch(/alice|bob/u);
    expect(out).not.toContain('abcdefghijklmnop1234');
    expect(out).not.toContain('abc.def-ghi');
    expect(out.length).toBeLessThanOrEqual(601);
  });
});

describe('negotiateAcpCapabilities failure logging', () => {
  it('logs a redacted stderr summary and keeps it out of the returned reason', async () => {
    const child = spawn('/bin/sh', [ '-c', 'sleep 5' ], { stdio: 'pipe' });
    const launch = {
      child,
      readStderr: () => 'Cannot find package \'@deepseek-ai/dsh-acp\' from /Users/alice/repo/x.js',
    } as unknown as AgentProcessLaunch;
    const result = await negotiateAcpCapabilities(launch, 50);
    child.kill('SIGKILL');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).not.toContain('dsh-acp');
    }
    const logged = String(warn.mock.calls.at(-1)?.[0]);
    expect(logged).toContain('Cannot find package');
    expect(logged).toContain('~/repo/x.js');
    expect(logged).not.toContain('alice');
  });
});
