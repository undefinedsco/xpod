import * as path from 'node:path';
import * as fs from 'node:fs';
import { once } from 'node:events';
import { afterAll, describe, it, expect } from 'vitest';
import { AcpRunner } from '../../src/api/chatkit/runtime/AcpRunner';
import { AcpAgentRuntime } from '../../src/api/chatkit/runtime/AcpAgentRuntime';
import { sanitizeRuntimeEnv } from '../../src/runtime/safe-env';
import type { AgentRuntimeEvent } from '../../src/api/runs/AgentRuntimeTypes';

const fixtures = path.join(process.cwd(), 'tests/fixtures');
const testDataDir = path.join(process.cwd(), '.test-data/acp-e1-transport-bounds/tmp');
const workspaceRef = `file://localhost${process.cwd()}`;
const isPosix = process.platform !== 'win32';

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForDead(pid: number, timeoutMs = 5_000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (!pidAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return !pidAlive(pid);
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('waitFor timed out');
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function fixtureEnv(): Record<string, string | undefined> {
  return sanitizeRuntimeEnv(process.env) as Record<string, string | undefined>;
}

function runtimeConfig(fixture: string, extraArgs: string[] = [], overrides: Record<string, unknown> = {}) {
  return {
    workspace: workspaceRef,
    idleMs: 10_000,
    runner: {
      type: 'codex' as const,
      protocol: 'acp' as const,
      argv: [ 'node', path.join(fixtures, fixture), ...extraArgs ],
    },
    agentConfig: {
      id: 'agent-test',
      displayName: 'Agent Test',
      systemPrompt: '',
      executorType: 'codex' as const,
      model: 'linx',
      mcpServers: {},
      skills: [],
      enabled: true,
    },
    aiConnection: {
      baseUrl: 'http://127.0.0.1:3000/v1',
      apiKey: 'gateway-key',
      model: 'linx',
    },
    ...overrides,
  };
}

async function collect(runtime: AcpAgentRuntime, input: {
  threadId: string;
  prompt: string;
  config: Record<string, unknown>;
}): Promise<AgentRuntimeEvent[]> {
  const events: AgentRuntimeEvent[] = [];
  for await (const event of runtime.run(input as any)) {
    events.push(event);
  }
  return events;
}

describe('ACP transport bounds', () => {
  afterAll(() => {
    fs.rmSync(path.join(process.cwd(), '.test-data/acp-e1-transport-bounds/tmp'), { recursive: true, force: true });
  });

  it('drains the last split response after the ACP process has exited', async () => {
    const runner = new AcpRunner();
    runner.start({
      command: process.execPath,
      args: [path.join(fixtures, 'acp-bounds-agent.js'), 'drain-after-exit'],
      cwd: process.cwd(),
      env: fixtureEnv(),
    });
    const closed = once(runner, 'exit');
    try {
      await expect(runner.request('fixture/final')).resolves.toEqual({ drained: true });
      await expect(closed).resolves.toEqual([0, undefined]);
      expect(runner.isRunning()).toBe(false);
    } finally {
      await runner.shutdown();
    }
  });

  it.skipIf(!isPosix)('closes a stuck ACP pipe and reaps the tool process', async () => {
    fs.mkdirSync(testDataDir, { recursive: true });
    const pidFile = path.join(testDataDir, 'linger-after-exit.pid');
    const runner = new AcpRunner();
    runner.start({
      command: process.execPath,
      args: [path.join(fixtures, 'acp-bounds-agent.js'), 'linger-after-exit', pidFile],
      cwd: process.cwd(),
      env: fixtureEnv(),
    });
    const closed = once(runner, 'exit');
    try {
      await expect(runner.request('fixture/final')).rejects.toThrow('exited before response');
      await expect(closed).resolves.toEqual([0, undefined]);
      const pid = Number(fs.readFileSync(pidFile, 'utf8'));
      expect(await waitForDead(pid)).toBe(true);
    } finally {
      await runner.shutdown();
    }
  });

  it('aborts an oversized unterminated stdout frame without emitting its bytes', async () => {
    const pidFile = path.join(testDataDir, 'oversized-stdout.pid');
    fs.mkdirSync(testDataDir, { recursive: true });
    fs.rmSync(pidFile, { force: true });

    const runner = new AcpRunner();
    const stdout: string[] = [];
    const stderr: string[] = [];
    const transportErrors: string[] = [];
    runner.on('stdout', (line: string) => stdout.push(line));
    runner.on('stderr', (line: string) => stderr.push(line));
    runner.on('transportError', (message: string) => transportErrors.push(message));

    runner.start({
      command: 'node',
      args: [ path.join(fixtures, 'acp-bounds-agent.js'), 'oversized-stdout', pidFile ],
      cwd: process.cwd(),
      env: fixtureEnv(),
      stdoutFrameLimitBytes: 512,
    });

    await runner.request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'xpod', version: 'test' } });
    const session = await runner.request<{ sessionId: string }>('session/new', { cwd: process.cwd(), mcpServers: [] });
    await runner.request('session/prompt', {
      sessionId: session.sessionId,
      prompt: [ { type: 'text', text: 'hello' } ],
    }).catch(() => undefined);

    await waitFor(() => transportErrors.length > 0);
    expect(transportErrors).toHaveLength(1);
    expect(transportErrors[0]).toMatch(/stdout frame exceeded 512 bytes/);
    expect(transportErrors[0]).not.toContain('xxxx');
    expect(stdout).toHaveLength(0);
    expect(stderr.join('')).not.toContain('xxxx');
    expect(runner.isRunning()).toBe(false);

    await runner.shutdown(500);
    await waitFor(() => fs.existsSync(pidFile));
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    expect(await waitForDead(pid)).toBe(true);
  }, 20_000);

  it('bounds pending client requests instead of growing the map forever', async () => {
    const runner = new AcpRunner();
    const transportErrors: string[] = [];
    runner.on('transportError', (message: string) => transportErrors.push(message));

    runner.start({
      command: 'node',
      args: [ path.join(fixtures, 'acp-bounds-agent.js'), 'pending-forever' ],
      cwd: process.cwd(),
      env: fixtureEnv(),
      maxPendingRequests: 2,
    });

    await runner.request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'xpod', version: 'test' } });
    const pending = [
      runner.request('session/prompt', { sessionId: 'sess_1', prompt: [] }),
      runner.request('session/prompt', { sessionId: 'sess_1', prompt: [] }),
      runner.request('session/prompt', { sessionId: 'sess_1', prompt: [] }),
    ];
    const results = await Promise.allSettled(pending);

    expect(results.every((result) => result.status === 'rejected')).toBe(true);
    await waitFor(() => transportErrors.length > 0);
    expect(transportErrors).toHaveLength(1);
    expect(transportErrors[0]).toMatch(/pending request limit \(2\) exceeded/);
    expect(runner.isRunning()).toBe(false);
    await runner.shutdown(500);
  }, 20_000);

  it('bounds a single oversized outgoing frame without echoing its payload', async () => {
    const runner = new AcpRunner();
    const transportErrors: string[] = [];
    runner.on('transportError', (message: string) => transportErrors.push(message));

    runner.start({
      command: 'node',
      args: [ path.join(fixtures, 'acp-bounds-agent.js'), 'ignore-stdin' ],
      cwd: process.cwd(),
      env: fixtureEnv(),
      maxOutgoingBufferedBytes: 128,
    });

    await runner.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'xpod', version: 'test' },
      padding: 'z'.repeat(512),
    }).catch(() => undefined);

    await waitFor(() => transportErrors.length > 0);
    expect(transportErrors[0]).toMatch(/frame exceeded 128 bytes/);
    expect(transportErrors[0]).not.toContain('zzzz');
    await runner.shutdown(500);
  }, 20_000);

  it('bounds queued outgoing writes when the child does not consume stdin', async () => {
    const runner = new AcpRunner();
    const transportErrors: string[] = [];
    runner.on('transportError', (message: string) => transportErrors.push(message));

    runner.start({
      command: 'node',
      args: [ path.join(fixtures, 'acp-bounds-agent.js'), 'ignore-stdin' ],
      cwd: process.cwd(),
      env: fixtureEnv(),
      maxOutgoingBufferedBytes: 16 * 1024,
    });

    for (let index = 0; index < 256; index += 1) {
      try {
        runner.notify('fixture/progress', { index, padding: 'q'.repeat(4 * 1024) });
      } catch {
        // Once the bound trips, the runner refuses further writes.
        break;
      }
    }

    await waitFor(() => transportErrors.length > 0);
    expect(transportErrors).toHaveLength(1);
    expect(transportErrors[0]).toMatch(/stdin write buffer exceeded 16384 bytes/);
    expect(transportErrors[0]).not.toContain('qqqq');
    await runner.shutdown(500);
  }, 20_000);

  it('never emits raw non-protocol stdout, only one fixed redacted marker', async () => {
    const runner = new AcpRunner();
    const stdout: string[] = [];
    const stderr: string[] = [];
    runner.on('stdout', (line: string) => stdout.push(line));
    runner.on('stderr', (line: string) => stderr.push(line));

    runner.start({
      command: 'node',
      args: [ path.join(fixtures, 'acp-bounds-agent.js'), 'non-protocol-stdout' ],
      cwd: process.cwd(),
      env: fixtureEnv(),
    });

    const initialized = await runner.request<{ protocolVersion: number }>('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'xpod', version: 'test' },
    });
    expect(initialized.protocolVersion).toBe(1);
    const session = await runner.request<{ sessionId: string }>('session/new', { cwd: process.cwd(), mcpServers: [] });
    const result = await runner.request<{ stopReason: string }>('session/prompt', {
      sessionId: session.sessionId,
      prompt: [ { type: 'text', text: 'hello' } ],
    });
    expect(result.stopReason).toBe('end_turn');
    await runner.shutdown(500);

    const captured = stderr.join('');
    // Boolean assertions keep fixture secrets out of failure diagnostics.
    expect(stdout).toHaveLength(0);
    expect(captured.includes('sk-fixture-stdout-should-not-leak')).toBe(false);
    expect(captured.includes('fixture-stdout-token-should-not-leak')).toBe(false);
    expect(captured.includes('plain agent log line')).toBe(false);
    expect(captured.includes('[acp stdout omitted: non-protocol output]')).toBe(true);
    expect(captured.split('[acp stdout omitted: non-protocol output]')).toHaveLength(2);
  }, 20_000);

  it('preserves legacy default env merging and an ordered request/reply exchange', async () => {
    const runner = new AcpRunner();
    const previousHostSentinel = process.env.XPOD_ACP_HOST_SENTINEL;
    process.env.XPOD_ACP_HOST_SENTINEL = 'host-sentinel-value';
    try {
      runner.start({
        command: 'node',
        args: [ path.join(fixtures, 'acp-bounds-agent.js'), 'request-order' ],
        cwd: process.cwd(),
        // No envMode: the historic merge-with-host-allowlist behavior applies.
        env: {
          XPOD_ACP_ENV_PROBE: 'fixture-default',
        },
      });

      const initialized = await runner.request<{
        serverInfo: { env: Record<string, string | null> };
      }>('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'xpod', version: 'test' } });
      expect(initialized.serverInfo.env.XPOD_ACP_ENV_PROBE).toBe('fixture-default');
      // Default mode still merges the host allowlist for legacy callers.
      expect(initialized.serverInfo.env.XPOD_ACP_HOST_SENTINEL).toBe('host-sentinel-value');

      const seen: Array<string | number> = [];
      runner.on('request', (request) => {
        seen.push(request.id);
        request.respond({ echoed: request.id });
      });

      const session = await runner.request<{ sessionId: string }>('session/new', { cwd: process.cwd(), mcpServers: [] });
      const result = await runner.request<{ stopReason: string }>('session/prompt', {
        sessionId: session.sessionId,
        prompt: [ { type: 'text', text: 'hello' } ],
      });
      expect(result.stopReason).toBe('end_turn');
      await runner.shutdown(500);

      expect(seen).toEqual([ 41, 42 ]);
    } finally {
      if (previousHostSentinel === undefined) {
        delete process.env.XPOD_ACP_HOST_SENTINEL;
      } else {
        process.env.XPOD_ACP_HOST_SENTINEL = previousHostSentinel;
      }
    }
  }, 20_000);

  it('uses exactly the supplied environment in opt-in exact mode', async () => {
    const runner = new AcpRunner();
    const previousHostSentinel = process.env.XPOD_ACP_HOST_SENTINEL;
    const previousForceColor = process.env.FORCE_COLOR;
    process.env.XPOD_ACP_HOST_SENTINEL = 'host-must-not-leak';
    process.env.FORCE_COLOR = 'host-force-color';
    try {
      runner.start({
        // Absolute executable: exact mode intentionally has no inherited PATH.
        command: process.execPath,
        args: [ path.join(fixtures, 'acp-bounds-agent.js'), 'env' ],
        cwd: process.cwd(),
        envMode: 'exact',
        env: {
          XPOD_ACP_ENV_PROBE: 'fixture-exact',
          FORCE_COLOR: '7',
        },
      });

      const initialized = await runner.request<{
        serverInfo: { env: Record<string, string | null> };
      }>('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'xpod', version: 'test' } });
      expect(initialized.serverInfo.env.XPOD_ACP_ENV_PROBE).toBe('fixture-exact');
      // The explicitly supplied value wins; the host value is not merged.
      expect(initialized.serverInfo.env.FORCE_COLOR).toBe('7');
      // Absent from the supplied env, so it must stay absent.
      expect(initialized.serverInfo.env.XPOD_ACP_HOST_SENTINEL).toBeNull();
      await runner.shutdown(500);
    } finally {
      if (previousHostSentinel === undefined) {
        delete process.env.XPOD_ACP_HOST_SENTINEL;
      } else {
        process.env.XPOD_ACP_HOST_SENTINEL = previousHostSentinel;
      }
      if (previousForceColor === undefined) {
        delete process.env.FORCE_COLOR;
      } else {
        process.env.FORCE_COLOR = previousForceColor;
      }
    }
  }, 20_000);

  it.skipIf(!isPosix)('interrupts an overwhelmed turn with one non-secret diagnostic and reaps its group', async () => {
    const pidFile = path.join(testDataDir, 'burst.json');
    fs.mkdirSync(testDataDir, { recursive: true });
    fs.rmSync(pidFile, { force: true });

    const runtime = new AcpAgentRuntime({
      maxBufferedEvents: 8,
      maxBufferedEventBytes: 4 * 1024 * 1024,
      shutdownGraceMs: 500,
    });
    const started = Date.now();
    // Slow consumer: pause between events while the fixture emits a burst.
    const events: AgentRuntimeEvent[] = [];
    for await (const event of runtime.run({
      threadId: 'thread-burst-slow-consumer',
      prompt: 'hello',
      config: runtimeConfig('acp-bounds-agent.js', [ 'burst', pidFile ]),
    } as any)) {
      events.push(event);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    const errors = events.filter((event) => event.type === 'error').map((event) => (event as any).message as string);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/ACP event buffer limit exceeded/);
    expect(errors[0]).toMatch(/process group was killed/);
    expect(errors[0]).not.toContain('burst-payload');
    expect(Date.now() - started).toBeLessThan(10_000);

    const text = events.filter((event) => event.type === 'text').map((event) => (event as any).text).join('');
    // The backlog was dropped; the whole 128-chunk burst cannot have survived.
    expect(text.length).toBeLessThan(100_000);

    await waitFor(() => {
      if (!fs.existsSync(pidFile)) return false;
      return fs.readFileSync(pidFile, 'utf8').startsWith('{');
    });
    const { rootPid, childPid } = JSON.parse(fs.readFileSync(pidFile, 'utf8')) as {
      rootPid: number;
      childPid: number;
    };
    expect(await waitForDead(rootPid)).toBe(true);
    expect(await waitForDead(childPid)).toBe(true);
  }, 20_000);

  it.skipIf(!isPosix)('bounds buffered event bytes, not only event count, for a slow consumer', async () => {
    const pidFile = path.join(testDataDir, 'burst-bytes.json');
    fs.mkdirSync(testDataDir, { recursive: true });
    fs.rmSync(pidFile, { force: true });

    const runtime = new AcpAgentRuntime({
      maxBufferedEvents: 1_024,
      maxBufferedEventBytes: 16 * 1024,
      shutdownGraceMs: 500,
    });
    const events: AgentRuntimeEvent[] = [];
    for await (const event of runtime.run({
      threadId: 'thread-burst-slow-consumer-bytes',
      prompt: 'hello',
      config: runtimeConfig('acp-bounds-agent.js', [ 'burst', pidFile ]),
    } as any)) {
      events.push(event);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    const errors = events.filter((event) => event.type === 'error').map((event) => (event as any).message as string);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/ACP event buffer limit exceeded/);
    expect(errors[0]).not.toContain('burst-payload');

    await waitFor(() => {
      if (!fs.existsSync(pidFile)) return false;
      return fs.readFileSync(pidFile, 'utf8').startsWith('{');
    });
    const { rootPid, childPid } = JSON.parse(fs.readFileSync(pidFile, 'utf8')) as {
      rootPid: number;
      childPid: number;
    };
    expect(await waitForDead(rootPid)).toBe(true);
    expect(await waitForDead(childPid)).toBe(true);
  }, 20_000);

  it('interrupts a turn on an oversized stdout frame and reaps its group', async () => {
    const pidFile = path.join(testDataDir, 'runtime-oversized-stdout.pid');
    fs.mkdirSync(testDataDir, { recursive: true });
    fs.rmSync(pidFile, { force: true });

    const runtime = new AcpAgentRuntime({ stdoutFrameLimitBytes: 512, shutdownGraceMs: 500 });
    const events = await collect(runtime, {
      threadId: 'thread-runtime-oversized-stdout',
      prompt: 'hello',
      config: runtimeConfig('acp-bounds-agent.js', [ 'oversized-stdout', pidFile ]),
    });

    const errors = events.filter((event) => event.type === 'error').map((event) => (event as any).message as string);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/ACP transport interrupted/);
    expect(errors[0]).toMatch(/stdout frame exceeded 512 bytes/);
    expect(errors[0]).toMatch(/process group killed/);
    expect(errors[0]).not.toContain('xxxx');

    await waitFor(() => fs.existsSync(pidFile));
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    expect(await waitForDead(pid)).toBe(true);
  }, 20_000);
});
