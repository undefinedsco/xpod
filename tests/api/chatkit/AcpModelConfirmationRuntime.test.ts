import { ChildProcess } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { AcpAgentRuntime, isReviewedCodexModelLaunch } from '../../../src/api/chatkit/runtime/AcpAgentRuntime';
import type { AgentExecutableDescriptor, AgentProcessLaunch } from '../../../src/api/runs/AgentProcessSupervisor';
import type { AcpRunnerType } from '../../../src/api/runs/AgentRuntimeTypes';
import { AcpRunner } from '../../../src/api/chatkit/runtime/AcpRunner';
import type { SwarmWorkerRole } from '../../../src/api/runs/SwarmTierPolicy';

function identity() {
  const entry = '/reviewed/node_modules/@agentclientprotocol/codex-acp/dist/index.js';
  const descriptor: AgentExecutableDescriptor = {
    id: 'codex-acp', executable: '/reviewed/node', sha256: 'a'.repeat(64), args: [entry],
    version: { args: [entry, '--version'], expected: '@agentclientprotocol/codex-acp 2.17.0' },
    companions: [ { executable: entry, sha256: '812b89aafbf686423fce75a108e2d62b9d074f28f91141361ddc2b188e63e008' },
      { executable: '/reviewed/codex', sha256: 'b'.repeat(64) } ],
  };
  const launch: AgentProcessLaunch = {
    status: 'launched', technology: 'seatbelt', isolation: 'os-sandbox', verifiedBy: 'runtime-probe',
    evidence: { plan: 'unit-fixture', probeExecuted: true, workspaceWrite: true, canaryReadDenied: true, canaryWriteDenied: true },
    executable: { id: descriptor.id, path: descriptor.executable, realPath: descriptor.executable,
      sha256: descriptor.sha256, version: descriptor.version.expected },
    command: { path: descriptor.executable, args: [...descriptor.args] },
    sandbox: { launcher: '/usr/bin/sandbox-exec', wrapperArgs: [] },
    child: new ChildProcess(), pid: 1, readStderr: () => '',
    terminate: async () => undefined, completed: Promise.resolve({ code: 0, signal: null }),
  };
  return { descriptor, launch };
}

describe('reviewed Codex model launch identity', () => {
  it('requires a certified launch with the exact reviewed descriptor', () => {
    const { descriptor, launch } = identity();
    expect(isReviewedCodexModelLaunch('codex', descriptor, launch)).toBe(true);
  });
  it.each(['claude', 'agy'] as AcpRunnerType[])('refuses another runner %s', runner => {
    const { descriptor, launch } = identity();
    expect(isReviewedCodexModelLaunch(runner, descriptor, launch)).toBe(false);
  });
  it.each([
    { id: 'codex-acp-lookalike' }, { sha256: 'c'.repeat(64) }, { executable: '/other/node' },
    { args: ['/other/index.js'] }, { args: [...identity().descriptor.args, '--extra'] },
    { version: { ...identity().descriptor.version, expected: '@agentclientprotocol/codex-acp 2.17.1' } },
    { version: { ...identity().descriptor.version, args: ['--version'] } },
    { companions: undefined }, { companions: [identity().descriptor.companions![0]] },
    { companions: [{ ...identity().descriptor.companions![0], sha256: 'c'.repeat(64) }, identity().descriptor.companions![1]] },
  ])('refuses a different or incomplete descriptor', change => {
    const { descriptor, launch } = identity();
    expect(isReviewedCodexModelLaunch('codex', { ...descriptor, ...change }, launch)).toBe(false);
  });
  it.each([
    { verifiedBy: 'claimed' }, { isolation: 'none' }, { evidence: { plan: 'unit-fixture', probeExecuted: true } },
    { executable: { ...identity().launch.executable, version: '@agentclientprotocol/codex-acp 2.17.1' } },
    { executable: { ...identity().launch.executable, sha256: 'c'.repeat(64) } },
    { command: { ...identity().launch.command, args: ['/other/index.js'] } },
    { command: { ...identity().launch.command, path: '/other/node' } },
  ])('refuses unverified or mismatched actual launch evidence', change => {
    const { descriptor, launch } = identity();
    // Deliberately corrupt a complete fixture to exercise the runtime evidence boundary.
    for (const [key, value] of Object.entries(change)) Object.defineProperty(launch, key, { value });
    expect(isReviewedCodexModelLaunch('codex', descriptor, launch)).toBe(false);
  });
});

function snapshot() {
  return { sessionId: 's', models: { currentModelId: 'requested[medium]', availableModels: [{ modelId: 'requested[medium]' }] },
    configOptions: [
      { id: 'model', category: 'model', type: 'select', currentValue: 'requested', options: [{ value: 'requested' }] },
      { id: 'reasoning_effort', type: 'select', currentValue: 'medium', options: [{ value: 'medium' }] },
    ], modes: { currentModeId: 'agent', availableModes: [{ id: 'plan' }] } };
}
function open(options: { trusted?: boolean; protocol?: number; role?: SwarmWorkerRole; reply?: unknown } = {}) {
  const runner = new AcpRunner();
  const request = vi.spyOn(runner, 'request')
    .mockResolvedValueOnce({ protocolVersion: options.protocol ?? 1,
      agentInfo: { name: 'codex-acp', version: '2.17.0' }, reviewedCodexModel: true })
    .mockResolvedValueOnce(snapshot());
  if (options.role) request.mockResolvedValueOnce({});
  request.mockResolvedValue(options.reply);
  const runtime = new AcpAgentRuntime();
  return { calls: request.mock.calls, result: runtime['createSession'](runner, '/workspace', {
    model: 'requested', requireModelConfirmation: true, reviewedCodexModel: options.trusted, swarmRole: options.role,
  }) };
}

describe('runtime model confirmation wiring', () => {
  it('passes the internal launch decision into session confirmation', async () => {
    const { calls, result } = open({ trusted: true });
    await expect(result).resolves.toMatchObject({ sessionId: 's', modelObservation: {
      requestedModel: 'requested', reportedModel: 'requested[medium]', nativeSessionId: 's',
      adapter: 'reviewed-codex-composite', confirmationMethod: 'session-state',
    } });
    expect(calls.map(([method]) => method)).toEqual(['initialize', 'session/new']);
  });
  it('does not trust peer claims of reviewed identity', async () => {
    await expect(open().result).rejects.toThrow('confirm the required model');
  });
  it('keeps protocol version negotiation strict', async () => {
    const { calls, result } = open({ trusted: true, protocol: 2 });
    await expect(result).rejects.toThrow();
    expect(calls.map(([method]) => method)).toEqual(['initialize']);
  });
  it('applies verifier read-only mode before fresh model confirmation', async () => {
    const { calls, result } = open({ trusted: true, role: 'verifier', reply: snapshot() });
    await result;
    expect(calls.map(([method]) => method)).toEqual(['initialize', 'session/new', 'session/set_mode', 'session/set_config_option']);
    await expect(open({ trusted: true, role: 'verifier', reply: { configOptions: snapshot().configOptions } }).result).rejects.toThrow();
  });
});
