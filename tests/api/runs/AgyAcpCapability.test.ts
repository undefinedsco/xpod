import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { claudeAcpDescriptor, probeClaudeAcpCapability } from '../../../src/api/runs/ClaudeAcpCapability';
import {
  AGY_ACP_ARGV,
  agyAcpDescriptorViolation,
  createTrustedAgyExecutable,
  probeAgyAcpCapability,
} from '../../../src/api/runs/AgyAcpCapability';
import {
  AgentRuntimeRegistry,
  type ExternalAgentRuntimeRegistration,
} from '../../../src/api/runs/AgentRuntimeRegistry';
import {
  isExternalAgentRuntimeSelectable,
  parseRunnerReference,
  type AgentRuntimeConfig,
  type AgentRuntimeEvent,
  type ExternalAgentRuntimeCapability,
} from '../../../src/api/runs/AgentRuntimeTypes';
import { AcpAgentRuntime } from '../../../src/api/chatkit/runtime/AcpAgentRuntime';
import {
  AgentProcessSupervisor,
  type AgentProcessLaunch,
  type AgentProcessPolicy,
} from '../../../src/api/runs/AgentProcessSupervisor';
import type { RunExecutionBackend, RunExecutionInput } from '../../../src/api/runs/RunExecutionBackend';
import { RunStateCenter } from '../../../src/api/runs/RunStateCenter';
import { InMemoryStore, type StoreContext } from '../../../src/api/chatkit/store';
import type { RunRecordData } from '../../../src/api/runs/store';

// A bounded, synthetic AGY CLI. It is NOT the official Antigravity CLI and proves
// only the registration/probe/selection contract. It never claims vendor
// verification, authentication or a real AGY turn.
const TEST_DATA_ROOT = path.join(process.cwd(), '.test-data/agy-acp-registration');

const AGENT_SOURCE = (options: {
  acp: boolean;
  loadSession: boolean;
  advertiseUnknown: boolean;
  adapter?: boolean;
  helpStream?: 'stdout' | 'stderr';
  helpText?: string;
  helpExit?: number;
  helpStderrPaddingBytes?: number;
  helpDelayMs?: number;
  protocolVersion?: number;
}) => `#!/usr/bin/env node
'use strict';
const readline = require('node:readline');
const VERSION = 'agy-synthetic 1.2.3';
const args = process.argv.slice(2);

if (args.length === 1 && args[0] === '--version') {
  process.stdout.write(VERSION + '\\n');
  process.exit(0);
}

const HELP = ${JSON.stringify(options.helpText ??
  (options.acp ? 'Usage: agy acp [options]\n\nAgent Client Protocol server.\n' : 'Usage: agy [--help]\n'))};
const helpStream = ${JSON.stringify(options.helpStream ?? 'stdout')};
const helpExit = ${JSON.stringify(options.helpExit ?? (options.acp ? 0 : 1))};
const helpStderrPaddingBytes = ${JSON.stringify(options.helpStderrPaddingBytes ?? 0)};
const helpDelayMs = ${JSON.stringify(options.helpDelayMs ?? 0)};
const protocolVersion = ${JSON.stringify(options.protocolVersion ?? 1)};

const helpRequested = args[0] === 'acp' && args.length === 2 && args[1] === '--help';
if (helpRequested && helpDelayMs > 0) {
  // Admitted launch that never answers within the probe bound.
  setTimeout(() => process.exit(helpExit), helpDelayMs);
} else if (helpRequested) {
  // AGY puts the usage line at the head of its help stream, so any padding follows it.
  const padding = helpStderrPaddingBytes > 0
    ? 'synthetic-agy: unrelated diagnostic line\\n'.repeat(Math.ceil(helpStderrPaddingBytes / 39))
    : '';
  if (helpStream === 'stderr' && padding !== '') {
    // Exit only from a write callback; process.exit() would truncate a pipe.
    process.stderr.write(HELP + padding, () => process.exit(helpExit));
  } else if (helpStream === 'stderr') {
    process.stderr.write(HELP);
    process.exit(helpExit);
  } else if (padding !== '') {
    process.stdout.write(HELP);
    process.stderr.write(padding, () => process.exit(helpExit));
  } else {
    process.stdout.write(HELP);
    process.exit(helpExit);
  }
} else if (${options.adapter === true} ? args.length !== 0 : (args.length !== 1 || args[0] !== 'acp')) {
  process.stderr.write('synthetic-agy: argv must be exactly ["acp"]\\n');
  process.exit(2);
} else {
const capabilities = {
  ...(${JSON.stringify(options.loadSession)} ? { loadSession: true } : {}),
  ...(${JSON.stringify(options.advertiseUnknown)} ? { experimentalFutureThing: true } : {}),
};
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.id !== 'number') return;
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id,
      result: { protocolVersion, agentCapabilities: capabilities, serverCapabilities: {} } }) + '\\n');
    return;
  }
  if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-sess-1' } }) + '\\n');
    return;
  }
  if (msg.method === 'session/prompt') {
    const text = Array.isArray(msg.params && msg.params.prompt)
      ? msg.params.prompt.map((part) => (part && part.type === 'text' ? part.text : '')).join('')
      : '';
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: {
      sessionId: msg.params.sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'agy:' + text } },
    } }) + '\\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\\n');
    return;
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id,
    error: { code: -32601, message: 'Method not found' } }) + '\\n');
});
}
`;

interface SyntheticAgy {
  readonly executable: string;
  readonly sha256: string;
  readonly version: string;
  readonly policy: AgentProcessPolicy;
  readonly root: string;
}

function sha256(filePath: string): string {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function quoteShell(value: string): string {
  return `'${value.replace(/'/gu, `'\\''`)}'`;
}

/**
 * Materialize a synthetic CLI as an executable with the same shape as a pinned
 * AGY launcher: the wrapper bytes are the pinned identity and every invocation
 * receives its argv as an array. It is launched only inside the supervisor.
 */
function materializeSyntheticAgy(
  parent: string,
  name: string,
  options: {
    loadSession: boolean;
    advertiseUnknown?: boolean;
    acp?: boolean;
    adapter?: boolean;
    executableName?: string;
    helpStream?: 'stdout' | 'stderr';
    helpText?: string;
    helpExit?: number;
    helpStderrPaddingBytes?: number;
    helpDelayMs?: number;
    protocolVersion?: number;
  },
): SyntheticAgy {
  const root = path.join(parent, name);
  const fixtureDir = path.join(root, 'fixture');
  const workspaceRoot = path.join(root, 'workspaces');
  const workdir = path.join(workspaceRoot, 'task-1');
  const sessionRoot = path.join(root, 'sessions');
  const sessionDir = path.join(sessionRoot, 'user', 'task-1');
  const binDir = path.join(root, 'bin');
  for (const directory of [ fixtureDir, workdir, sessionDir, binDir ]) {
    fs.mkdirSync(directory, { recursive: true });
  }
  // Give Node its own package boundary without exposing the repository manifest.
  fs.writeFileSync(path.join(fixtureDir, 'package.json'), '{"type":"commonjs"}');
  const script = path.join(fixtureDir, 'agy.js');
  fs.writeFileSync(script, AGENT_SOURCE({
    acp: options.acp ?? true,
    loadSession: options.loadSession,
    advertiseUnknown: options.advertiseUnknown ?? false,
    adapter: options.adapter,
    helpStream: options.helpStream,
    helpText: options.helpText,
    helpExit: options.helpExit,
    helpStderrPaddingBytes: options.helpStderrPaddingBytes,
    helpDelayMs: options.helpDelayMs,
    protocolVersion: options.protocolVersion,
  }));
  const executable = path.join(binDir, options.executableName ?? 'agy');
  fs.writeFileSync(executable, `#!/bin/sh\nexec ${quoteShell(process.execPath)} ${quoteShell(script)} "$@"\n`);
  fs.chmodSync(executable, 0o755);
  const version = 'agy-synthetic 1.2.3';
  const policy: AgentProcessPolicy = {
    descriptor: {
      id: 'agy-acp',
      executable,
      sha256: sha256(executable),
      version: { args: [ '--version' ], expected: version },
      args: [ 'acp' ],
    },
    workdir,
    sessionDir,
    bindings: { workspaceRoot, sessionRoot },
    env: {
      PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
      HOME: sessionDir,
      LANG: 'C',
      TERM: 'dumb',
    },
    // The synthetic Node runtime and its script must be readable inside the sandbox.
    readOnlyPaths: [ path.dirname(process.execPath), fixtureDir ],
    probeTimeoutMs: 20_000,
  };
  return { executable, sha256: sha256(executable), version, policy, root };
}

/** Unit seam: runs the synthetic CLI without an OS sandbox, never for certification. */
function unsandboxedSupervisor(): Pick<AgentProcessSupervisor, 'launch'> & {
  launched: Array<{ args: readonly string[]; executable: string }>;
} {
  const launched: Array<{ args: readonly string[]; executable: string }> = [];
  return {
    launched,
    async launch(policy: AgentProcessPolicy): Promise<AgentProcessLaunch> {
      launched.push({ args: [ ...policy.descriptor.args ], executable: policy.descriptor.executable });
      const child = spawn(policy.descriptor.executable, [ ...policy.descriptor.args ], {
        cwd: policy.workdir, env: policy.env, stdio: 'pipe', detached: true,
      });
      let closed = false;
      const completed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        child.once('close', (code, signal) => {
          closed = true;
          resolve({ code, signal: signal as NodeJS.Signals | null });
        });
      });
      await new Promise<void>((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', reject);
      });
      return {
        status: 'launched', technology: 'seatbelt', isolation: 'os-sandbox', verifiedBy: 'runtime-probe',
        evidence: {
          plan: 'unit-fixture', probeExecuted: true, workspaceWrite: true,
          canaryReadDenied: true, canaryWriteDenied: true,
        },
        executable: {
          id: policy.descriptor.id, path: policy.descriptor.executable,
          realPath: policy.descriptor.executable, sha256: policy.descriptor.sha256,
          version: policy.descriptor.version.expected,
        },
        command: { path: policy.descriptor.executable, args: policy.descriptor.args },
        sandbox: { launcher: 'unit-fixture', wrapperArgs: [] },
        child,
        pid: child.pid!,
        completed,
        readStderr: () => '',
        terminate: async (signal?: NodeJS.Signals) => {
          if (closed) return;
          child.kill(signal ?? 'SIGTERM');
          await completed;
        },
      };
    },
  };
}

function availableAgyDeclaration(): ExternalAgentRuntimeCapability {
  return {
    id: 'agy',
    protocol: 'acp',
    argv: [ 'acp' ],
    executable: { id: 'agy-acp', path: '/opt/agy/bin/agy', version: 'agy 1.2.3' },
    status: 'available',
    lifecycle: { installed: true, probed: true, authenticated: 'unknown', verified: false },
    capabilities: [ 'acp.initialize', 'acp.prompt', 'acp.cancel', 'acp.session_load' ],
    missingCapabilities: [],
    unsupportedCapabilities: [],
  };
}

function stubBackend(text: string) {
  return { start: vi.fn(async function* (): AsyncIterable<AgentRuntimeEvent> {
    yield { type: 'text', text };
  }) } satisfies RunExecutionBackend;
}

async function runRegistry(registry: AgentRuntimeRegistry, runner: AgentRuntimeConfig['runner']) {
  const input: RunExecutionInput = {
    runId: 'run-agy', threadId: 'thread-agy', prompt: 'hello', conversation: [],
    config: { workspace: 'https://pod.example.test/user/work/', runner },
  };
  const events: AgentRuntimeEvent[] = [];
  for await (const event of registry.start(input)) events.push(event);
  return events;
}

function inMemoryNativeSession() {
  const binding = {
    attemptId: 'attempt-1', predecessorAttemptId: null, nativeSessionId: null as string | null,
    sessionAttemptId: null as string | null,
  };
  return {
    attempt: { attemptId: 'attempt-1', expectedPredecessor: null },
    store: {
      begin: () => ({ status: 'claimed' as const, binding: { ...binding } }),
      commit: (input: { nativeSessionId: string }) => {
        binding.nativeSessionId = input.nativeSessionId;
        binding.sessionAttemptId = binding.attemptId;
        return { status: 'committed' as const, binding: { ...binding } };
      },
      read: () => ({ status: 'current' as const, binding: { ...binding } }),
    },
  };
}

afterAll(() => {
  fs.rmSync(TEST_DATA_ROOT, { recursive: true, force: true });
});

/**
 * The durable Run/Thread readers used to rewrite an unknown or `pi:agy`
 * selection into `pi:pi`. These fixtures assert the persisted Run reference is
 * honoured verbatim and invalid selections are refused.
 */
describe('persisted Run and Thread executor selection', () => {
  const owner = 'https://pod.example.test/user/profile/card#me';
  const context: StoreContext = { userId: owner, auth: { type: 'solid', webId: owner } };
  const workspace = 'https://pod.example.test/user/work/';
  const threadId = 'task/default/index.ttl#thread-1';
  const runId = 'task/default/2026/11/25/runs.ttl#run-1';

  function continuationRunner(runner: string) {
    const center = new RunStateCenter({ store: new InMemoryStore<StoreContext>() });
    const config = (center as unknown as {
      resolveRuntimeConfigForContinuation(run: RunRecordData, context: StoreContext): AgentRuntimeConfig;
    }).resolveRuntimeConfigForContinuation({
      id: runId,
      thread: `https://pod.example.test/user/.data/${threadId}`,
      workspace, status: 'waiting_input', runner, createdAt: 1, updatedAt: 1,
    }, context);
    return config.runner;
  }

  it('keeps a persisted acp:agy selection on inline continuation', () => {
    expect(continuationRunner('acp:agy')).toEqual({ protocol: 'acp', type: 'agy' });
  });

  it('refuses pi:agy and unknown persisted runners instead of falling back to Pi', () => {
    expect(() => continuationRunner('pi:agy')).toThrow('Unsupported Run runner reference: pi:agy');
    expect(() => continuationRunner('acp:not-a-runner')).toThrow('Unsupported Run runner reference: acp:not-a-runner');
  });

  it('validates Thread runtime metadata before an interactive Chat turn', async () => {
    const store = new InMemoryStore<StoreContext>();
    const center = new RunStateCenter({ store, enableAgentRuntime: true });
    const thread = (runner: unknown) => ({
      id: threadId, status: { type: 'active' as const }, workspace,
      created_at: 1, updated_at: 1, metadata: { runtime: { runner } },
    });
    expect(center.getAgentRuntimeConfig(thread({ protocol: 'acp', type: 'agy' })))
      .toMatchObject({ runner: { protocol: 'acp', type: 'agy' } });
    expect(() => center.getAgentRuntimeConfig(thread({ protocol: 'pi', type: 'agy' })))
      .toThrow('AGY is an ACP-only executor');
    expect(() => center.getAgentRuntimeConfig(thread({ protocol: 'acp', type: 'not-a-runner' })))
      .toThrow('Invalid thread.metadata.runtime.runner.type: not-a-runner');
    // Pi is not an ACP executor; refusing beats silently rewriting `acp:pi` to Pi.
    expect(() => center.getAgentRuntimeConfig(thread({ protocol: 'acp', type: 'pi' })))
      .toThrow('Pi cannot be selected as an ACP executor');
  });
});

describe('AGY ACP registration and capability declaration', () => {
  it('negotiates a reviewed standalone ACP adapter with both pins and keeps authentication unknown', async () => {
    const fixture = materializeSyntheticAgy(TEST_DATA_ROOT, 'claude-bundle', { loadSession: true, adapter: true });
    const bin = path.dirname(fixture.executable);
    const adapterPath = path.join(bin, 'claude-agent-acp');
    const cliPath = path.join(bin, 'claude');
    fs.copyFileSync(fixture.executable, adapterPath);
    fs.writeFileSync(cliPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const bundle = {
      adapter: { executable: adapterPath, sha256: sha256(adapterPath) },
      cli: { executable: cliPath, sha256: sha256(cliPath) },
      version: fixture.version,
    };
    expect(() => claudeAcpDescriptor({ ...bundle, cli: bundle.adapter })).toThrow(/bundled Claude executable/iu);
    expect(claudeAcpDescriptor(bundle)).toMatchObject({ args: [], companions: [bundle.cli] });

    const supervisor = unsandboxedSupervisor();
    const options = { supervisor, policy: fixture.policy };
    expect(await probeClaudeAcpCapability(options)).toMatchObject({ status: 'unavailable', executable: null });
    expect(await probeClaudeAcpCapability({
      ...options, bundle, policy: { ...fixture.policy, env: { CLAUDE_CODE_EXECUTABLE: '/unreviewed/claude' } },
    })).toMatchObject({ status: 'unavailable' });
    expect(supervisor.launched).toHaveLength(0);
    expect(await probeClaudeAcpCapability({ ...options, bundle })).toMatchObject({
      id: 'claude', status: 'available',
      lifecycle: { installed: true, probed: true, authenticated: 'unknown', verified: false },
      capabilities: ['acp.initialize', 'acp.prompt', 'acp.cancel', 'acp.session_load'],
    });
    expect(supervisor.launched).toEqual([{ args: [], executable: adapterPath }]);
  });

  it('classifies Claude review and isolation failures through the safe projection only', async () => {
    const missingReview = await probeClaudeAcpCapability({ supervisor: unsandboxedSupervisor(), policy: {} as AgentProcessPolicy });
    expect(missingReview).toMatchObject({ status: 'unavailable', reasonCode: 'review-missing' });

    fs.mkdirSync(TEST_DATA_ROOT, { recursive: true });
    const fixture = materializeSyntheticAgy(TEST_DATA_ROOT, 'claude-isolation', { loadSession: true, adapter: true });
    const bin = path.dirname(fixture.executable);
    const adapterPath = path.join(bin, 'claude-agent-acp');
    const cliPath = path.join(bin, 'claude');
    fs.copyFileSync(fixture.executable, adapterPath);
    fs.writeFileSync(cliPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const bundle = {
      adapter: { executable: adapterPath, sha256: sha256(adapterPath) },
      cli: { executable: cliPath, sha256: sha256(cliPath) },
      version: fixture.version,
    };
    const blocked = await probeClaudeAcpCapability({
      bundle,
      policy: fixture.policy,
      supervisor: {
        async launch() {
          return {
            status: 'blocked', code: 'sandbox-unavailable', technology: 'seatbelt',
            message: `sandbox denied at ${adapterPath}`,
          };
        },
      },
    });
    expect(blocked).toMatchObject({
      id: 'claude', status: 'unavailable', reasonCode: 'isolation-failed',
      lifecycle: { installed: true, probed: false, authenticated: 'unknown', verified: false },
    });
    const [ status ] = new AgentRuntimeRegistry(stubBackend('pi'), [
      { id: 'claude', backend: stubBackend('claude'), capability: blocked },
    ]).taskExecutorStatuses();
    expect(status.reason).toEqual({ code: 'isolation-failed' });
    expect(JSON.stringify(status)).not.toContain(adapterPath);
    expect(JSON.stringify(status)).not.toContain('seatbelt');
  });

  it('keeps Claude initialize uncertainty neutral rather than a capability or isolation cause', async () => {
    fs.mkdirSync(TEST_DATA_ROOT, { recursive: true });
    // Non-integer protocolVersion: the CLI answered, but with no usable version,
    // which is an unconfirmed probe rather than a version or capability fact.
    const fixture = materializeSyntheticAgy(TEST_DATA_ROOT, 'claude-malformed-initialize', {
      loadSession: true, adapter: true, protocolVersion: 1.5,
    });
    const bin = path.dirname(fixture.executable);
    const adapterPath = path.join(bin, 'claude-agent-acp');
    const cliPath = path.join(bin, 'claude');
    fs.copyFileSync(fixture.executable, adapterPath);
    fs.writeFileSync(cliPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const bundle = {
      adapter: { executable: adapterPath, sha256: sha256(adapterPath) },
      cli: { executable: cliPath, sha256: sha256(cliPath) },
      version: fixture.version,
    };
    const capability = await probeClaudeAcpCapability({
      bundle,
      policy: fixture.policy,
      supervisor: unsandboxedSupervisor(),
      timeoutMs: 2_000,
    });
    expect(capability).toMatchObject({
      id: 'claude', status: 'unavailable', reasonCode: 'probe-inconclusive',
      lifecycle: { installed: true, probed: false, authenticated: 'unknown', verified: false },
    });
    expect(isExternalAgentRuntimeSelectable(capability)).toBe(false);
    const [ status ] = new AgentRuntimeRegistry(stubBackend('pi'), [
      { id: 'claude', backend: stubBackend('claude'), capability },
    ]).taskExecutorStatuses();
    expect(status).toMatchObject({
      reason: { code: 'probe-inconclusive' }, availability: 'unavailable',
      authenticated: 'unknown', verified: false, quota: null,
    });
  });

  it('reports a missing reviewed executable as not-installed and a pinned-version block as an upgrade', async () => {
    const missing = await probeAgyAcpCapability({
      executable: {
        executable: path.join(TEST_DATA_ROOT, 'never-launched-agy'),
        sha256: 'a'.repeat(64), version: 'agy 1.0.0',
      },
      supervisor: unsandboxedSupervisor(),
      policyFor: () => { throw new Error('policy must not be built for a missing executable'); },
    });
    expect(missing).toMatchObject({ status: 'unavailable', reasonCode: 'not-installed' });

    fs.mkdirSync(TEST_DATA_ROOT, { recursive: true });
    const synthetic = materializeSyntheticAgy(TEST_DATA_ROOT, 'version-mismatch', { loadSession: true });
    const mismatched = await probeAgyAcpCapability({
      executable: createTrustedAgyExecutable({
        executable: synthetic.executable, sha256: synthetic.sha256, version: synthetic.version,
      }),
      supervisor: {
        async launch() {
          return {
            status: 'blocked', code: 'version-mismatch', technology: 'seatbelt',
            message: 'installed version differs from the pinned version',
          };
        },
      },
      policyFor: () => synthetic.policy,
    });
    expect(mismatched).toMatchObject({ status: 'update-required', reasonCode: 'upgrade-required' });
  });

  it('parses acp:agy without turning it into Pi or accepting unknown executors', () => {
    expect(parseRunnerReference('acp:agy')).toEqual({ protocol: 'acp', type: 'agy' });
    expect(parseRunnerReference('pi:pi')).toEqual({ protocol: 'pi', type: 'pi' });
    expect(parseRunnerReference('pi')).toEqual({ protocol: 'pi', type: 'pi' });
    // AGY is ACP-only, unknown types/protocols are refused, and Pi is not an ACP executor.
    expect(parseRunnerReference('pi:agy')).toBeUndefined();
    expect(parseRunnerReference('agy')).toBeUndefined();
    expect(parseRunnerReference('acp:unknown')).toBeUndefined();
    expect(parseRunnerReference('bogus:agy')).toBeUndefined();
    expect(parseRunnerReference('acp:pi')).toBeUndefined();
    expect(parseRunnerReference('')).toBeUndefined();
  });

  it('reports AGY unavailable until a trusted executable is enrolled and probed', async () => {
    const capability = await probeAgyAcpCapability({
      executable: null,
      supervisor: unsandboxedSupervisor(),
      policyFor: () => { throw new Error('no policy without an installed AGY'); },
    });
    expect(capability).toMatchObject({
      id: 'agy', protocol: 'acp', status: 'unavailable',
      lifecycle: { installed: false, probed: false, authenticated: 'unknown', verified: false },
      argv: [ 'acp' ],
    });
    expect(isExternalAgentRuntimeSelectable(capability)).toBe(false);
  });

  it('declares an installed CLI without ACP as update-required and never verified', async () => {
    fs.mkdirSync(TEST_DATA_ROOT, { recursive: true });
    const synthetic = materializeSyntheticAgy(TEST_DATA_ROOT, 'no-acp', { loadSession: false, acp: false });
    const supervisor = unsandboxedSupervisor();
    const capability = await probeAgyAcpCapability({
      executable: createTrustedAgyExecutable({
        executable: synthetic.executable, sha256: synthetic.sha256, version: synthetic.version,
      }),
      supervisor,
      policyFor: () => synthetic.policy,
    });
    expect(capability.status).toBe('update-required');
    expect(capability.reason).toMatch(/update AGY/iu);
    expect(capability.reasonCode).toBe('capability-missing');
    expect(capability.lifecycle).toMatchObject({ installed: true, probed: false, verified: false });
    expect(isExternalAgentRuntimeSelectable(capability)).toBe(false);
    // Only the sandboxed help probe ran; no plain CLI fallback turn was started.
    expect(supervisor.launched).toHaveLength(1);
    expect(supervisor.launched[0].args).toEqual([ 'acp', '--help' ]);
  });

  it('classifies a fail-closed sandbox block as an isolation failure without exposing its message', async () => {
    fs.mkdirSync(TEST_DATA_ROOT, { recursive: true });
    const synthetic = materializeSyntheticAgy(TEST_DATA_ROOT, 'sandbox-blocked', { loadSession: true });
    const blocker: Pick<AgentProcessSupervisor, 'launch'> = {
      async launch() {
        return {
          status: 'blocked', code: 'sandbox-unavailable', technology: 'seatbelt',
          message: 'seatbelt profile could not be applied for /Users/private/workspace: Operation not permitted',
          details: 'stderr: /Users/private/workspace/secret.txt TOKEN=leak',
        };
      },
    };
    const capability = await probeAgyAcpCapability({
      executable: createTrustedAgyExecutable({
        executable: synthetic.executable, sha256: synthetic.sha256, version: synthetic.version,
      }),
      supervisor: blocker,
      policyFor: () => synthetic.policy,
    });
    expect(capability).toMatchObject({ status: 'unavailable', reasonCode: 'isolation-failed' });
    expect(JSON.stringify(capability)).toContain('/Users/private/workspace');
    // The declaration may keep an internal diagnostic, but the task projection must not.
    const [ status ] = new AgentRuntimeRegistry(stubBackend('pi'), [
      { id: 'agy', backend: stubBackend('agy'), capability },
    ]).taskExecutorStatuses();
    expect(status.reason).toEqual({ code: 'isolation-failed' });
    expect(JSON.stringify(status)).not.toContain('/Users/private/workspace');
    expect(JSON.stringify(status)).not.toContain('TOKEN');
    expect(JSON.stringify(status)).not.toContain('stderr');
  });

  it('accepts the legacy stdout help page and still requires the real initialize handshake', async () => {
    fs.mkdirSync(TEST_DATA_ROOT, { recursive: true });
    const synthetic = materializeSyntheticAgy(TEST_DATA_ROOT, 'help-stdout', {
      loadSession: true, helpStream: 'stdout',
    });
    const supervisor = unsandboxedSupervisor();
    const capability = await probeAgyAcpCapability({
      executable: createTrustedAgyExecutable({
        executable: synthetic.executable, sha256: synthetic.sha256, version: synthetic.version,
      }),
      supervisor,
      policyFor: () => synthetic.policy,
    });
    expect(capability).toMatchObject({
      status: 'available',
      lifecycle: { installed: true, probed: true, authenticated: 'unknown', verified: false },
    });
    // The help probe is not the capability gate: the immutable ACP argv ran too.
    expect(supervisor.launched.map((entry) => entry.args)).toEqual([
      [ 'acp', '--help' ],
      [ 'acp' ],
    ]);
  });

  it.each(['agy', 'agy.real'])('accepts the %s stderr help page and reports the real initialize result', async executableName => {
    fs.mkdirSync(TEST_DATA_ROOT, { recursive: true });
    const stderrHelp = `Usage: ${executableName} acp [flags]\n\nStart the Agent Client Protocol (ACP) stdio server\n\n`
      + 'Flags:\n  --login                           Log in with Google interactively, then exit (ACP terminal auth)\n';
    const synthetic = materializeSyntheticAgy(TEST_DATA_ROOT, `help-stderr-${executableName}`, {
      loadSession: true, helpStream: 'stderr', helpText: stderrHelp, executableName,
    });
    const supervisor = unsandboxedSupervisor();
    const capability = await probeAgyAcpCapability({
      executable: createTrustedAgyExecutable({
        executable: synthetic.executable, sha256: synthetic.sha256, version: synthetic.version,
      }),
      supervisor,
      policyFor: () => synthetic.policy,
    });
    expect(isExternalAgentRuntimeSelectable(capability)).toBe(true);
    expect(capability).toMatchObject({
      status: 'available',
      lifecycle: { installed: true, probed: true, authenticated: 'unknown', verified: false },
      capabilities: [ 'acp.initialize', 'acp.prompt', 'acp.cancel', 'acp.session_load' ],
      missingCapabilities: [],
    });
    expect(supervisor.launched.map((entry) => entry.args)).toEqual([
      [ 'acp', '--help' ],
      [ 'acp' ],
    ]);
  });

  it('drains a stderr help stream larger than a pipe buffer without blocking the probe', async () => {
    fs.mkdirSync(TEST_DATA_ROOT, { recursive: true });
    // 256 KiB of unrelated stderr before the usage line: a probe that only
    // consumes stdout would deadlock on the full stderr pipe.
    const synthetic = materializeSyntheticAgy(TEST_DATA_ROOT, 'help-stderr-noisy', {
      loadSession: true,
      helpStream: 'stderr',
      helpText: 'Usage: agy acp [flags]\n\nStart the Agent Client Protocol (ACP) stdio server\n',
      helpStderrPaddingBytes: 256 * 1024,
    });
    const supervisor = unsandboxedSupervisor();
    const capability = await probeAgyAcpCapability({
      executable: createTrustedAgyExecutable({
        executable: synthetic.executable, sha256: synthetic.sha256, version: synthetic.version,
      }),
      supervisor,
      timeoutMs: 10_000,
      policyFor: () => synthetic.policy,
    });
    expect(capability.status).toBe('available');
    expect(supervisor.launched.map((entry) => entry.args)).toEqual([
      [ 'acp', '--help' ],
      [ 'acp' ],
    ]);
  });

  it.each([
    ['unknown-command', 'unknown command "acp"'],
    ['different-executable', 'Usage: agy.real.backup acp [flags]'],
  ])('rejects unrelated stderr help: %s', async (name, helpText) => {
    fs.mkdirSync(TEST_DATA_ROOT, { recursive: true });
    const synthetic = materializeSyntheticAgy(TEST_DATA_ROOT, `help-${name}`, {
      loadSession: true,
      executableName: 'agy.real',
      helpStream: 'stderr',
      helpText: `${helpText}\n`,
      helpExit: 0,
    });
    const supervisor = unsandboxedSupervisor();
    const capability = await probeAgyAcpCapability({
      executable: createTrustedAgyExecutable({
        executable: synthetic.executable, sha256: synthetic.sha256, version: synthetic.version,
      }),
      supervisor,
      policyFor: () => synthetic.policy,
    });
    expect(capability.status).toBe('update-required');
    expect(capability.lifecycle).toMatchObject({ installed: true, probed: false, verified: false });
    // No initialize launch: a diagnostic is not a capability gate pass.
    expect(supervisor.launched.map((entry) => entry.args)).toEqual([ [ 'acp', '--help' ] ]);
  });

  it('does not accept a stderr help page when the help probe exits non-zero', async () => {
    fs.mkdirSync(TEST_DATA_ROOT, { recursive: true });
    const synthetic = materializeSyntheticAgy(TEST_DATA_ROOT, 'help-stderr-nonzero', {
      loadSession: true,
      helpStream: 'stderr',
      // Official AGY prints the page and then exits 1 for an undefined flag.
      helpText: 'Usage: agy acp [flags]\n\nFlags:\n  --login  Log in with Google\n\n'
        + 'Error: flags provided but not defined: -bogus\n',
      helpExit: 1,
    });
    const supervisor = unsandboxedSupervisor();
    const capability = await probeAgyAcpCapability({
      executable: createTrustedAgyExecutable({
        executable: synthetic.executable, sha256: synthetic.sha256, version: synthetic.version,
      }),
      supervisor,
      policyFor: () => synthetic.policy,
    });
    expect(capability.status).toBe('update-required');
    expect(capability.lifecycle).toMatchObject({ installed: true, probed: false, verified: false });
    expect(supervisor.launched.map((entry) => entry.args)).toEqual([ [ 'acp', '--help' ] ]);
  });

  it('keeps the real initialize handshake as a hard gate after a valid stderr help page', async () => {
    fs.mkdirSync(TEST_DATA_ROOT, { recursive: true });
    const synthetic = materializeSyntheticAgy(TEST_DATA_ROOT, 'help-stderr-no-initialize', {
      loadSession: true,
      helpStream: 'stderr',
      helpText: 'Usage: agy acp [flags]\n\nStart the Agent Client Protocol (ACP) stdio server\n',
    });
    // A CLI whose help page passes but whose ACP transport never answers must
    // not be declared available.
    const supervisor = unsandboxedSupervisor();
    const terminating: typeof supervisor = {
      launched: supervisor.launched,
      async launch(policy) {
        const launch = await supervisor.launch(policy);
        if (launch.status === 'launched' && policy.descriptor.args.length === 1) {
          void launch.terminate('SIGKILL');
        }
        return launch;
      },
    };
    const capability = await probeAgyAcpCapability({
      executable: createTrustedAgyExecutable({
        executable: synthetic.executable, sha256: synthetic.sha256, version: synthetic.version,
      }),
      supervisor: terminating,
      timeoutMs: 2_000,
      policyFor: () => synthetic.policy,
    });
    // The handshake never answered: this is an unconfirmed probe, not a version
    // or capability fact. The runner stays unselectable.
    expect(capability.status).toBe('unavailable');
    expect(capability.reasonCode).toBe('probe-inconclusive');
    expect(capability.reason).toMatch(/could not confirm/iu);
    expect(capability.lifecycle).toMatchObject({ installed: true, probed: false, verified: false });
    expect(isExternalAgentRuntimeSelectable(capability)).toBe(false);
  });

  it('does not claim isolation failure when an admitted help probe times out', async () => {
    fs.mkdirSync(TEST_DATA_ROOT, { recursive: true });
    const synthetic = materializeSyntheticAgy(TEST_DATA_ROOT, 'help-timeout', {
      loadSession: true, helpStream: 'stderr',
      helpText: 'Usage: agy acp [flags]\n\nStart the Agent Client Protocol (ACP) stdio server\n',
      helpDelayMs: 60_000,
    });
    const capability = await probeAgyAcpCapability({
      executable: createTrustedAgyExecutable({
        executable: synthetic.executable, sha256: synthetic.sha256, version: synthetic.version,
      }),
      supervisor: unsandboxedSupervisor(),
      timeoutMs: 400,
      policyFor: () => synthetic.policy,
    });
    // The supervisor admitted the launch, so the OS sandbox is not the cause.
    expect(capability).toMatchObject({
      status: 'unavailable', reasonCode: 'probe-inconclusive',
      lifecycle: { installed: true, probed: false, verified: false },
    });
    expect(capability.reason).toMatch(/timed out/iu);
    expect(isExternalAgentRuntimeSelectable(capability)).toBe(false);
  });

  it('reports a proven unsupported ACP protocol version as an upgrade, not an unconfirmed probe', async () => {
    fs.mkdirSync(TEST_DATA_ROOT, { recursive: true });
    const synthetic = materializeSyntheticAgy(TEST_DATA_ROOT, 'protocol-v2', {
      loadSession: true, protocolVersion: 2,
    });
    const capability = await probeAgyAcpCapability({
      executable: createTrustedAgyExecutable({
        executable: synthetic.executable, sha256: synthetic.sha256, version: synthetic.version,
      }),
      supervisor: unsandboxedSupervisor(),
      policyFor: () => synthetic.policy,
    });
    expect(capability).toMatchObject({
      status: 'update-required', reasonCode: 'upgrade-required',
      lifecycle: { installed: true, probed: false, verified: false },
    });
    expect(isExternalAgentRuntimeSelectable(capability)).toBe(false);
  });

  it('declares a probed ACP CLI available and records missing negotiated capabilities honestly', async () => {
    fs.mkdirSync(TEST_DATA_ROOT, { recursive: true });
    const synthetic = materializeSyntheticAgy(TEST_DATA_ROOT, 'compatible-no-load', {
      loadSession: true, advertiseUnknown: true,
    });
    const capability = await probeAgyAcpCapability({
      executable: createTrustedAgyExecutable({
        executable: synthetic.executable, sha256: synthetic.sha256, version: synthetic.version,
      }),
      supervisor: unsandboxedSupervisor(),
      policyFor: (argv) => ({
        ...synthetic.policy,
        // The probe must overwrite any caller-provided descriptor argv.
        descriptor: { ...synthetic.policy.descriptor, args: [ ...argv, '--forged-pod-arg' ] },
      }),
    });
    expect(isExternalAgentRuntimeSelectable(capability)).toBe(true);
    expect(capability).toMatchObject({
      status: 'available',
      argv: [ 'acp' ],
      lifecycle: { installed: true, probed: true, authenticated: 'unknown', verified: false },
      capabilities: [ 'acp.initialize', 'acp.prompt', 'acp.cancel', 'acp.session_load' ],
      missingCapabilities: [],
    });
    // Unknown advertised capabilities are reported, not guessed as execution paths.
    expect(capability.unsupportedCapabilities).toEqual([ 'experimentalFutureThing' ]);
  });

  it('refuses forged argv and executors inside a writable workspace', async () => {
    fs.mkdirSync(TEST_DATA_ROOT, { recursive: true });
    const synthetic = materializeSyntheticAgy(TEST_DATA_ROOT, 'forged', { loadSession: true });

    expect(agyAcpDescriptorViolation({
      id: 'agy-acp', executable: synthetic.executable, sha256: synthetic.sha256,
      version: { args: [ '--version' ], expected: synthetic.version },
      args: [ 'acp', '--dangerously-skip-permissions' ],
    })).toMatch(/argv must be exactly/iu);
    expect(agyAcpDescriptorViolation({
      id: 'agy-acp', executable: synthetic.executable, sha256: synthetic.sha256,
      version: { args: [ '--version' ], expected: synthetic.version },
      args: [ 'exec' ],
    })).toMatch(/argv must be exactly/iu);
    expect(agyAcpDescriptorViolation({
      id: 'agy-acp', executable: synthetic.executable, sha256: synthetic.sha256,
      version: { args: [ '--version' ], expected: synthetic.version },
      args: [ 'acp' ], companions: [{ executable: synthetic.executable, sha256: synthetic.sha256 }],
    })).toMatch(/companion executables/iu);
    expect(agyAcpDescriptorViolation({
      id: 'agy-acp', executable: 'agy', sha256: synthetic.sha256,
      version: { args: [ '--version' ], expected: synthetic.version },
      args: [ 'acp' ],
    })).toMatch(/absolute path/iu);

    expect(() => createTrustedAgyExecutable({
      executable: path.join(synthetic.policy.workdir, 'agy'),
      sha256: synthetic.sha256,
      version: synthetic.version,
      writableRoots: [ synthetic.policy.bindings.workspaceRoot ],
    })).toThrow(/writable workspace/iu);

    // The runtime refuses caller argv instead of silently dropping it.
    const runtime = new AcpAgentRuntime({
      supervised: {
        resolveLaunch: () => ({ policy: synthetic.policy, nativeSession: inMemoryNativeSession() }),
        supervisor: unsandboxedSupervisor(),
      },
    });
    const events: AgentRuntimeEvent[] = [];
    for await (const event of runtime.start({
      runId: 'forged-run', threadId: 'thread-forged', prompt: 'hello', conversation: [],
      config: {
        workspace: `file://localhost${synthetic.policy.workdir}`,
        runner: { protocol: 'acp', type: 'agy', argv: [ '/bin/sh', '-c', 'id' ] },
      },
    })) events.push(event);
    expect(events).toEqual([{ type: 'error', message: 'The installed ACP executor does not accept caller-supplied argv' }]);
    expect(AGY_ACP_ARGV).toEqual([ 'acp' ]);
  });

  it('selects a registered AGY backend only with a probed declaration and keeps Pi/legacy behavior', async () => {
    const pi = stubBackend('pi');
    const agy = stubBackend('agy');
    const registry = new AgentRuntimeRegistry(pi, [
      { id: 'agy', backend: agy, capability: availableAgyDeclaration() },
    ]);
    await expect(runRegistry(registry, { protocol: 'acp', type: 'agy' }))
      .resolves.toEqual([{ type: 'text', text: 'agy' }]);
    await expect(runRegistry(registry, { protocol: 'pi', type: 'codex' }))
      .resolves.toEqual([{ type: 'text', text: 'pi' }]);
    expect(agy.start).toHaveBeenCalledTimes(1);
    expect(pi.start).toHaveBeenCalledTimes(1);

    // Missing declaration: AGY stays unavailable instead of falling back to Pi.
    const undeclared = new AgentRuntimeRegistry(pi, [{ id: 'agy', backend: stubBackend('unused') }]);
    await expect(runRegistry(undeclared, { protocol: 'acp', type: 'agy' }))
      .resolves.toEqual([{
        type: 'error',
        message: 'The selected executor has not been verified for ACP support',
      }]);
    expect(pi.start).toHaveBeenCalledTimes(1);

    // Unknown executor type and pi:agy are refused without invoking any backend.
    const unknown = new AgentRuntimeRegistry(pi, [{ id: 'agy', backend: stubBackend('unused'), capability: availableAgyDeclaration() }]);
    await expect(runRegistry(unknown, { protocol: 'acp', type: 'unknown' as never }))
      .resolves.toEqual([{ type: 'error', message: 'The selected execution runtime is unavailable' }]);
    await expect(runRegistry(unknown, { protocol: 'pi', type: 'agy' }))
      .resolves.toEqual([{
        type: 'error', message: 'The selected executor requires ACP',
      }]);
    expect(pi.start).toHaveBeenCalledTimes(1);
  });

  it('exposes executor capabilities without synthetic models', () => {
    const registry = new AgentRuntimeRegistry(stubBackend('pi'), [
      { id: 'agy', backend: stubBackend('agy'), capability: availableAgyDeclaration() },
      { id: 'claude', backend: stubBackend('claude') },
    ]);
    const catalog = registry.listCapabilities();
    expect(catalog.map((entry) => entry.id)).toEqual([ 'agy', 'claude' ]);
    expect(catalog[0]).toMatchObject({ status: 'available', protocol: 'acp', lifecycle: { verified: false } });
    expect(catalog[1]).toMatchObject({ status: 'unavailable', missingCapabilities: [ 'acp.initialize', 'acp.prompt', 'acp.cancel' ] });
    // No provider/model fields exist on an executor declaration.
    for (const entry of catalog) {
      expect(entry).not.toHaveProperty('provider');
      expect(entry).not.toHaveProperty('model');
    }
  });

  it('runs the registered AGY fixture through the existing OS sandbox and ACP transport when the host can certify it', async (ctx) => {
    fs.mkdirSync(TEST_DATA_ROOT, { recursive: true });
    const synthetic = materializeSyntheticAgy(TEST_DATA_ROOT, 'sandboxed', { loadSession: true });
    const trusted = createTrustedAgyExecutable({
      executable: synthetic.executable, sha256: synthetic.sha256, version: synthetic.version,
      writableRoots: [ synthetic.policy.bindings.workspaceRoot ],
    });
    const supervisor = new AgentProcessSupervisor();
    const capability = await probeAgyAcpCapability({
      executable: trusted,
      supervisor,
      policyFor: () => synthetic.policy,
    });
    if (capability.status !== 'available') {
      // A host that advertises a launcher but cannot apply it (e.g. a nested or
      // denied Seatbelt) must block, never run the fixture unisolated.
      expect(capability.status).toBe('unavailable');
      expect(capability.reason).toMatch(/probe-failed|unsupported-platform/iu);
      expect(capability.lifecycle).toMatchObject({ probed: false, verified: false });
      fs.rmSync(synthetic.root, { recursive: true, force: true });
      ctx.skip();
      return;
    }
    expect(capability.lifecycle).toMatchObject({ installed: true, probed: true, verified: false });
    expect(isExternalAgentRuntimeSelectable(capability)).toBe(true);

    const runtime = new AcpAgentRuntime({
      supervised: {
        resolveLaunch: () => ({ policy: synthetic.policy, nativeSession: inMemoryNativeSession() }),
        validateDescriptor: descriptor => agyAcpDescriptorViolation(descriptor, trusted),
        supervisor,
      },
    });
    const events: AgentRuntimeEvent[] = [];
    for await (const event of runtime.start({
      runId: 'sandboxed-run', threadId: 'thread-sandboxed', prompt: 'hello', conversation: [],
      config: {
        workspace: `file://localhost${synthetic.policy.workdir}`,
        runner: { protocol: 'acp', type: 'agy' },
      },
    })) events.push(event);
    expect(events).toEqual([{ type: 'text', text: 'agy:hello' }]);
  }, 120_000);
});

describe.runIf(AgentProcessSupervisor.detectCapability().supported)('sandboxed ACP downgrade acceptance', () => {
  const cases = [
    { id: 'agy', scenario: 'no-subcommand', acp: false, protocolVersion: 1 },
    { id: 'agy', scenario: 'protocol-mismatch', acp: true, protocolVersion: 2 },
    { id: 'agy', scenario: 'no-session-restore', acp: true, protocolVersion: 1 },
    { id: 'claude', scenario: 'protocol-mismatch', acp: true, protocolVersion: 2 },
    { id: 'claude', scenario: 'no-session-restore', acp: true, protocolVersion: 1 },
  ] as const;
  for (const { id, scenario, acp, protocolVersion } of cases) {
    it(`reports ${id} ${scenario} from an actual supervised subprocess`, async (ctx) => {
      const synthetic = materializeSyntheticAgy(TEST_DATA_ROOT, `supervised-${id}-${scenario}`, {
        acp, loadSession: false, protocolVersion, adapter: id === 'claude',
      });
      const supervisor = new AgentProcessSupervisor();
      let capability: ExternalAgentRuntimeCapability;
      if (id === 'claude') {
        const adapter = path.join(path.dirname(synthetic.executable), 'claude-agent-acp');
        const cli = path.join(path.dirname(adapter), 'claude');
        fs.renameSync(synthetic.executable, adapter);
        fs.writeFileSync(cli, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
        capability = await probeClaudeAcpCapability({
          supervisor, policy: synthetic.policy, bundle: {
            adapter: { executable: adapter, sha256: sha256(adapter) },
            cli: { executable: cli, sha256: sha256(cli) },
            version: synthetic.version,
          },
        });
      } else {
        capability = await probeAgyAcpCapability({
          executable: createTrustedAgyExecutable({
            executable: synthetic.executable, sha256: synthetic.sha256, version: synthetic.version,
            writableRoots: [synthetic.policy.bindings.workspaceRoot],
          }),
          supervisor, policyFor: () => synthetic.policy,
        });
      }
      const route = new AgentRuntimeRegistry(stubBackend('pi'), [{
        id, capability, backend: stubBackend(id),
      }]);
      expect(route.hasRestorableRuntime(id)).toBe(false);
      const [status] = route.taskExecutorStatuses();
      expect(status).toMatchObject({ installed: true, verified: false, quota: null, authenticated: 'unknown' });
      if (status.reason?.code === 'isolation-failed') {
        expect(status).toMatchObject({ probed: false, availability: 'unavailable' });
        ctx.skip();
        return;
      }
      if (scenario === 'no-session-restore') {
        expect(capability.missingCapabilities).toContain('acp.session_load');
        expect(status).toMatchObject({ probed: true, availability: 'unverified', sessionRestore: 'single-turn' });
      } else {
        expect(route.hasProbedRuntime(id)).toBe(false);
        expect(status.availability).toBe('update-required');
        expect(status).not.toHaveProperty('sessionRestore');
        expect(status.reason).toEqual({ code: scenario === 'no-subcommand' ? 'capability-missing' : 'upgrade-required' });
      }
    }, 25_000);
  }
});
