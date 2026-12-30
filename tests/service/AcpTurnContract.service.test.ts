import * as path from 'node:path';
import * as fs from 'node:fs';
import { afterAll, describe, it, expect, vi } from 'vitest';
import { AcpRunner } from '../../src/api/chatkit/runtime/AcpRunner';
import { AcpAgentRuntime, OWNER_PERMISSION_WAIT_MS, type AcpPermissionBridge, type AcpPermissionRequest } from '../../src/api/chatkit/runtime/AcpAgentRuntime';
import { sanitizeRuntimeEnv } from '../../src/runtime/safe-env';
import type { AgentRuntimeEvent } from '../../src/api/runs/AgentRuntimeTypes';
import { AgentProcessSupervisor, type AgentProcessPolicy } from '../../src/api/runs/AgentProcessSupervisor';
import { ExternalAgentSessionStore } from '../../src/api/runs/ExternalAgentSessionStore';
import { createReviewedAcpInstallation } from '../../src/api/runs/createReviewedAcpInstallation';
import type { RunExecutionBackend, RunExecutionInput } from '../../src/api/runs/RunExecutionBackend';
import { launchFixture, reviewedClaudeFixture } from '../helpers/fixtureAcpLaunch';
import { createSqliteRuntime } from '../../packages/xpod-afs/src/sqlite/SqliteRuntime';

const fixtures = path.join(process.cwd(), 'tests/fixtures');
const workspaceRef = `file://localhost${process.cwd()}`;
const testDataDir = path.join(process.cwd(), '.test-data/acp-e1-followup/turn-contract');
const isPosix = process.platform !== 'win32';
const nativeLoginRequired = 'ACP request failed (code=-32000). The executor requires sign-in. '
  + 'Use the official client on the execution device before starting another run.';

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

type RunEvent = AgentRuntimeEvent;

function runnerConfig(fixture: string, extraArgs: string[] = [], overrides: Record<string, unknown> = {}) {
  return {
    workspace: workspaceRef,
    idleMs: 2_000,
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

function supervisedPolicy({ workdir }: { workdir: string }) {
  const sessionDir = path.join(testDataDir, 'native-session');
  return {
    descriptor: {
      id: 'acp-echo-fixture',
      executable: process.execPath,
      sha256: '0'.repeat(64),
      version: { args: [ '--version' ], expected: process.version },
      args: [ path.join(fixtures, 'acp-echo-agent.js') ],
    },
    workdir,
    sessionDir,
    bindings: { workspaceRoot: workdir, sessionRoot: testDataDir },
    env: { HOME: sessionDir },
  };
}


async function collect(runtime: AcpAgentRuntime, input: {
  threadId: string;
  prompt: string;
  config: Record<string, unknown>;
  signal?: AbortSignal;
}): Promise<RunEvent[]> {
  const events: RunEvent[] = [];
  for await (const event of runtime.run(input as any)) {
    events.push(event);
  }
  return events;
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

describe('ACP turn and permission contract', () => {
  afterAll(() => {
    fs.rmSync(testDataDir, { recursive: true, force: true });
  });

  it('reports a real supervisor block before starting the requested legacy command', async () => {
    const resolveLaunch = vi.fn(() => ({ policy: supervisedPolicy({ workdir: process.cwd() }) }));
    const supervisor = new AgentProcessSupervisor({
      capability: { supported: false, platform: process.platform, technology: 'none' },
    });
    const runtime = new AcpAgentRuntime({ supervised: { resolveLaunch, supervisor } });
    const events = await collect(runtime, {
      threadId: 'thread-blocked',
      prompt: 'must stay local',
      config: runnerConfig('acp-echo-agent.js'),
    });

    expect(events).toEqual([ { type: 'error', message: 'Supervised ACP launch blocked (unsupported-platform)' } ]);
    expect(resolveLaunch).toHaveBeenCalledOnce();
    expect(resolveLaunch).toHaveBeenCalledWith(expect.objectContaining({
      threadId: 'thread-blocked', runnerType: 'codex', workspace: workspaceRef,
    }));
  });

  it.skipIf(!isPosix).each([ false, true ])('uses and reaps supervisor pipes (protocol error: %s)', async (protocolError) => {
    const launch = vi.fn(launchFixture);
    const runtime = new AcpAgentRuntime({
      supervised: {
        resolveLaunch: () => {
          const policy = supervisedPolicy({ workdir: process.cwd() });
          if (protocolError) policy.descriptor.args.push('--protocol-error');
          return { policy };
        },
        supervisor: { launch },
      },
    });
    const events = await collect(runtime, {
      threadId: 'thread-supervised',
      prompt: 'hello',
      config: runnerConfig('does-not-exist.js', [], { aiConnection: undefined }),
    });

    expect(launch).toHaveBeenCalledTimes(1);
    const errors = events.filter((event) => event.type === 'error');
    const text = events.filter((event) => event.type === 'text').map((event) => event.text).join('');
    if (protocolError) {
      expect(errors).toEqual([ { type: 'error', message: nativeLoginRequired, failureReason: 'sign-in-required' } ]);
      expect(text).toBe('');
    } else {
      expect(errors).toEqual([]);
      expect(text).toBe('echo:hello');
    }
    const fixture = await launch.mock.results[0].value;
    expect(pidAlive(fixture.pid)).toBe(false);
  });

  it.skipIf(!isPosix)('reports a typed sign-in requirement before a native session exists', async () => {
    const policy = supervisedPolicy({ workdir: process.cwd() });
    policy.descriptor.args = [ '-e', [
      "const { createInterface } = require('node:readline');",
      "createInterface({ input: process.stdin }).on('line', (line) => {",
      '  const { id, method } = JSON.parse(line);',
      "  const reply = method === 'initialize' ? { result: { protocolVersion: 1 } }",
      "    : { error: { code: -32000, message: 'fixture-private-details' } };",
      "  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...reply }) + String.fromCharCode(10));",
      '});',
    ].join('\n') ];
    const runtime = new AcpAgentRuntime({
      supervised: { resolveLaunch: () => ({ policy }), supervisor: { launch: launchFixture } },
    });
    const events = await collect(runtime, {
      threadId: 'thread-sign-in', prompt: 'hello', config: runnerConfig('unused.js', [], { aiConnection: undefined }),
    });
    expect(events).toEqual([ { type: 'error', message: nativeLoginRequired, failureReason: 'sign-in-required' } ]);
  });

  it('rejects Run execution before launch when authorization does not return a native session', async () => {
    const launch = vi.fn(launchFixture);
    const backend: RunExecutionBackend = new AcpAgentRuntime({
      supervised: { resolveLaunch: () => ({ policy: supervisedPolicy({ workdir: process.cwd() }) }), supervisor: { launch } },
    });
    const events: RunEvent[] = [];
    for await (const event of backend.start({
      runId: 'unbound-run',
      threadId: 'unbound-thread',
      prompt: 'hello',
      conversation: [],
      config: runnerConfig('unused.js'),
    })) events.push(event);
    expect(launch).not.toHaveBeenCalled();
    expect(events).toEqual([{ type: 'error', message: 'ACP Run requires a supervised native session binding' }]);
  });

  it.skipIf(!isPosix)('reopens a reviewed installed adapter with the workspace-owned native session', async () => {
    fs.mkdirSync(testDataDir, { recursive: true });
    const root = fs.mkdtempSync(path.join(testDataDir, 'reviewed-'));
    const workdir = path.join(root, 'approved-workspace');
    fs.mkdirSync(workdir);
    const { reviewed, cli } = reviewedClaudeFixture(root);
    const scope = { webId: 'https://example.test/owner#me', podIri: 'https://example.test/pod/', deviceId: 'mini' };
    const context = { auth: { type: 'solid', webId: scope.webId, authorizedPodUrl: scope.podIri } };
    const workspace = new URL('work/', scope.podIri).href;
    const authorize = vi.fn(async (request: { workspace: string }) => request.workspace === workspace ? { workdir } : undefined);
    const launch = vi.fn((policy: AgentProcessPolicy) => launchFixture({ ...policy, env: { HOME: policy.sessionDir } }));
    const create = () => createReviewedAcpInstallation({
      storageRoot: path.join(root, 'private'), executors: [reviewed], resolveWorkspace: authorize,
      resolveContext: async () => context, supervisor: { launch },
    });
    let installed = await create();
    const confirmTurnCompleted = vi.fn();
    const turn = async (attempt: string, patch: Partial<RunExecutionInput> = {}) => {
      const events: RunEvent[] = [];
      for await (const event of installed.registry.start({
        runId: attempt, threadId: 'installed-thread', prompt: 'native', conversation: [], context,
        config: { workspace, runner: { type: 'claude', protocol: 'acp' } },
        localExecution: { scope, requestId: attempt, attemptId: attempt, confirmTurnCompleted }, ...patch,
      })) events.push(event);
      return events;
    };
    const text = (events: RunEvent[]) => events.filter(event => event.type === 'text').map(event => event.text).join('');
    try {
      expect(installed.registry.hasProbedRuntime('claude')).toBe(true);
      expect(await turn('unbound', { localExecution: undefined })).toMatchObject([{ type: 'error' }]);
      expect(authorize).not.toHaveBeenCalled();
      expect(await turn('denied', { config: { workspace: `${workspace}other/`, runner: { type: 'claude', protocol: 'acp' } } }))
        .toMatchObject([{ type: 'error' }]);
      const first = await turn('first');
      expect(text(first)).toBe('echo:native');
      expect(confirmTurnCompleted).toHaveBeenCalledOnce();
      const firstHome = launch.mock.calls.at(-1)![0].sessionDir;
      await installed.close?.();
      installed = await create();
      expect(text(await turn('second'))).toBe('loaded:native');
      expect(launch.mock.calls.at(-1)![0]).toMatchObject({
        workdir: fs.realpathSync(workdir), sessionDir: firstHome, descriptor: { args: [], companions: [cli] },
      });
      const count = launch.mock.calls.length;
      expect(await turn('first')).toMatchObject([{ type: 'error' }]);
      expect(launch.mock.calls).toHaveLength(count);
    } finally {
      await installed.close?.();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  it('asks the deployment to authorize the Run before performing worktree operations', async () => {
    const git = { assertGitRepo: vi.fn(), createWorktree: vi.fn() };
    const launch = vi.fn(launchFixture);
    const resolveLaunch = vi.fn(() => undefined);
    const runtime = new AcpAgentRuntime({ git, supervised: { resolveLaunch, supervisor: { launch } } });
    const context = { userId: 'fixture-user' };
    const worktree = { mode: 'create', branch: 'untrusted' } as const;
    const config = { ...runnerConfig('unused.js'), worktree };
    const events: RunEvent[] = [];
    for await (const event of runtime.start({
      runId: 'unbound-run', threadId: '../untrusted', prompt: 'hello', conversation: [], config, context,
    })) events.push(event);
    expect(resolveLaunch).toHaveBeenCalledWith(expect.objectContaining({
      runId: 'unbound-run', threadId: '../untrusted', workspace: workspaceRef, worktree, context,
    }));
    expect(git.assertGitRepo).not.toHaveBeenCalled();
    expect(git.createWorktree).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
    expect(events).toEqual([{ type: 'error', message: 'Supervised ACP launch requires an authorized workspace' }]);
  });

  it.skipIf(!isPosix)('only forwards deployment-approved session configuration for a supervised launch', async () => {
    const config = runnerConfig('unused.js');
    const runtime = new AcpAgentRuntime({
      supervised: {
        resolveLaunch: () => {
          const policy = supervisedPolicy({ workdir: process.cwd() });
          policy.descriptor.args = [path.join(fixtures, 'acp-config-agent.js')];
          return {
            policy,
            sessionConfig: { ...config.agentConfig, systemPrompt: 'approved prompt', permissionMode: 'bypassPermissions' },
          };
        },
        supervisor: { launch: launchFixture },
      },
    });
    const events = await collect(runtime, {
      threadId: 'thread-approved-config', prompt: 'hello', config: {
        ...config,
        agentConfig: { ...config.agentConfig, allowedTools: ['shell'], permissionMode: 'bypassPermissions' },
      },
    });
    const text = events.filter(event => event.type === 'text').map(event => event.text).join('');
    expect(JSON.parse(text)).toMatchObject({ systemPrompt: 'approved prompt', allowedTools: null, permissionMode: null });
  });

  it.skipIf(!isPosix).each([
    ['--loadable-session', 'loaded'],
    ['--resumable-session', 'resumed'],
  ])('restores the same agent-owned session in a fresh ACP process using %s', async (restoreFlag, prefix) => {
    fs.mkdirSync(testDataDir, { recursive: true });
    const directory = fs.mkdtempSync(path.join(testDataDir, 'native-session-'));
    const db = createSqliteRuntime().openDatabase(path.join(directory, 'bindings.sqlite'));
    const store = new ExternalAgentSessionStore(db, {
      webId: 'https://id.example.test/user#me', podIri: 'https://pod.example.test/user/',
      deviceId: 'mini', workspaceId: 'https://pod.example.test/user/work/',
      executorId: 'acp-fixture', conversationId: 'fixture-thread',
    });
    const run = async (attemptId: string, expectedPredecessor: string | null, restorable = true) => {
      const backend: RunExecutionBackend = new AcpAgentRuntime({
        supervised: {
          resolveLaunch: ({ runId }) => {
            if (runId !== attemptId) return undefined;
            const policy = supervisedPolicy({ workdir: process.cwd() });
            if (restorable) policy.descriptor.args.push(restoreFlag);
            return {
              policy: { ...policy, env: { HOME: directory } },
              nativeSession: { store, attempt: { attemptId, expectedPredecessor } },
            };
          },
          supervisor: { launch: launchFixture },
        },
      });
      const events: RunEvent[] = [];
      const input: RunExecutionInput = {
        runId: attemptId,
        threadId: 'fixture-thread',
        prompt: 'hello',
        conversation: [],
        config: runnerConfig('unused.js', [], { aiConnection: undefined }),
      };
      for await (const event of backend.start(input)) events.push(event);
      return events;
    };
    const textFrom = (events: RunEvent[]) => events.filter(event => event.type === 'text').map(event => event.text).join('');
    try {
      expect(textFrom(await run('first', null))).toBe('echo:hello');
      expect(textFrom(await run('second', 'first'))).toBe(`${prefix}:hello`);
      expect(store.read('second')).toMatchObject({
        status: 'current', binding: { nativeSessionId: 'sess_1', sessionAttemptId: 'second' },
      });
      expect(await run('third', 'second', false)).toEqual([
        { type: 'error', message: 'ACP agent cannot load its recorded native session' },
      ]);
    } finally {
      db.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }, 20_000);

  it('does not end a slow turn on idle while session/update keeps arriving, and only completes on the real prompt result', async () => {
    fs.mkdirSync(testDataDir, { recursive: true });
    const runtime = new AcpAgentRuntime();
    const started = Date.now();
    const events = await collect(runtime, {
      threadId: 'thread-slow',
      prompt: 'hello',
      config: runnerConfig('acp-slow-agent.js', [ 'streaming' ], { idleMs: 200 }),
    });

    const text = events.filter((event) => event.type === 'text').map((event) => (event as any).text).join('');
    expect(text).toBe('alpha beta gamma delta epsilon');
    expect(events.filter((event) => event.type === 'error')).toHaveLength(0);
    // The fixture runs ~400ms, far beyond the 200ms idle window; completion
    // must come from end_turn, not from the idle timer.
    expect(Date.now() - started).toBeGreaterThanOrEqual(300);
  }, 20_000);

  it('treats a silent turn as interrupted and cancels it through official session/cancel', async () => {
    const runtime = new AcpAgentRuntime({ cancelGraceMs: 1_000 });
    const events = await collect(runtime, {
      threadId: 'thread-silent',
      prompt: 'hello',
      config: runnerConfig('acp-slow-agent.js', [ 'silent' ], { idleMs: 150 }),
    });

    const errors = events.filter((event) => event.type === 'error').map((event) => (event as any).message as string);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/no session progress before idle timeout/);
    expect(errors[0]).toMatch(/stopReason=cancelled/);
    expect(events.some((event) => event.type === 'text')).toBe(false);
  }, 20_000);

  it('denies a permission request with the official reject outcome when no bridge is configured', async () => {
    const runtime = new AcpAgentRuntime();
    const events = await collect(runtime, {
      threadId: 'thread-permission-none',
      prompt: 'hello',
      config: runnerConfig('acp-permission-agent.js'),
    });

    const text = events.filter((event) => event.type === 'text').map((event) => (event as any).text).join('');
    const received = JSON.parse(text);
    expect(received.received).toEqual({ outcome: { outcome: 'selected', optionId: 'reject_once' } });
    expect(events.filter((event) => event.type === 'error')).toHaveLength(0);
  }, 20_000);

  it('denies with outcome cancelled when the agent offers no reject option and no bridge exists', async () => {
    const runtime = new AcpAgentRuntime();
    const events = await collect(runtime, {
      threadId: 'thread-permission-cancelled',
      prompt: 'hello',
      config: runnerConfig('acp-permission-agent.js', [ 'allow-only' ]),
    });

    const text = events.filter((event) => event.type === 'text').map((event) => (event as any).text).join('');
    expect(JSON.parse(text).received).toEqual({ outcome: { outcome: 'cancelled' } });
  }, 20_000);

  it('forwards an approval decision from an injected bridge verbatim', async () => {
    const seen: AcpPermissionRequest[] = [];
    const responseWritten = vi.fn();
    const bridge: AcpPermissionBridge = {
      requestPermission: async (request) => {
        seen.push(request);
        return { outcome: 'selected', optionId: 'allow_once' };
      },
      responseWritten,
    };
    const runtime = new AcpAgentRuntime({ permissionBridge: bridge });
    const events = await collect(runtime, {
      threadId: 'thread-permission-allow',
      prompt: 'hello',
      config: runnerConfig('acp-permission-agent.js'),
    });

    const text = events.filter((event) => event.type === 'text').map((event) => (event as any).text).join('');
    expect(JSON.parse(text).received).toEqual({ outcome: { outcome: 'selected', optionId: 'allow_once' } });
    expect(seen).toHaveLength(1);
    expect(seen[0].options.map((option) => option.optionId)).toEqual([ 'allow_once', 'reject_once' ]);
    expect(seen[0].sessionId).toMatch(/^sess_/);
    expect((seen[0].toolCall as any).toolCallId).toBe('call_fixture_1');
    expect(responseWritten).toHaveBeenCalledTimes(1);
    expect(responseWritten).toHaveBeenCalledWith(seen[0], { outcome: 'selected', optionId: 'allow_once' });
  }, 20_000);

  it('keeps the turn for as long as its permission request may wait for the owner', async () => {
    const timers = vi.spyOn(globalThis, 'setTimeout');
    let waits: unknown[] = [];
    const runtime = new AcpAgentRuntime({ permissionBridge: {
      requestPermission: async () => {
        waits = timers.mock.calls.map(([ , ms ]) => ms);
        return { outcome: 'selected', optionId: 'allow_once' };
      },
    } });
    try {
      await collect(runtime, { threadId: 'thread-permission-wait', prompt: 'hello', config: runnerConfig('acp-permission-agent.js') });
    } finally {
      timers.mockRestore();
    }
    expect(waits.at(-1)).toBeGreaterThan(OWNER_PERMISSION_WAIT_MS);
  }, 20_000);

  it('gives the bridge the tool call state announced before an id-only permission request', async () => {
    const seen: AcpPermissionRequest[] = [];
    const bridge: AcpPermissionBridge = {
      requestPermission: async (request) => {
        seen.push(request);
        return { outcome: 'selected', optionId: 'reject_once' };
      },
    };
    const runtime = new AcpAgentRuntime({ permissionBridge: bridge });
    await collect(runtime, {
      threadId: 'thread-permission-announced',
      prompt: 'hello',
      config: runnerConfig('acp-permission-agent.js', [ 'announced-tool-call' ]),
    });

    expect(seen).toHaveLength(1);
    expect(seen[0].toolCall).toEqual({
      toolCallId: 'call_fixture_1', title: 'bash', kind: 'other', status: 'in_progress', rawInput: { command: 'git status' },
    });
    // The agent's own words before the request, marked as runtime-observed rather than agent-supplied fields.
    expect(seen[0].recentAgentText).toBe('I will check the repository status.');
    expect(seen[0].workspaceRoots).toBeUndefined();
  }, 20_000);

  it('turns a rejecting bridge into the official reject outcome, not a grant', async () => {
    const bridge: AcpPermissionBridge = {
      requestPermission: () => ({ outcome: 'selected', optionId: 'reject_once' }),
    };
    const runtime = new AcpAgentRuntime({ permissionBridge: bridge });
    const events = await collect(runtime, {
      threadId: 'thread-permission-reject',
      prompt: 'hello',
      config: runnerConfig('acp-permission-agent.js'),
    });

    const text = events.filter((event) => event.type === 'text').map((event) => (event as any).text).join('');
    expect(JSON.parse(text).received).toEqual({ outcome: { outcome: 'selected', optionId: 'reject_once' } });
  }, 20_000);

  it('maps a bridge failure or malformed selection to a safe reject instead of approving', async () => {
    for (const bridge of [
      { requestPermission: () => { throw new Error('approval store unavailable'); } },
      { requestPermission: () => ({ outcome: 'selected', optionId: 'not-an-offered-option' }) },
    ] as AcpPermissionBridge[]) {
      const runtime = new AcpAgentRuntime({ permissionBridge: bridge });
      const events = await collect(runtime, {
        threadId: 'thread-permission-failure',
        prompt: 'hello',
        config: runnerConfig('acp-permission-agent.js'),
      });
      const text = events.filter((event) => event.type === 'text').map((event) => (event as any).text).join('');
      expect(JSON.parse(text).received).toEqual({ outcome: { outcome: 'selected', optionId: 'reject_once' } });
    }
  }, 30_000);

  it('cancels a caller-aborted turn via session/cancel and reports a distinguishable cancellation', async () => {
    const runtime = new AcpAgentRuntime({ cancelGraceMs: 1_000 });
    const controller = new AbortController();
    // An abort during the handshake is a silent cancellation by design, so only
    // abort once the agent has the prompt; a fixed delay races process startup.
    const promptFile = path.join(testDataDir, 'caller-abort-prompt.marker');
    fs.mkdirSync(testDataDir, { recursive: true });
    fs.rmSync(promptFile, { force: true });
    const aborting = waitFor(() => fs.existsSync(promptFile), 15_000).then(() => controller.abort());
    const events = await collect(runtime, {
      threadId: 'thread-abort',
      prompt: 'hello',
      config: runnerConfig('acp-slow-agent.js', [ 'silent', promptFile ], { idleMs: 10_000 }),
      signal: controller.signal,
    });
    await aborting;

    const errors = events.filter((event) => event.type === 'error').map((event) => (event as any).message as string);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/cancelled by caller/);
    expect(errors[0]).toMatch(/stopReason=cancelled/);
  }, 20_000);

  it('ends the turn through session/cancel when the consumer stops early at a steering tool_call', async () => {
    const runtime = new AcpAgentRuntime({ cancelGraceMs: 1_000 });
    const started = Date.now();
    const events: RunEvent[] = [];
    for await (const event of runtime.run({
      threadId: 'thread-early-stop',
      prompt: 'hello',
      config: runnerConfig('acp-tool-agent.js', [], { idleMs: 10_000 }),
    } as any)) {
      events.push(event);
      if (event.type === 'tool_call') {
        break;
      }
    }
    // Breaking out must not hang on the in-flight prompt or leak the process.
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(events.some((event) => event.type === 'tool_call')).toBe(true);
  }, 20_000);

  it('cancels a turn while an approval decision is still pending and answers the agent with cancelled', async () => {
    let releaseBridge!: () => void;
    const bridgePending = new Promise<void>((resolve) => { releaseBridge = resolve; });
    const responseWritten = vi.fn();
    const onAborted = vi.fn();
    const bridge: AcpPermissionBridge = {
      requestPermission: async (_request, signal) => {
        signal.addEventListener('abort', onAborted, { once: true });
        await bridgePending;
        return { outcome: 'selected', optionId: 'allow_once' };
      },
      responseWritten,
    };
    const runtime = new AcpAgentRuntime({ permissionBridge: bridge, cancelGraceMs: 1_000 });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 150);

    const events = await collect(runtime, {
      threadId: 'thread-abort-permission',
      prompt: 'hello',
      config: runnerConfig('acp-permission-agent.js', [], { idleMs: 10_000 }),
      signal: controller.signal,
    });

    const errors = events.filter((event) => event.type === 'error').map((event) => (event as any).message as string);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/cancelled by caller/);
    // The agent still received a decision; the later bridge resolution must not
    // produce a second response or resurrect the turn.
    const text = events.filter((event) => event.type === 'text').map((event) => (event as any).text).join('');
    expect(JSON.parse(text).received).toEqual({ outcome: { outcome: 'cancelled' } });
    releaseBridge();
    await bridgePending;
    expect(onAborted).toHaveBeenCalledTimes(1);
    expect(responseWritten).not.toHaveBeenCalled();
  }, 20_000);

  it('kills the process group when the agent ignores session/cancel past the grace window', async () => {
    fs.mkdirSync(testDataDir, { recursive: true });
    const childPidFile = path.join(testDataDir, 'orphan-child.pid');
    fs.rmSync(childPidFile, { force: true });

    const runtime = new AcpAgentRuntime({ cancelGraceMs: 200, shutdownGraceMs: 500 });
    const started = Date.now();
    const events = await collect(runtime, {
      threadId: 'thread-ignore-cancel',
      prompt: 'hello',
      config: runnerConfig('acp-slow-agent.js', [ 'ignore-cancel', childPidFile ], { idleMs: 150 }),
    });

    const errors = events.filter((event) => event.type === 'error').map((event) => (event as any).message as string);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/session\/cancel was not honoured/);
    expect(Date.now() - started).toBeLessThan(10_000);

    await waitFor(() => fs.existsSync(childPidFile));
    const childPid = Number(fs.readFileSync(childPidFile, 'utf8'));
    expect(Number.isInteger(childPid) && childPid > 0).toBe(true);
    // The process group must be gone, including the tool subprocess.
    expect(await waitForDead(childPid)).toBe(true);
  }, 20_000);

  it('defaults to a long prompt silence window so normal reasoning is not killed at 500ms', async () => {
    // No idleMs override: the fixture stays silent for 1.2s, i.e. far beyond
    // the old 500ms default. A healthy turn must still finish.
    const runtime = new AcpAgentRuntime();
    const config = runnerConfig('acp-lifecycle-agent.js', [ 'silent:1200' ]);
    delete (config as any).idleMs;

    const started = Date.now();
    const events = await collect(runtime, { threadId: 'thread-long-default', prompt: 'hello', config });

    const errors = events.filter((event) => event.type === 'error').map((event) => (event as any).message as string);
    expect(errors).toHaveLength(0);
    const text = events.filter((event) => event.type === 'text').map((event) => (event as any).text).join('');
    expect(text).toBe('late');
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_100);
  }, 20_000);

  it('still ends an explicitly configured silent turn through session/cancel', async () => {
    const runtime = new AcpAgentRuntime({ cancelGraceMs: 1_000 });
    const events = await collect(runtime, {
      threadId: 'thread-explicit-idle',
      prompt: 'hello',
      config: runnerConfig('acp-lifecycle-agent.js', [ 'silent:30000' ], { idleMs: 150 }),
    });

    const errors = events.filter((event) => event.type === 'error').map((event) => (event as any).message as string);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/no session progress before idle timeout/);
    expect(errors[0]).toMatch(/stopReason=cancelled/);
  }, 20_000);

  it('bounds the total initialize+session/new handshake when initialize never answers', async () => {
    const runtime = new AcpAgentRuntime({ initTimeoutMs: 300, shutdownGraceMs: 300 });
    const started = Date.now();
    const events = await collect(runtime, {
      threadId: 'thread-hang-initialize',
      prompt: 'hello',
      config: runnerConfig('acp-lifecycle-agent.js', [ 'hang:initialize' ], { idleMs: 10_000 }),
    });

    const errors = events.filter((event) => event.type === 'error').map((event) => (event as any).message as string);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/ACP initialize did not complete within the 300ms handshake budget/);
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 20_000);

  it('bounds session/new that never answers and reclaims the child on timeout', async () => {
    const runtime = new AcpAgentRuntime({ initTimeoutMs: 300, shutdownGraceMs: 300 });
    const started = Date.now();
    const events = await collect(runtime, {
      threadId: 'thread-hang-session-new',
      prompt: 'hello',
      config: runnerConfig('acp-lifecycle-agent.js', [ 'hang:session/new' ], { idleMs: 10_000 }),
    });

    const errors = events.filter((event) => event.type === 'error').map((event) => (event as any).message as string);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/ACP session\/new did not complete within the 300ms handshake budget/);
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 20_000);

  it('aborts the initialize handshake on caller cancellation and reaps the child', async () => {
    const pidFile = path.join(testDataDir, 'hang-initialize-abort.pid');
    fs.mkdirSync(testDataDir, { recursive: true });
    fs.rmSync(pidFile, { force: true });

    const runtime = new AcpAgentRuntime({ initTimeoutMs: 30_000, shutdownGraceMs: 500 });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);
    const started = Date.now();
    const events = await collect(runtime, {
      threadId: 'thread-abort-initialize',
      prompt: 'hello',
      config: runnerConfig('acp-lifecycle-agent.js', [ 'hang:initialize', '', pidFile ], { idleMs: 10_000 }),
      signal: controller.signal,
    });

    expect(events.filter((event) => event.type === 'error')).toHaveLength(0);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(fs.existsSync(pidFile)).toBe(true);
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    expect(await waitForDead(pid)).toBe(true);
  }, 20_000);

  it('aborts session/new without starting a prompt and reaps the child', async () => {
    const pidFile = path.join(testDataDir, 'hang-session-new-abort.pid');
    fs.mkdirSync(testDataDir, { recursive: true });
    fs.rmSync(pidFile, { force: true });

    const runtime = new AcpAgentRuntime({ initTimeoutMs: 30_000, shutdownGraceMs: 500 });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 250);
    const events = await collect(runtime, {
      threadId: 'thread-abort-session-new',
      prompt: 'hello',
      config: runnerConfig('acp-lifecycle-agent.js', [ 'hang:session/new', '', pidFile ], { idleMs: 10_000 }),
      signal: controller.signal,
    });

    expect(events.filter((event) => event.type === 'error')).toHaveLength(0);
    expect(fs.existsSync(pidFile)).toBe(true);
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    expect(await waitForDead(pid)).toBe(true);
  }, 20_000);

  it('does not start a child process when the caller aborts during resolveWorkdir', async () => {
    const pidFile = path.join(testDataDir, 'abort-during-workdir.pid');
    fs.mkdirSync(testDataDir, { recursive: true });
    fs.rmSync(pidFile, { force: true });

    const controller = new AbortController();
    const git = {
      assertGitRepo: async (): Promise<void> => {
        controller.abort();
      },
      createWorktree: async (): Promise<void> => {
        controller.abort();
      },
    };
    const runtime = new AcpAgentRuntime({ git });
    const events = await collect(runtime, {
      threadId: 'thread-abort-workdir',
      prompt: 'hello',
      config: runnerConfig(
        'acp-lifecycle-agent.js',
        [ 'silent:0', '', pidFile ],
        { idleMs: 10_000, worktree: { mode: 'create' } },
      ),
      signal: controller.signal,
    });

    expect(events).toHaveLength(0);
    // Give a would-be child a chance to write its pid before asserting absence.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(fs.existsSync(pidFile)).toBe(false);
  }, 20_000);

  it('waits for session/cancel and its grace window after an early consumer return', async () => {
    const pidFile = path.join(testDataDir, 'early-cancel.pid');
    const receipt = path.join(testDataDir, 'early-cancel.receipt');
    fs.mkdirSync(testDataDir, { recursive: true });
    fs.rmSync(pidFile, { force: true });
    fs.rmSync(receipt, { force: true });

    const runtime = new AcpAgentRuntime({ cancelGraceMs: 2_000, shutdownGraceMs: 500 });
    const started = Date.now();
    for await (const event of runtime.run({
      threadId: 'thread-early-cancel',
      prompt: 'hello',
      config: runnerConfig('acp-lifecycle-agent.js', [ 'chunk-then-cancel', receipt, pidFile ], { idleMs: 10_000 }),
    } as any)) {
      if (event.type === 'text') {
        break;
      }
    }
    const elapsed = Date.now() - started;

    // The agent received the official cancellation before shutdown and exited
    // on its own; no kill escalation was needed.
    expect(fs.existsSync(receipt)).toBe(true);
    expect(elapsed).toBeLessThan(4_000);
    if (fs.existsSync(pidFile)) {
      const pid = Number(fs.readFileSync(pidFile, 'utf8'));
      expect(await waitForDead(pid)).toBe(true);
    }
  }, 20_000);

  it('kills the process group after the cancel grace when an early consumer return is ignored', async () => {
    const pidFile = path.join(testDataDir, 'early-ignore-cancel.pid');
    const receipt = path.join(testDataDir, 'early-ignore-cancel.receipt');
    fs.mkdirSync(testDataDir, { recursive: true });
    fs.rmSync(pidFile, { force: true });
    fs.rmSync(receipt, { force: true });

    const runtime = new AcpAgentRuntime({ cancelGraceMs: 200, shutdownGraceMs: 500 });
    const started = Date.now();
    for await (const event of runtime.run({
      threadId: 'thread-early-ignore-cancel',
      prompt: 'hello',
      config: runnerConfig('acp-lifecycle-agent.js', [ 'chunk-ignore-cancel', receipt, pidFile ], { idleMs: 10_000 }),
    } as any)) {
      if (event.type === 'text') {
        break;
      }
    }
    const elapsed = Date.now() - started;

    // The official session/cancel was sent, its grace window elapsed, and only
    // then was the group killed.
    expect(fs.readFileSync(receipt, 'utf8')).toContain('cancel');
    expect(elapsed).toBeGreaterThanOrEqual(200);
    expect(elapsed).toBeLessThan(5_000);
    expect(fs.existsSync(pidFile)).toBe(true);
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    expect(await waitForDead(pid)).toBe(true);
  }, 20_000);


  it('reports an abnormal ACP process exit as a failure, not a completed turn', async () => {
    const runtime = new AcpAgentRuntime();
    const events = await collect(runtime, {
      threadId: 'thread-exit',
      prompt: 'hello',
      config: runnerConfig('acp-slow-agent.js', [ 'exit' ], { idleMs: 5_000 }),
    });

    const errors = events.filter((event) => event.type === 'error').map((event) => (event as any).message as string);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/process exited before session\/prompt completed/);
  }, 20_000);

  it.each([
    [ 'max_tokens', false, /stopReason=max_tokens/ ],
    [ 'max_turn_requests', false, /stopReason=max_turn_requests/ ],
    [ 'cancelled', true, /stopReason=cancelled/ ],
    [ 'refusal', true, /stopReason=refusal/ ],
  ])('maps stopReason=%s to a distinguishable turn outcome', async (stopReason, expectError, pattern) => {
    const runtime = new AcpAgentRuntime();
    const events = await collect(runtime, {
      threadId: `thread-stop-${stopReason}`,
      prompt: 'hello',
      config: runnerConfig('acp-slow-agent.js', [ `stop:${stopReason}` ], { idleMs: 5_000 }),
    });
    const errors = events.filter((event) => event.type === 'error').map((event) => (event as any).message as string);
    const text = events.filter((event) => event.type === 'text').map((event) => (event as any).text).join('');
    expect(text).toBe('partial ');
    if (expectError) {
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatch(pattern);
    } else {
      expect(errors).toHaveLength(0);
    }
  }, 20_000);

  it('surfaces a JSON-RPC error from session/prompt as a turn failure', async () => {
    const runtime = new AcpAgentRuntime();
    const events = await collect(runtime, {
      threadId: 'thread-prompt-error',
      prompt: 'hello',
      config: runnerConfig('acp-slow-agent.js', [ 'error' ], { idleMs: 5_000 }),
    });
    const errors = events.filter((event) => event.type === 'error').map((event) => (event as any).message as string);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/agent turn failed/);
  }, 20_000);

  it('refuses to run when initialize negotiates an unsupported protocol version', async () => {
    const runtime = new AcpAgentRuntime();
    const events = await collect(runtime, {
      threadId: 'thread-bad-protocol',
      prompt: 'hello',
      config: runnerConfig('acp-protocol-agent.js'),
    });
    const errors = events.filter((event) => event.type === 'error').map((event) => (event as any).message as string);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/unsupported protocolVersion 99/);
  }, 20_000);
});

describe('AcpRunner transport and diagnostics', () => {
  afterAll(() => {
    fs.rmSync(testDataDir, { recursive: true, force: true });
  });

  it.skipIf(!isPosix).each([
    { name: 'sign-in required', code: -32000, supervised: true, expected: nativeLoginRequired },
    { name: 'another code', code: -32603, supervised: true, expected: 'ACP request failed (code=-32603)' },
    { name: 'a malformed code', code: '-32000', supervised: true, expected: 'ACP request failed' },
    { name: 'legacy sign-in error', code: -32000, supervised: false,
      expected: 'fixture message (code=-32000) details=fixture details' },
  ])('preserves the error boundary for $name', async ({ code, supervised, expected }) => {
    const error = { code, message: 'fixture message', data: { details: 'fixture details', message: 'fixture data' } };
    const policy = supervisedPolicy({ workdir: process.cwd() });
    policy.descriptor.args = [ '-e', [
      "const { createInterface } = require('node:readline');",
      "createInterface({ input: process.stdin }).once('line', (line) => {",
      "  const { id } = JSON.parse(line);",
      `  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: ${JSON.stringify(error)} }) + String.fromCharCode(10));`,
      '});',
    ].join('\n') ];

    const runner = new AcpRunner();
    try {
      if (supervised) {
        runner.attachSupervised(await launchFixture(policy), {});
      } else {
        runner.start({
          command: policy.descriptor.executable, args: policy.descriptor.args, cwd: policy.workdir,
          env: sanitizeRuntimeEnv(process.env) as Record<string, string | undefined>,
        });
      }
      const response = runner.request<never>('session/prompt');
      await expect(response).rejects.toMatchObject({ message: expected });
      const failure = await response.catch((rejection: { data?: unknown }) => rejection);
      expect(failure.data).toEqual(supervised ? undefined : error.data);
    } finally {
      await runner.shutdown(500);
    }
  }, 20_000);

  it('bounds and redacts stderr while keeping stdout protocol-only', async () => {
    const runner = new AcpRunner();
    const stderr: string[] = [];
    runner.on('stderr', (chunk: string) => stderr.push(chunk));
    runner.start({
      command: 'node',
      args: [ path.join(fixtures, 'acp-stderr-agent.js') ],
      cwd: process.cwd(),
      env: sanitizeRuntimeEnv(process.env) as Record<string, string | undefined>,
      stderrLimitBytes: 1_024,
    });

    await runner.request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'xpod', version: 'test' } });
    const session = await runner.request<{ sessionId: string }>('session/new', { cwd: process.cwd(), mcpServers: [] });
    const result = await runner.request<{ stopReason: string }>('session/prompt', {
      sessionId: session.sessionId,
      prompt: [ { type: 'text', text: 'hello' } ],
    });
    expect(result.stopReason).toBe('end_turn');
    await runner.shutdown(500);

    const captured = stderr.join('');
    expect(captured).not.toContain('sk-live-should-not-leak');
    expect(captured).not.toContain('supersecret-token-value');
    expect(captured).toContain('[redacted]');
    expect(captured).toContain('truncated at 1024 bytes');
    expect(Buffer.byteLength(captured, 'utf8')).toBeLessThan(4_096);
  }, 20_000);

  it.skipIf(!isPosix)('reaps a same-group child that outlives an exited root', async () => {
    const pidFile = path.join(testDataDir, 'root-exit-child.json');
    fs.mkdirSync(testDataDir, { recursive: true });
    fs.rmSync(pidFile, { force: true });

    const runner = new AcpRunner();
    runner.start({
      command: 'node',
      args: [ path.join(fixtures, 'acp-lifecycle-agent.js'), 'root-exit-child', pidFile ],
      cwd: process.cwd(),
      env: sanitizeRuntimeEnv(process.env) as Record<string, string | undefined>,
    });

    await waitFor(() => fs.existsSync(pidFile));
    const { rootPid, childPid } = JSON.parse(fs.readFileSync(pidFile, 'utf8')) as {
      rootPid: number;
      childPid: number;
    };
    expect(rootPid).toBeGreaterThan(0);
    expect(childPid).toBeGreaterThan(0);

    // The root is gone; its tool child is still alive in the same group.
    expect(await waitForDead(rootPid)).toBe(true);
    expect(pidAlive(childPid)).toBe(true);

    await runner.shutdown(500);
    expect(await waitForDead(childPid)).toBe(true);
    expect(runner.isRunning()).toBe(false);
  }, 20_000);

  it('never prints a raw or cross-chunk credential fragment from stderr', async () => {
    const runner = new AcpRunner();
    const stderr: string[] = [];
    runner.on('stderr', (chunk: string) => stderr.push(chunk));
    runner.start({
      command: 'node',
      args: [ path.join(fixtures, 'acp-stderr-agent.js'), 'split' ],
      cwd: process.cwd(),
      env: sanitizeRuntimeEnv(process.env) as Record<string, string | undefined>,
      stderrLimitBytes: 4_096,
    });

    await runner.request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'xpod', version: 'test' } });
    const session = await runner.request<{ sessionId: string }>('session/new', { cwd: process.cwd(), mcpServers: [] });
    const result = await runner.request<{ stopReason: string }>('session/prompt', {
      sessionId: session.sessionId,
      prompt: [ { type: 'text', text: 'hello' } ],
    });
    expect(result.stopReason).toBe('end_turn');
    await runner.shutdown(500);

    const captured = stderr.join('');
    // Boolean assertions keep the secret out of failure diagnostics.
    expect(captured.includes('supersecret-token-value')).toBe(false);
    expect(/Bearer\s+(?!\[redacted\])/.test(captured)).toBe(false);
    expect(captured.includes('[redacted]')).toBe(true);
    // Every emitted chunk is a whole, redacted line; no fragment boundary.
    for (const chunk of stderr) {
      expect(chunk.includes('supersecret')).toBe(false);
    }
  }, 20_000);

  it.skipIf(!isPosix)('reaps a tool child that outlives a root exit during a turn', async () => {
    const pidFile = path.join(testDataDir, 'runtime-root-exit-child.json');
    fs.mkdirSync(testDataDir, { recursive: true });
    fs.rmSync(pidFile, { force: true });

    const runtime = new AcpAgentRuntime({ shutdownGraceMs: 500 });
    const events = await collect(runtime, {
      threadId: 'thread-runtime-root-exit',
      prompt: 'hello',
      config: runnerConfig('acp-lifecycle-agent.js', [ 'prompt-root-exit-child', pidFile ], { idleMs: 10_000 }),
    });

    const errors = events.filter((event) => event.type === 'error').map((event) => (event as any).message as string);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/process exited before session\/prompt completed/);

    expect(fs.existsSync(pidFile)).toBe(true);
    const { rootPid, childPid } = JSON.parse(fs.readFileSync(pidFile, 'utf8')) as {
      rootPid: number;
      childPid: number;
    };
    expect(await waitForDead(rootPid)).toBe(true);
    expect(await waitForDead(childPid)).toBe(true);
  }, 20_000);

  it('does not hang shutdown when the child already exited', async () => {
    const runner = new AcpRunner();
    runner.start({
      command: 'node',
      args: [ '-e', 'process.exit(0)' ],
      cwd: process.cwd(),
      env: sanitizeRuntimeEnv(process.env) as Record<string, string | undefined>,
    });
    const started = Date.now();
    await runner.shutdown(500);
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(runner.isRunning()).toBe(false);
  }, 10_000);
});
