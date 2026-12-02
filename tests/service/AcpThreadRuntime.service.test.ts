import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { AcpAgentRuntime } from '../../src/api/chatkit/runtime/AcpAgentRuntime';
import * as packageBins from '../../src/runtime/package-bins';
import { sanitizeRuntimeEnv } from '../../src/runtime/safe-env';

describe('ACP Thread Runtime', () => {
  const workspaceRef = `file://localhost${process.cwd()}`;
  const savedEnv: Record<string, string | undefined> = {};
  const ambientProviderKeys = [
    'OPENAI_API_KEY',
    'OPENAI_BASE_URL',
    'OPENAI_API_BASE',
    'OPENAI_ORG_ID',
    'OPENAI_ORGANIZATION',
    'OPENAI_PROJECT',
    'OPENAI_MODEL',
    'CODEX_API_KEY',
    'CODEX_MODEL',
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_BASE_URL',
    'ANTHROPIC_DEFAULT_SONNET_MODEL',
    'ANTHROPIC_DEFAULT_HAIKU_MODEL',
    'ANTHROPIC_DEFAULT_OPUS_MODEL',
    'DEFAULT_API_KEY',
    'DEFAULT_API_BASE',
    'DEFAULT_PROVIDER',
    'DEFAULT_MODEL',
  ];

  afterEach(() => {
    for (const key of ambientProviderKeys) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
  });

  it('reports that the Codex ACP adapter is not installed before spawning', async () => {
    const resolve = vi.spyOn(packageBins, 'packageBinArgv').mockImplementation((_root, bin) => [bin]);
    try {
      const runtime = new AcpAgentRuntime();
      const events = runtime.run({
        threadId: 'thread-missing-adapter',
        prompt: 'hello',
        config: { workspace: workspaceRef, runner: { type: 'codex', protocol: 'acp' } },
      })[Symbol.asyncIterator]();
      await expect(events.next()).resolves.toMatchObject({
        done: false,
        value: { type: 'error', message: expect.stringContaining('ACP adapter is not installed: codex-acp') },
      });
      await expect(events.next()).resolves.toMatchObject({ done: true });
    } finally {
      resolve.mockRestore();
    }
  });

  it('streams agent_message_chunk from ACP session/update notifications', async () => {
    const rt = new AcpAgentRuntime();
    const agentPath = path.join(process.cwd(), 'tests/fixtures/acp-echo-agent.js');

    let out = '';
    for await (
      const ev of rt.run({
        threadId: 'thread-acp-test',
        prompt: 'hello',
        config: {
          workspace: workspaceRef,
          runner: {
            type: 'codex',
            protocol: 'acp',
            argv: [ 'node', agentPath ],
          },
          agentConfig: testAgentConfig(),
          aiConnection: testAiConnections(),
        },
      })
    ) {
      if (ev.type === 'text') {
        out += ev.text;
      }
    }

    expect(out).toBe('echo:hello');
  }, 20_000);

  it('surfaces auth_required events with an auth URL', async () => {
    const rt = new AcpAgentRuntime();
    const agentPath = path.join(process.cwd(), 'tests/fixtures/acp-auth-agent.js');

    let sawAuth = false;
    let out = '';
    for await (
      const ev of rt.run({
        threadId: 'thread-acp-auth-test',
        prompt: 'hello',
        config: {
          workspace: workspaceRef,
          idleMs: 50,
          runner: {
            type: 'codex',
            protocol: 'acp',
            argv: [ 'node', agentPath ],
          },
          agentConfig: testAgentConfig(),
          aiConnection: testAiConnections(),
        },
      })
    ) {
      if (ev.type === 'auth_required') {
        expect(ev.url).toBe('https://example.com/login');
        sawAuth = true;
      }
      if (ev.type === 'text') {
        out += ev.text;
      }
    }

    expect(sawAuth).toBe(true);
    expect(out).toBe('ok');
  }, 20_000);

  it('rejects fixture ACP fs/read_text_file and fs/write_text_file with -32601 and leaves the canary file untouched', async () => {
    const rt = new AcpAgentRuntime();
    const agentPath = path.join(process.cwd(), 'tests/fixtures/acp-echo-agent.js');
    const probeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-fs-boundary-'));
    const outsideWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-fs-outside-'));
    const canaryPath = path.join(outsideWorkspace, 'synthetic-canary.txt');
    const canaryContent = 'synthetic-canary-content-do-not-leak';
    const reportPath = path.join(probeRoot, 'acp-fs-boundary-report.json');

    try {
      fs.writeFileSync(canaryPath, canaryContent, 'utf8');

      let out = '';
      for await (
        const ev of rt.run({
          threadId: 'thread-acp-fs-boundary-test',
          prompt: 'fixture-fs-boundary-probe',
          config: {
            workspace: workspaceRef,
            runner: {
              type: 'codex',
              protocol: 'acp',
              argv: [ 'node', agentPath, '--probe-fs-boundary', probeRoot, '--probe-fs-canary', canaryContent ],
            },
            agentConfig: testAgentConfig(),
            aiConnection: testAiConnections(),
          },
        })
      ) {
        if (ev.type === 'text') {
          out += ev.text;
        }
      }

      expect(fs.existsSync(reportPath)).toBe(true);
      const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));

      // Both ACP fs requests really crossed the stdio JSON-RPC boundary and
      // both were answered by the runtime with -32601.
      expect(report.mode).toBe('fs-boundary-probe');
      expect(report.read).not.toBeNull();
      expect(report.write).not.toBeNull();
      expect(report.read.errorCode).toBe(-32601);
      expect(report.write.errorCode).toBe(-32601);
      expect(report.read.hasResult).toBe(false);
      expect(report.write.hasResult).toBe(false);

      // The fixture sent a harmless completion, so the turn is not a hang.
      expect(report.completed).toBe(true);
      expect(out).toBe('fs-boundary-probe-complete');

      // No synthetic file data reached the peer through either response.
      expect(report.receivedSyntheticFileData).toBe(false);
      expect(report.read.resultHasContent).toBe(false);
      expect(report.write.resultHasContent).toBe(false);
      expect(report.read.sawCanary).toBe(false);
      expect(report.write.sawCanary).toBe(false);

      // ...and the out-of-workspace canary is byte-for-byte unchanged, so the
      // rejected fs/write_text_file had no side effect.
      expect(fs.readFileSync(canaryPath, 'utf8')).toBe(canaryContent);
    } finally {
      fs.rmSync(probeRoot, { recursive: true, force: true });
      fs.rmSync(outsideWorkspace, { recursive: true, force: true });
    }
  }, 20_000);

  it('keeps ambient and raw Pod provider credentials out of Codex, Claude and ACP runner env', () => {
    for (const key of ambientProviderKeys) {
      savedEnv[key] = process.env[key];
    }
    process.env.OPENAI_API_KEY = 'ambient-openai';
    process.env.OPENAI_BASE_URL = 'https://ambient-openai.example/v1';
    process.env.OPENAI_API_BASE = 'https://ambient-openai-api-base.example/v1';
    process.env.OPENAI_ORG_ID = 'ambient-openai-org-id';
    process.env.OPENAI_ORGANIZATION = 'ambient-openai-organization';
    process.env.OPENAI_PROJECT = 'ambient-openai-project';
    process.env.OPENAI_MODEL = 'ambient-openai-model';
    process.env.CODEX_API_KEY = 'ambient-codex-key';
    process.env.CODEX_MODEL = 'ambient-codex-model';
    process.env.ANTHROPIC_API_KEY = 'ambient-anthropic';
    process.env.ANTHROPIC_AUTH_TOKEN = 'ambient-anthropic-token';
    process.env.ANTHROPIC_BASE_URL = 'https://ambient-anthropic.example';
    process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = 'ambient-sonnet';
    process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL = 'ambient-haiku';
    process.env.ANTHROPIC_DEFAULT_OPUS_MODEL = 'ambient-opus';
    process.env.DEFAULT_API_KEY = 'ambient-default';
    process.env.DEFAULT_API_BASE = 'https://ambient-default.example/v1';
    process.env.DEFAULT_PROVIDER = 'ambient-provider';
    process.env.DEFAULT_MODEL = 'ambient-default-model';

    const rt = new AcpAgentRuntime();
    const rawProviderKey = 'raw-pod-provider-key';
    const agentConfig = {
      id: 'agent',
      displayName: 'Agent',
      systemPrompt: '',
      executorType: 'codex',
      apiKey: rawProviderKey,
      baseUrl: 'https://raw-provider.example/v1',
      model: 'linx',
      mcpServers: {},
      skills: [],
      enabled: true,
    };
    const env = (rt as any).buildRunnerEnv(
      'codex',
      'thread-env',
      process.cwd(),
      agentConfig,
      {
        baseUrl: 'http://127.0.0.1:3000/v1',
        apiKey: 'gateway-key',
        model: 'linx',
      },
    );
    const args = (rt as any).resolveRunnerArgv('codex', [ 'node', 'runner.js' ]);
    const authJson = fs.readFileSync(path.join(env.CODEX_HOME, 'auth.json'), 'utf8');
    const serializedEnv = JSON.stringify(env);
    const sanitizedProcessEnv = sanitizeRuntimeEnv(process.env);

    expect(env.AI_CONNECTIONS_BASE_URL).toBe('http://127.0.0.1:3000/v1');
    expect(env.AI_CONNECTIONS_API_KEY).toBe('gateway-key');
    expect(env.OPENAI_BASE_URL).toBe('http://127.0.0.1:3000/v1');
    expect(env.OPENAI_API_BASE).toBe('http://127.0.0.1:3000/v1');
    expect(env.OPENAI_API_KEY).toBe('gateway-key');
    expect(env.CODEX_API_KEY).toBe('gateway-key');
    expect(env.OPENAI_MODEL).toBe('linx');
    expect(env.CODEX_MODEL).toBe('linx');
    expect(env.OPENAI_ORG_ID).toBeUndefined();
    expect(env.OPENAI_ORGANIZATION).toBeUndefined();
    expect(env.OPENAI_PROJECT).toBeUndefined();
    expect(env.DEFAULT_API_KEY).toBeUndefined();
    expect(env.DEFAULT_API_BASE).toBeUndefined();
    expect(env.DEFAULT_PROVIDER).toBeUndefined();
    expect(env.DEFAULT_MODEL).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
    for (const ambientValue of [
      'ambient-openai',
      'https://ambient-openai.example/v1',
      'https://ambient-openai-api-base.example/v1',
      'ambient-openai-org-id',
      'ambient-openai-organization',
      'ambient-openai-project',
      'ambient-openai-model',
      'ambient-codex-key',
      'ambient-codex-model',
      'ambient-anthropic',
      'ambient-anthropic-token',
      'https://ambient-anthropic.example',
      'ambient-sonnet',
      'ambient-haiku',
      'ambient-opus',
      'ambient-default',
      'https://ambient-default.example/v1',
      'ambient-provider',
      'ambient-default-model',
    ]) {
      expect(serializedEnv).not.toContain(ambientValue);
      expect(JSON.stringify(sanitizedProcessEnv)).not.toContain(ambientValue);
    }
    for (const key of ambientProviderKeys) {
      expect(sanitizedProcessEnv[key]).toBeUndefined();
    }
    expect(serializedEnv).not.toContain(rawProviderKey);
    expect(authJson).toContain('gateway-key');
    expect(authJson).not.toContain(rawProviderKey);
    expect(JSON.stringify(args)).not.toContain(rawProviderKey);

    const claudeEnv = (rt as any).buildRunnerEnv(
      'claude',
      'thread-env',
      process.cwd(),
      agentConfig,
      {
        baseUrl: 'http://127.0.0.1:3000/v1',
        apiKey: 'gateway-key',
        model: 'linx',
      },
    );
    expect(claudeEnv.ANTHROPIC_API_KEY).toBe('gateway-key');
    expect(claudeEnv.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:3000');
    expect(claudeEnv.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe('linx');
    expect(claudeEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('linx');
    expect(claudeEnv.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('linx');
    expect(claudeEnv.OPENAI_API_KEY).toBeUndefined();
    expect(claudeEnv.CODEX_API_KEY).toBeUndefined();
    expect(claudeEnv.DEFAULT_API_KEY).toBeUndefined();
    expect(JSON.stringify(claudeEnv)).not.toContain(rawProviderKey);
    expect(JSON.stringify(claudeEnv)).not.toContain('ambient-anthropic');
  });

  it('fails ACP model runners closed when only a raw Pod provider config is present', () => {
    const rt = new AcpAgentRuntime();
    expect(() => (rt as any).buildRunnerEnv('codex', 'thread-missing', process.cwd(), {
      id: 'agent',
      displayName: 'Agent',
      systemPrompt: '',
      executorType: 'codex',
      apiKey: 'raw-pod-provider-key',
      baseUrl: 'https://raw-provider.example/v1',
      mcpServers: {},
      skills: [],
      enabled: true,
    })).toThrow(/AI Connection/);
    expect(() => (rt as any).buildRunnerEnv('claude', 'thread-missing', process.cwd(), {
      id: 'agent',
      displayName: 'Agent',
      systemPrompt: '',
      executorType: 'claude',
      apiKey: 'raw-pod-provider-key',
      baseUrl: 'https://raw-provider.example/v1',
      mcpServers: {},
      skills: [],
      enabled: true,
    })).toThrow(/AI Connection/);
  });

  it('refuses a supervised session with configured MCP servers before any executor process or session starts', async () => {
    const launch = vi.fn();
    const resolveLaunch = vi.fn(() => ({
      policy: {
        descriptor: {
          id: 'acp-mcp-fixture',
          executable: process.execPath,
          sha256: '0'.repeat(64),
          version: { args: [ '--version' ], expected: process.version },
          args: [ path.join(process.cwd(), 'tests/fixtures/acp-echo-agent.js') ],
        },
        workdir: process.cwd(),
        sessionDir: path.join(os.tmpdir(), 'acp-session-mcp-rejected'),
        bindings: { workspaceRoot: process.cwd(), sessionRoot: os.tmpdir() },
        env: {},
      },
      sessionConfig: {
        ...testAgentConfig(),
        mcpServers: {
          'synthetic-server': {
            type: 'stdio' as const,
            command: 'synthetic-command-must-not-leak',
            env: { SYNTHETIC_TOKEN: 'synthetic-secret-must-not-leak' },
          },
        },
      },
    }));
    const rt = new AcpAgentRuntime({ supervised: { resolveLaunch, supervisor: { launch }, rejectSessionMcp: true } });

    const events: any[] = [];
    for await (
      const ev of rt.run({
        threadId: 'thread-session-mcp-rejected',
        prompt: 'hello',
        config: {
          workspace: workspaceRef,
          runner: { type: 'codex', protocol: 'acp' },
          agentConfig: { ...testAgentConfig(), mcpServers: {} },
        },
      })
    ) {
      events.push(ev);
    }

    expect(launch).not.toHaveBeenCalled();
    expect(events).toEqual([{
      type: 'error',
      message: 'This supervised ACP executor cannot accept MCP servers in its session configuration; '
        + 'remove the MCP servers from the agent configuration before running',
    }]);
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain('synthetic-server');
    expect(serialized).not.toContain('synthetic-command-must-not-leak');
    expect(serialized).not.toContain('synthetic-secret-must-not-leak');
  });

  it('refuses a supervised resume with configured MCP servers before claiming the attempt or starting a process', async () => {
    const launch = vi.fn();
    const begin = vi.fn();
    const rt = new AcpAgentRuntime({
      supervised: {
        rejectSessionMcp: true,
        supervisor: { launch },
        validateDescriptor: () => undefined,
        resolveLaunch: () => ({
          policy: {
            descriptor: {
              id: 'acp-mcp-resume-fixture',
              executable: process.execPath,
              sha256: '0'.repeat(64),
              version: { args: [ '--version' ], expected: process.version },
              args: [ path.join(process.cwd(), 'tests/fixtures/acp-echo-agent.js') ],
            },
            workdir: process.cwd(),
            sessionDir: path.join(os.tmpdir(), 'acp-session-mcp-resume'),
            bindings: { workspaceRoot: process.cwd(), sessionRoot: os.tmpdir() },
            env: {},
          },
          nativeSession: {
            store: {
              begin,
              commit: vi.fn(),
              read: () => ({
                status: 'current',
                binding: {
                  attemptId: 'attempt-mcp-resume',
                  predecessorAttemptId: null,
                  nativeSessionId: 'sess_existing',
                  sessionAttemptId: 'attempt-previous',
                },
              }),
            },
            attempt: { attemptId: 'attempt-mcp-resume', expectedPredecessor: null },
          },
          sessionConfig: {
            ...testAgentConfig(),
            mcpServers: { 'resume-server': { type: 'http' as const, url: 'https://synthetic.invalid/mcp' } },
          },
        }),
      },
    });

    const events: any[] = [];
    for await (
      const ev of rt.start({
        runId: 'attempt-mcp-resume',
        threadId: 'thread-session-mcp-resume',
        prompt: 'hello',
        conversation: [],
        config: {
          workspace: workspaceRef,
          runner: { type: 'claude', protocol: 'acp' },
          agentConfig: { ...testAgentConfig(), mcpServers: {} },
        },
      })
    ) {
      events.push(ev);
    }

    expect(launch).not.toHaveBeenCalled();
    expect(begin).not.toHaveBeenCalled();
    expect(events).toEqual([{
      type: 'error',
      message: 'This supervised ACP executor cannot accept MCP servers in its session configuration; '
        + 'remove the MCP servers from the agent configuration before running',
    }]);
    expect(JSON.stringify(events)).not.toContain('resume-server');
    expect(JSON.stringify(events)).not.toContain('synthetic.invalid');
  });

  it('keeps supervised MCP sessions unchanged when rejectSessionMcp is absent or false', async () => {
    for (const rejectSessionMcp of [ undefined, false ]) {
      const launch = vi.fn(async () => ({
        status: 'blocked' as const,
        code: 'unsupported-platform' as const,
        message: 'fixture',
        technology: 'none' as const,
      }));
      const resolveLaunch = vi.fn(() => ({
        policy: {
          descriptor: {
            id: 'acp-mcp-default-fixture',
            executable: process.execPath,
            sha256: '0'.repeat(64),
            version: { args: [ '--version' ], expected: process.version },
            args: [ path.join(process.cwd(), 'tests/fixtures/acp-echo-agent.js') ],
          },
          workdir: process.cwd(),
          sessionDir: path.join(os.tmpdir(), 'acp-session-mcp-default'),
          bindings: { workspaceRoot: process.cwd(), sessionRoot: os.tmpdir() },
          env: {},
        },
        sessionConfig: {
          ...testAgentConfig(),
          mcpServers: { configured: { type: 'stdio' as const, command: 'configured-command' } },
        },
      }));
      const rt = new AcpAgentRuntime({ supervised: { resolveLaunch, supervisor: { launch }, rejectSessionMcp } });

      const events: any[] = [];
      for await (
        const ev of rt.run({
          threadId: 'thread-session-mcp-default',
          prompt: 'hello',
          config: {
            workspace: workspaceRef,
            runner: { type: 'codex', protocol: 'acp' },
            agentConfig: { ...testAgentConfig(), mcpServers: {} },
          },
        })
      ) {
        events.push(ev);
      }

      // The only assertion this tiny regression needs: the gate did not fire
      // and the configured process was reached.
      expect(launch).toHaveBeenCalledOnce();
      expect(events).not.toContainEqual(expect.objectContaining({
        message: expect.stringContaining('cannot accept MCP servers'),
      }));
    }
  });

  function testAgentConfig() {
    return {
      id: 'agent-test',
      displayName: 'Agent Test',
      systemPrompt: '',
      executorType: 'codex' as const,
      model: 'linx',
      mcpServers: {},
      skills: [],
      enabled: true,
    };
  }

  function testAiConnections() {
    return {
      baseUrl: 'http://127.0.0.1:3000/v1',
      apiKey: 'gateway-key',
      model: 'linx',
    };
  }
});
