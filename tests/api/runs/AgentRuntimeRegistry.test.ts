import { describe, expect, it, vi } from 'vitest';
import { AgentRuntimeRegistry } from '../../../src/api/runs/AgentRuntimeRegistry';
import type {
  AgentRuntimeConfig, AgentRuntimeEvent, ExternalAgentRuntimeCapability,
} from '../../../src/api/runs/AgentRuntimeTypes';
import {
  REQUIRED_ACP_CAPABILITIES, parseRunnerReference, taskExecutorReasonForLaunchBlock,
} from '../../../src/api/runs/AgentRuntimeTypes';
import type { RunExecutionBackend, RunExecutionInput } from '../../../src/api/runs/RunExecutionBackend';

function backend(text: string) {
  return { start: vi.fn(async function* (): AsyncIterable<AgentRuntimeEvent> {
    yield { type: 'text', text };
  }) } satisfies RunExecutionBackend;
}

async function run(registry: AgentRuntimeRegistry, runner: AgentRuntimeConfig['runner']) {
  const input: RunExecutionInput = {
    runId: 'run-1',
    threadId: 'thread-1',
    prompt: 'hello',
    conversation: [],
    config: { workspace: 'https://pod.example.test/user/work/', runner },
  };
  const output: AgentRuntimeEvent[] = [];
  for await (const event of registry.start(input)) output.push(event);
  return output;
}

describe('AgentRuntimeRegistry', () => {
  it('dispatches a negotiated Claude ACP selection to Claude and keeps legacy Pi selections on Pi', async () => {
    const pi = backend('pi');
    const external = backend('external');
    const registry = new AgentRuntimeRegistry(pi, [{
      id: 'claude', backend: external, capability: negotiatedClaudeCapability(),
    }]);
    await expect(run(registry, { protocol: 'acp', type: 'claude' }))
      .resolves.toEqual([{ type: 'text', text: 'external' }]);
    await expect(run(registry, { protocol: 'pi', type: 'codex' }))
      .resolves.toEqual([{ type: 'text', text: 'pi' }]);
    expect(external.start).toHaveBeenCalledTimes(1);
    expect(pi.start).toHaveBeenCalledTimes(1);
  });

  it('refuses an unreviewed Claude ACP registration without invoking any runtime', async () => {
    const pi = backend('pi');
    const external = backend('external');
    // No trusted declaration was negotiated for this registration: Claude must
    // fail closed instead of launching on registration alone.
    const unreviewed = new AgentRuntimeRegistry(pi, [{ id: 'claude', backend: external }]);
    await expect(run(unreviewed, { protocol: 'acp', type: 'claude' })).resolves.toEqual([
      { type: 'error', message: 'The selected executor has not been verified for ACP support' },
    ]);
    // Installed but never probed is equally unadmitted.
    const unprobed = new AgentRuntimeRegistry(pi, [{
      id: 'claude',
      backend: external,
      capability: declaration({
        id: 'claude', status: 'installed',
        lifecycle: { installed: true, probed: false, authenticated: 'unknown', verified: false },
      }),
    }]);
    await expect(run(unprobed, { protocol: 'acp', type: 'claude' })).resolves.toEqual([
      { type: 'error', message: 'The selected executor has not been verified for ACP support' },
    ]);
    expect(pi.start).not.toHaveBeenCalled();
    expect(external.start).not.toHaveBeenCalled();
  });

  it('refuses pi:claude instead of falling through to Pi while acp:claude stays selectable', async () => {
    const pi = backend('pi');
    const external = backend('external');
    const registry = new AgentRuntimeRegistry(pi, [{
      id: 'claude', backend: external, capability: negotiatedClaudeCapability(),
    }]);
    await expect(run(registry, { protocol: 'pi', type: 'claude' })).resolves.toEqual([
      { type: 'error', message: 'The selected executor requires ACP' },
    ]);
    expect(pi.start).not.toHaveBeenCalled();
    expect(external.start).not.toHaveBeenCalled();
  });

  it('rejects an unavailable external selection before invoking any other runtime', async () => {
    const pi = backend('pi');
    const external = backend('external');
    const registry = new AgentRuntimeRegistry(pi, [{ id: 'claude', backend: external }]);
    await expect(run(registry, { protocol: 'acp', type: 'codex' }))
      .resolves.toEqual([{ type: 'error', message: 'The selected execution runtime is unavailable' }]);
    expect(pi.start).not.toHaveBeenCalled();
    expect(external.start).not.toHaveBeenCalled();
  });
});

describe('runner reference parsing', () => {
  it('treats Claude as ACP-only and preserves legacy Pi references', () => {
    // A negotiated Claude executor is reachable only through acp:claude.
    expect(parseRunnerReference('pi:claude')).toBeUndefined();
    expect(parseRunnerReference('acp:claude')).toEqual({ protocol: 'acp', type: 'claude' });
    // Legacy Pi (and unrelated ACP) references are unchanged.
    expect(parseRunnerReference('pi:codex')).toEqual({ protocol: 'pi', type: 'codex' });
    expect(parseRunnerReference('acp:codex')).toEqual({ protocol: 'acp', type: 'codex' });
    expect(parseRunnerReference('pi:codebuddy')).toEqual({ protocol: 'pi', type: 'codebuddy' });
    expect(parseRunnerReference('pi')).toEqual({ protocol: 'pi', type: 'pi' });
    expect(parseRunnerReference('pi:pi')).toEqual({ protocol: 'pi', type: 'pi' });
    expect(parseRunnerReference('acp:agy')).toEqual({ protocol: 'acp', type: 'agy' });
    expect(parseRunnerReference('pi:agy')).toBeUndefined();
  });
});

const declaration = (overrides: Partial<ExternalAgentRuntimeCapability> & Pick<ExternalAgentRuntimeCapability, 'id'>): ExternalAgentRuntimeCapability => ({
  protocol: 'acp', argv: [], executable: { id: `${overrides.id}-acp`, path: '/opt/executor/bin/executor', version: '1.0.0' },
  status: 'unavailable',
  lifecycle: { installed: true, probed: false, authenticated: 'unknown', verified: false },
  capabilities: [], missingCapabilities: [ ...REQUIRED_ACP_CAPABILITIES ], unsupportedCapabilities: [],
  ...overrides,
});

/** The declaration `probeClaudeAcpCapability` returns after a successful handshake. */
function negotiatedClaudeCapability(): ExternalAgentRuntimeCapability {
  return declaration({
    id: 'claude',
    status: 'available',
    executable: { id: 'claude-acp', path: '/opt/claude/bin/claude-agent-acp', version: '1.0.0' },
    lifecycle: { installed: true, probed: true, authenticated: 'unknown', verified: false },
    capabilities: [ ...REQUIRED_ACP_CAPABILITIES, 'acp.session_load' ],
    missingCapabilities: [],
  });
}

function statuses(...capabilities: ExternalAgentRuntimeCapability[]) {
  return new AgentRuntimeRegistry(backend('pi'), capabilities.map(capability => ({
    id: capability.id, capability, backend: backend(capability.id),
  }))).taskExecutorStatuses();
}

describe('task executor status reason projection', () => {
  it('keeps a probed executor out of the selectable catalog when a required ACP capability is missing', async () => {
    const pi = backend('pi');
    const external = backend('external');
    const registry = new AgentRuntimeRegistry(pi, [{
      id: 'claude',
      backend: external,
      capability: {
        ...negotiatedClaudeCapability(),
        capabilities: ['acp.initialize', 'acp.prompt', 'acp.session_load'],
        missingCapabilities: ['acp.cancel'],
      },
    }]);

    expect(registry.hasProbedRuntime('claude')).toBe(false);
    expect(registry.taskExecutorStatuses()).toEqual([{
      runner: 'acp:claude', label: 'Claude Code', version: '1.0.0',
      installed: true, probed: true, availability: 'unavailable',
      authenticated: 'unknown', verified: false, quota: null,
      reason: { code: 'capability-missing' },
    }]);
    await expect(run(registry, { protocol: 'acp', type: 'claude' })).resolves.toMatchObject([{ type: 'error' }]);
    expect(external.start).not.toHaveBeenCalled();
    expect(pi.start).not.toHaveBeenCalled();
  });

  it('projects an inconclusive result when a sandboxed version probe fails', () => {
    expect(taskExecutorReasonForLaunchBlock('version-probe-failed')).toBe('probe-inconclusive');
    expect(taskExecutorReasonForLaunchBlock('version-mismatch')).toBe('upgrade-required');
    expect(taskExecutorReasonForLaunchBlock('sandbox-unavailable')).toBe('isolation-failed');
    expect(taskExecutorReasonForLaunchBlock('probe-failed')).toBe('isolation-failed');
    expect(taskExecutorReasonForLaunchBlock('identity-mismatch')).toBe('review-missing');
    expect(taskExecutorReasonForLaunchBlock('invalid-executable')).toBe('review-missing');
  });

  it('projects an explicit missing-capability cause for an installed but outdated CLI', () => {
    const [ agy ] = statuses(declaration({
      id: 'agy', status: 'update-required',
      reasonCode: 'capability-missing',
      reason: 'Installed AGY does not expose `agy acp`; update AGY (/opt/agy/bin/agy, stderr: boom)',
    }));
    expect(agy).toMatchObject({
      runner: 'acp:agy', installed: true, probed: false, availability: 'update-required',
      authenticated: 'unknown', verified: false, quota: null, reason: { code: 'capability-missing' },
    });
  });

  it('projects an explicit isolation failure and never leaks probe text, paths or commands', () => {
    const raw = 'Claude ACP launch blocked (sandbox-unavailable) /Users/me/secret/claude stderr: TOKEN=abc';
    const [ claude ] = statuses(declaration({
      id: 'claude', status: 'unavailable', reasonCode: 'isolation-failed',
      executable: null, lifecycle: { installed: false, probed: false, authenticated: 'unknown', verified: false },
      reason: raw,
    }));
    expect(claude.reason).toEqual({ code: 'isolation-failed' });
    expect(JSON.stringify(claude)).not.toContain('/Users/me/secret');
    expect(JSON.stringify(claude)).not.toContain('TOKEN');
    expect(JSON.stringify(claude)).not.toContain('stderr');
    expect(claude.verified).toBe(false);
    expect(claude.quota).toBeNull();
  });

  it('stays silent when no cause was actually proven, and reports a missing executable honestly', () => {
    const [ claude, agy ] = statuses(
      declaration({ id: 'claude', status: 'unavailable' }),
      declaration({ id: 'agy', status: 'unavailable', executable: null,
        lifecycle: { installed: false, probed: false, authenticated: 'unknown', verified: false } }),
    );
    // Unavailable with no observed cause: no guessed isolation/auth/scope reason.
    expect(claude.reason).toBeUndefined();
    expect(agy.reason).toEqual({ code: 'not-installed' });
  });

  it('projects an unconfirmed probe neutrally instead of inventing a cause', () => {
    const [ agy, claude ] = statuses(
      declaration({ id: 'agy', status: 'unavailable', reasonCode: 'probe-inconclusive',
        reason: 'AGY `acp --help` probe timed out at /opt/agy/bin/agy' }),
      declaration({ id: 'claude', status: 'unavailable', reasonCode: 'probe-inconclusive',
        reason: 'ACP initialize handshake timed out' }),
    );
    expect(agy.reason).toEqual({ code: 'probe-inconclusive' });
    expect(claude.reason).toEqual({ code: 'probe-inconclusive' });
    for (const status of [ agy, claude ]) {
      expect(status).toMatchObject({ installed: true, probed: false, verified: false, quota: null, authenticated: 'unknown' });
      expect(JSON.stringify(status)).not.toContain('/opt/agy');
      expect(JSON.stringify(status)).not.toContain('timed out');
    }
  });

  it('does not infer a cause from availability alone', () => {
    // update-required without an explicit classification is not proof of a
    // missing capability, and unavailable is not proof of an isolation failure.
    const [ outdated, unavailable ] = statuses(
      declaration({ id: 'agy', status: 'update-required' }),
      declaration({ id: 'claude', status: 'unavailable' }),
    );
    expect(outdated.reason).toBeUndefined();
    expect(unavailable.reason).toBeUndefined();
  });

  it('never adds a reason to a selectable or verified executor, and does not infer authentication', () => {
    const [ available ] = statuses(declaration({
      id: 'agy', status: 'available', reasonCode: 'upgrade-required',
      lifecycle: { installed: true, probed: true, authenticated: 'unknown', verified: false },
      capabilities: [ ...REQUIRED_ACP_CAPABILITIES ], missingCapabilities: [],
      reason: 'stale reason text',
    }));
    expect(available.reason).toBeUndefined();
    expect(available).toMatchObject({ probed: true, availability: 'unverified', authenticated: 'unknown', verified: false });
  });
});
