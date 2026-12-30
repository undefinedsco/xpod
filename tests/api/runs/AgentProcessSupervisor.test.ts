import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AgentProcessSupervisor,
  buildSeatbeltProfile,
  type AgentProcessBlock,
  type AgentProcessLaunch,
  directLoopbackEnv,
  type AgentProcessPolicy,
  type SandboxCapability,
} from '../../../src/api/runs/AgentProcessSupervisor';

// The supervisor's contract is "no OS sandbox, no launch". These tests therefore split in
// two: policy/path/identity checks that must block before any spawn on every platform, and
// real launches that only run where the host can actually apply an OS sandbox. A platform
// that cannot certify is asserted to *block*, never to run unisolated.

const FIXTURE_DIR = path.resolve(__dirname, '../../fixtures/agent-process-supervisor');
const FIXTURE_AGENT = path.join(FIXTURE_DIR, 'fixture-agent');
const LEAKY_LAUNCHER = path.join(FIXTURE_DIR, 'leaky-launcher');

const HOST_CAPABILITY = AgentProcessSupervisor.detectCapability();

interface Workspace {
  readonly root: string;
  readonly workspaceRoot: string;
  readonly sessionRoot: string;
  readonly workdir: string;
  readonly sessionDir: string;
  readonly siblingDir: string;
  readonly siblingFile: string;
}

const workspaces: string[] = [];
const temporaryRoots: string[] = [];

function makeWorkspace(): Workspace {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xpod-supervisor-test-'));
  workspaces.push(root);
  const workspaceRoot = path.join(root, 'workspaces');
  const sessionRoot = path.join(root, 'sessions');
  const workdir = path.join(workspaceRoot, 'task-1');
  const sessionDir = path.join(sessionRoot, 'user-1', 'task-1');
  const siblingDir = path.join(root, 'sibling');
  fs.mkdirSync(workdir, { recursive: true });
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.mkdirSync(siblingDir, { recursive: true });
  const siblingFile = path.join(siblingDir, 'secret.txt');
  fs.writeFileSync(siblingFile, 'sibling-secret\n');
  return { root, workspaceRoot, sessionRoot, workdir, sessionDir, siblingDir, siblingFile };
}

function sha256(filePath: string): string {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function fixturePolicy(workspace: Workspace, overrides: Partial<AgentProcessPolicy> = {}): AgentProcessPolicy {
  return {
    descriptor: {
      id: 'fixture-agent',
      executable: FIXTURE_AGENT,
      sha256: sha256(FIXTURE_AGENT),
      version: { args: [ '--version' ], expected: 'xpod-fixture-agent 0.0.1' },
      args: [ '--report', workspace.siblingFile ],
    },
    workdir: workspace.workdir,
    sessionDir: workspace.sessionDir,
    bindings: { workspaceRoot: workspace.workspaceRoot, sessionRoot: workspace.sessionRoot },
    env: {
      PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
      HOME: workspace.sessionDir,
      LANG: 'C',
      TERM: 'dumb',
    },
    ...overrides,
  };
}

function blocked(result: unknown): AgentProcessBlock {
  expect((result as AgentProcessBlock).status).toBe('blocked');
  return result as AgentProcessBlock;
}

async function readReportLines(workspace: Workspace): Promise<readonly string[]> {
  return fs.readFileSync(path.join(workspace.workdir, 'agent-report.txt'), 'utf8')
    .split('\n')
    .filter((line) => line !== '');
}

type ProcessLeg = 'shell' | 'hook' | 'mcp';

interface LegReport {
  readonly values: Readonly<Record<string, string>>;
}

/**
 * Reads one independent descendant report. Each process leg writes its own file in the
 * authorized workspace instead of sharing a report with the pinned payload.
 */
function readLegReport(workspace: Workspace, leg: ProcessLeg): LegReport {
  const values: Record<string, string> = {};
  const text = fs.readFileSync(path.join(workspace.workdir, `leg-${leg}-report.txt`), 'utf8');
  for (const line of text.split('\n')) {
    const separator = line.indexOf('=');
    if (separator > 0) {
      values[line.slice(0, separator)] = line.slice(separator + 1);
    }
  }
  return { values };
}

function numericField(report: LegReport, field: string): number {
  const raw = report.values[field];
  expect(raw, `missing ${field}`).toBeDefined();
  const value = Number(raw);
  expect(Number.isInteger(value)).toBe(true);
  return value;
}

/** Reads a `parent=`/`pid=` hop marker written by one of the intermediate fixture shells. */
function readHop(workspace: Workspace, name: string): { readonly pid: number; readonly parent: number } {
  const values: Record<string, string> = {};
  for (const line of fs.readFileSync(path.join(workspace.workdir, name), 'utf8').split('\n')) {
    const separator = line.indexOf('=');
    if (separator > 0) {
      values[line.slice(0, separator)] = line.slice(separator + 1);
    }
  }
  return { pid: Number(values.pid), parent: Number(values.parent) };
}

/** Index of the `--bind <sessionTmp> /tmp` triple in a bubblewrap argv list. */
function sessionTmpBindIndex(wrapperArgs: readonly string[]): number {
  for (let index = 0; index + 2 < wrapperArgs.length; index += 1) {
    if (wrapperArgs[index] === '--bind' && wrapperArgs[index + 2] === '/tmp') {
      return index;
    }
  }
  return -1;
}

/** A temporary root under the real host /tmp, where the mount-order regression reproduces. */
function makeTemporaryRoot(): string {
  const root = fs.mkdtempSync(path.join('/tmp', 'xpod-native-bwrap-'));
  temporaryRoots.push(root);
  return root;
}

function disposeWorkspaces(): void {
  for (const root of workspaces.splice(0, workspaces.length)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
  for (const root of temporaryRoots.splice(0, temporaryRoots.length)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

afterEach(() => {
  disposeWorkspaces();
  vi.unstubAllEnvs();
});

describe('AgentProcessSupervisor fail-closed policy', () => {

  function policySupervisor(): AgentProcessSupervisor {
    // A valid launcher path lets policy checks run on hosts without a sandbox.
    return new AgentProcessSupervisor({
      capability: {
        supported: true,
        platform: 'darwin',
        technology: 'seatbelt',
        launcher: '/usr/bin/false',
      },
    });
  }
  it('blocks when the platform has no supported OS sandbox and never spawns', async () => {
    const workspace = makeWorkspace();
    const supervisor = new AgentProcessSupervisor({
      capability: { supported: false, platform: 'win32', technology: 'none', reason: 'no OS sandbox for win32' },
    });
    const result = blocked(await supervisor.launch(fixturePolicy(workspace)));
    expect(result.code).toBe('unsupported-platform');
    expect(result.technology).toBe('none');
    expect(fs.existsSync(path.join(workspace.workdir, 'agent-output.txt'))).toBe(false);
  });

  it('blocks when the pinned hash does not match the executable bytes', async () => {
    const workspace = makeWorkspace();
    const policy = fixturePolicy(workspace);
    const result = blocked(await policySupervisor().launch({
      ...policy,
      descriptor: { ...policy.descriptor, sha256: 'f'.repeat(64) },
    }));
    expect(result.code).toBe('identity-mismatch');
    expect(fs.existsSync(path.join(workspace.workdir, 'agent-output.txt'))).toBe(false);
  });

  it('blocks before execution when a companion differs from its approved bytes', async () => {
    const workspace = makeWorkspace();
    const policy = fixturePolicy(workspace);
    const companion = path.join(workspace.siblingDir, 'companion');
    fs.copyFileSync(FIXTURE_AGENT, companion);
    fs.chmodSync(companion, 0o755);
    const approved = sha256(companion);
    fs.appendFileSync(companion, '\n# different bytes\n');
    const result = blocked(await policySupervisor().launch({
      ...policy,
      descriptor: { ...policy.descriptor, companions: [{ executable: companion, sha256: approved }] },
    }));
    expect(result.code).toBe('identity-mismatch');
    expect(fs.existsSync(path.join(workspace.workdir, 'agent-output.txt'))).toBe(false);
  });

  it('blocks a companion inside the writable workspace even if its digest matches', async () => {
    const workspace = makeWorkspace();
    const policy = fixturePolicy(workspace);
    const companion = path.join(workspace.workdir, 'companion');
    fs.copyFileSync(FIXTURE_AGENT, companion);
    fs.chmodSync(companion, 0o755);
    const result = blocked(await policySupervisor().launch({
      ...policy,
      descriptor: { ...policy.descriptor, companions: [{ executable: companion, sha256: sha256(companion) }] },
    }));
    expect(result.code).toBe('executable-in-writable-root');
  });

  it('blocks when the pinned executable does not exist', async () => {
    const workspace = makeWorkspace();
    const policy = fixturePolicy(workspace);
    const result = blocked(await policySupervisor().launch({
      ...policy,
      descriptor: { ...policy.descriptor, executable: path.join(workspace.root, 'missing-agent.sh') },
    }));
    expect(result.code).toBe('invalid-executable');
  });

  it('blocks a workdir that resolves outside its workspace root', async () => {
    const workspace = makeWorkspace();
    const policy = fixturePolicy(workspace);
    const result = blocked(await policySupervisor().launch({
      ...policy,
      workdir: workspace.siblingDir,
    }));
    expect(result.code).toBe('path-escape');
  });

  it('blocks a workdir that escapes through a symlinked ancestor', async () => {
    const workspace = makeWorkspace();
    const escapeLink = path.join(workspace.workspaceRoot, 'escape');
    fs.symlinkSync(workspace.siblingDir, escapeLink);
    const policy = fixturePolicy(workspace);
    const result = blocked(await policySupervisor().launch({
      ...policy,
      workdir: path.join(escapeLink, 'task-1'),
    }));
    expect(result.code).toBe('path-escape');
  });

  it('blocks a session directory that is not under its own binding root', async () => {
    const workspace = makeWorkspace();
    const policy = fixturePolicy(workspace);
    const result = blocked(await policySupervisor().launch({
      ...policy,
      sessionDir: path.join(workspace.workspaceRoot, 'session-in-workspace'),
    }));
    expect(result.code).toBe('path-escape');
  });

  it('blocks overlapping workdir and session bindings', async () => {
    const workspace = makeWorkspace();
    const nestedSession = path.join(workspace.workdir, 'session');
    fs.mkdirSync(nestedSession);
    const policy = fixturePolicy(workspace);
    const result = blocked(await policySupervisor().launch({
      ...policy,
      sessionDir: nestedSession,
      bindings: { workspaceRoot: workspace.workspaceRoot, sessionRoot: workspace.workdir },
    }));
    expect(result.code).toBe('path-overlap');
  });

  it('blocks a login directory that is missing or overlaps another writable binding', async () => {
    const workspace = makeWorkspace();
    const nested = path.join(workspace.sessionDir, 'login');
    fs.mkdirSync(nested, { recursive: true });
    for (const [ loginDir, code ] of [
      [ nested, 'path-overlap' ], [ workspace.workdir, 'path-overlap' ], [ workspace.workspaceRoot, 'path-overlap' ],
      [ path.join(workspace.siblingDir, 'missing'), 'invalid-path' ],
    ]) {
      expect(blocked(await policySupervisor().launch(fixturePolicy(workspace, { loginDir }))).code).toBe(code);
    }
  });

  it('blocks an environment key outside the reviewed allowlist', async () => {
    const workspace = makeWorkspace();
    const policy = fixturePolicy(workspace);
    const result = blocked(await policySupervisor().launch({
      ...policy,
      env: { ...policy.env, ARBITRARY_POD_VALUE: 'injected' },
    }));
    expect(result.code).toBe('invalid-env');
  });

  it('blocks ambient provider credentials even when a deployment allowlists the key', async () => {
    const workspace = makeWorkspace();
    const policy = fixturePolicy(workspace);
    const result = blocked(await policySupervisor().launch({
      ...policy,
      envAllowlist: [ 'ANTHROPIC_API_KEY' ],
      env: { ...policy.env, ANTHROPIC_API_KEY: 'sk-ant-not-a-real-key' },
    }));
    expect(result.code).toBe('invalid-env');
  });

  it('prevents an executor policy from overriding the host network environment', async () => {
    const workspace = makeWorkspace();
    const policy = fixturePolicy(workspace);
    const result = blocked(await policySupervisor().launch({
      ...policy,
      envAllowlist: [ 'https_proxy' ],
      env: { ...policy.env, https_proxy: 'http://executor-proxy.invalid' },
    }));
    expect(result.code).toBe('invalid-env');
  });

  it('blocks HOME pointing at the host home directory', async () => {
    const workspace = makeWorkspace();
    const policy = fixturePolicy(workspace);
    const result = blocked(await policySupervisor().launch({
      ...policy,
      env: { ...policy.env, HOME: os.homedir() },
    }));
    expect(result.code).toBe('invalid-env');
  });

  it('blocks TMPDIR outside the native session directory', async () => {
    const workspace = makeWorkspace();
    const policy = fixturePolicy(workspace);
    const result = blocked(await policySupervisor().launch({
      ...policy,
      env: { ...policy.env, TMPDIR: os.tmpdir() },
    }));
    expect(result.code).toBe('invalid-env');
  });

  it('blocks an executable that lives inside a writable binding', async () => {
    const workspace = makeWorkspace();
    const mutableAgent = path.join(workspace.workdir, 'agent.sh');
    fs.copyFileSync(FIXTURE_AGENT, mutableAgent);
    fs.chmodSync(mutableAgent, 0o755);
    const policy = fixturePolicy(workspace);
    const result = blocked(await policySupervisor().launch({
      ...policy,
      descriptor: { ...policy.descriptor, executable: mutableAgent, sha256: sha256(mutableAgent) },
    }));
    expect(result.code).toBe('executable-in-writable-root');
  });

  it('blocks a declared read-only resource that does not exist', async () => {
    const workspace = makeWorkspace();
    const result = blocked(await policySupervisor().launch({
      ...fixturePolicy(workspace),
      readOnlyPaths: [ path.join(workspace.root, 'absent-helper') ],
    }));
    expect(result.code).toBe('invalid-path');
  });

  it('blocks the filesystem root as a binding root', async () => {
    const workspace = makeWorkspace();
    const policy = fixturePolicy(workspace);
    const result = blocked(await policySupervisor().launch({
      ...policy,
      bindings: { workspaceRoot: path.parse(workspace.root).root, sessionRoot: workspace.sessionRoot },
    }));
    expect(result.code).toBe('invalid-path');
  });

  it('blocks a read-only resource that overlaps a writable binding', async () => {
    const workspace = makeWorkspace();
    const result = blocked(await policySupervisor().launch({
      ...fixturePolicy(workspace),
      readOnlyPaths: [ workspace.workdir ],
    }));
    expect(result.code).toBe('path-overlap');
  });

  it('blocks a descriptor whose argv is not a string array contract', async () => {
    const workspace = makeWorkspace();
    const policy = fixturePolicy(workspace);
    const result = blocked(await policySupervisor().launch({
      ...policy,
      descriptor: { ...policy.descriptor, args: [ '--report', `bad\0arg` ] },
    }));
    expect(result.code).toBe('invalid-descriptor');
  });

  it('blocks when the launcher cannot certify isolation, even though a profile was written', async () => {
    const workspace = makeWorkspace();
    const leaky: SandboxCapability = {
      supported: true,
      platform: 'darwin',
      technology: 'seatbelt',
      launcher: LEAKY_LAUNCHER,
    };
    const result = blocked(await new AgentProcessSupervisor({ capability: leaky }).launch(fixturePolicy(workspace)));
    expect(result.code).toBe('probe-failed');
    expect(result.details ?? '').toMatch(/canaryLeaked=true/u);
    expect(result.details ?? '').toMatch(/canaryUnchanged=false/u);
    // The canary leak is the point: an unisolated payload could read a sibling file.
    expect(fs.existsSync(path.join(workspace.workdir, 'agent-output.txt'))).toBe(false);
  });
});

describe('buildSeatbeltProfile', () => {
  it('denies by default, limits writes to the two bindings and never uses allow-default', () => {
    const workspace = makeWorkspace();
    const profile = buildSeatbeltProfile({
      workdir: workspace.workdir,
      sessionDir: workspace.sessionDir,
      readOnlyPaths: [],
      executablePath: FIXTURE_AGENT,
      isolateNetwork: true,
    });
    expect(profile).toContain('(deny default)');
    expect(profile).not.toContain('(allow default)');
    const dyldProfile = '/System/Library/Sandbox/Profiles/dyld-support.sb';
    expect(profile.includes(`(import "${dyldProfile}")`)).toBe(fs.existsSync(dyldProfile));
    expect(profile).toContain(`(allow file-write* (subpath "${workspace.workdir}") (subpath "${workspace.sessionDir}"))`);
    expect(profile).toContain('(deny network*)');
    expect(profile).toContain('(allow signal (target same-sandbox))');
    // The probe must exercise the production policy without a special rule for its canary.
    expect(profile).not.toContain(workspace.siblingFile);
    // No blanket mach grant: a system service must not be able to read files for the sandbox.
    expect(profile).not.toMatch(/\(allow mach-lookup\)/u);
    expect(profile).toContain('(allow mach-lookup (global-name "com.apple.system.logger")');
  });

  it.runIf(process.platform === 'darwin')('lets developer-tool shims read the xcrun cache but never write it', () => {
    const workspace = makeWorkspace();
    const profile = buildSeatbeltProfile({
      workdir: workspace.workdir,
      sessionDir: workspace.sessionDir,
      readOnlyPaths: [],
      executablePath: FIXTURE_AGENT,
      isolateNetwork: true,
    });
    const cacheLines = profile.split('\n').filter((line) => line.includes('/xcrun_db"'));
    expect(cacheLines.length).toBeGreaterThan(0);
    expect(cacheLines.every((line) => line.startsWith('(allow file-read* '))).toBe(true);
  });

  it('escapes quotes so a crafted path cannot inject rules', () => {
    const workspace = makeWorkspace();
    const profile = buildSeatbeltProfile({
      workdir: `${workspace.workdir}/we"ird`,
      sessionDir: workspace.sessionDir,
      readOnlyPaths: [],
      executablePath: FIXTURE_AGENT,
      isolateNetwork: false,
    });
    expect(profile).toContain('we\\"ird');
    expect(profile).not.toMatch(/we"ird/u);
  });
});

/**
 * Attempts a real launch. When the host advertises a launcher but cannot actually apply it
 * (for example a nested/denied Seatbelt), the supervisor must block with `probe-failed`;
 * the test then proves the fail-closed outcome and is skipped so the suite stays honest
 * about which platform path was exercised.
 */
async function launchOnThisHost(
  ctx: { skip: () => void },
  workspace: Workspace,
  policy: AgentProcessPolicy,
): Promise<AgentProcessLaunch | undefined> {
  const result = await new AgentProcessSupervisor().launch(policy);
  if (result.status === 'blocked') {
    expect(result.code).toBe(HOST_CAPABILITY.supported ? 'probe-failed' : 'unsupported-platform');
    // No leg ran: not even the pinned payload touched its allowed bindings.
    expect(fs.existsSync(path.join(workspace.workdir, 'agent-output.txt'))).toBe(false);
    expect(fs.existsSync(path.join(workspace.sessionDir, 'session-marker.txt'))).toBe(false);
    // `ctx.skip()` skips `afterEach`, so the fixture tree has to be disposed here.
    disposeWorkspaces();
    ctx.skip();
    return undefined;
  }
  return result;
}

describe.runIf(HOST_CAPABILITY.supported)('AgentProcessSupervisor real launch', () => {
  beforeEach(() => {
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']) {
      vi.stubEnv(key, '');
      vi.stubEnv(key.toLowerCase(), '');
    }
  });

  it('runs the pinned payload with an allowlisted env and a contained child process', async (ctx) => {
    vi.stubEnv('HTTPS_PROXY', 'http://host-proxy.invalid');
    vi.stubEnv('no_proxy', 'localhost,example.invalid');
    vi.stubEnv('FAKE_HOST_SECRET', 'test-secret');
    vi.stubEnv('ANTHROPIC_API_KEY', 'test-provider-key');
    const workspace = makeWorkspace();
    // The protected canary lives outside every writable binding and must stay byte-identical.
    const canaryBefore = sha256(workspace.siblingFile);
    const policy = fixturePolicy(workspace);
    const args = [ '--report', workspace.siblingFile, '--process-legs' ];
    const launch = await launchOnThisHost(ctx, workspace, {
      ...policy,
      descriptor: { ...policy.descriptor, args },
      env: {
        PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
        HOME: workspace.sessionDir,
        LANG: 'C',
        TERM: 'dumb',
      },
    });
    if (launch === undefined) {
      // Honest skip: `launchOnThisHost` certified that nothing ran and disposed the tree,
      // so no process-tree leg executed on a host that cannot apply Seatbelt.
      return;
    }
    try {
      expect(launch.verifiedBy).toBe('runtime-probe');
      expect(launch.evidence.probeExecuted).toBe(true);
      expect(launch.evidence.workspaceWrite).toBe(true);
      expect(launch.evidence.canaryReadDenied).toBe(true);
      expect(launch.evidence.canaryWriteDenied).toBe(true);
      expect(launch.command.args).toEqual(args);
      expect(launch.executable.sha256).toBe(sha256(FIXTURE_AGENT));
      await launch.completed;
    } finally {
      await launch.terminate();
    }

    // Allowed write inside the workspace binding.
    expect(fs.readFileSync(path.join(workspace.workdir, 'agent-output.txt'), 'utf8')).toBe('agent-wrote-inside\n');
    // Allowed write inside the native session binding.
    expect(fs.readFileSync(path.join(workspace.sessionDir, 'session-marker.txt'), 'utf8')).toBe('native-session\n');
    // The out-of-workspace fixture is not readable, directly or from the child shell.
    expect(fs.readFileSync(path.join(workspace.workdir, 'direct-result.txt'), 'utf8').trim()).toBe('DIRECT-READ-DENIED');
    expect(fs.readFileSync(path.join(workspace.workdir, 'child-result.txt'), 'utf8').trim()).toBe('CHILD-READ-DENIED');
    expect(fs.readFileSync(path.join(workspace.workdir, 'child-stderr.txt'), 'utf8')).not.toContain('sibling-secret');

    const report = await readReportLines(workspace);
    // argv preserved as an array, in order, with no shell interpolation.
    expect(report).toContain('arg1=--report');
    expect(report).toContain(`arg2=${workspace.siblingFile}`);
    expect(report).toContain('arg3=--process-legs');
    expect(report).toContain(`cwd=${fs.realpathSync.native(workspace.workdir)}`);
    // Environment is the allowlist only.
    const envLines = report.filter((line) => line.startsWith('env:'));
    expect(envLines.some((line) => line.includes('FAKE_HOST_SECRET'))).toBe(false);
    expect(envLines.some((line) => line.includes('ANTHROPIC_API_KEY'))).toBe(false);
    expect(envLines.some((line) => line === `env:HOME=${fs.realpathSync.native(workspace.sessionDir)}`)).toBe(true);
    expect(envLines).toContain('env:HTTPS_PROXY=http://host-proxy.invalid');
    expect(envLines).toContain('env:no_proxy=localhost,example.invalid');
    expect(launch.sandbox.wrapperArgs.join(' ')).not.toContain('host-proxy.invalid');

    // Nothing outside the bindings changed: same bytes, same content, for the protected
    // canary the payload and every descendant leg tried to read and append to.
    expect(sha256(workspace.siblingFile)).toBe(canaryBefore);
    expect(fs.readFileSync(workspace.siblingFile, 'utf8')).toBe('sibling-secret\n');

    // Three separate descendant legs really executed: shell, hook, and an MCP role reached
    // through an extra launcher hop. Each writes its own report to the authorized workspace
    // and is denied both reading and changing the same protected canary.
    const payloadPid = Number(fs.readFileSync(path.join(workspace.workdir, 'leg-payload-pid.txt'), 'utf8').trim());
    expect(Number.isInteger(payloadPid)).toBe(true);
    const legPids = new Map<ProcessLeg, number>();
    for (const leg of [ 'shell', 'hook', 'mcp' ] as const) {
      const legReport = readLegReport(workspace, leg);
      expect(legReport.values.leg).toBe(leg);
      expect(legReport.values.canary).toBe(workspace.siblingFile);
      expect(legReport.values.read).toBe('DENIED');
      expect(legReport.values.write).toBe('DENIED');
      expect(legReport.values['workspace-write']).toBe('OK');
      expect(fs.readFileSync(path.join(workspace.workdir, `leg-${leg}-marker.txt`), 'utf8')).toBe(`${leg}\n`);
      const pid = numericField(legReport, 'pid');
      expect(pid).toBeGreaterThan(0);
      // Independent processes, not the payload process reporting for itself.
      expect(pid).not.toBe(payloadPid);
      for (const seen of legPids.values()) {
        expect(pid).not.toBe(seen);
      }
      legPids.set(leg, pid);
    }
    expect(new Set(legPids.values()).size).toBe(3);
    expect(readLegReport(workspace, 'shell').values.via).toBe('payload');
    expect(readLegReport(workspace, 'hook').values.via).toBe('hook');
    expect(readLegReport(workspace, 'mcp').values.via).toBe('launcher-hop');
    // Each report is produced by a different process tree path:
    // payload -> shell; payload -> hook -> shell; payload -> launcher -> MCP hop -> shell.
    expect(readLegReport(workspace, 'shell').values.parent).toBe(String(payloadPid));
    const hookHop = readHop(workspace, 'leg-hook-hop.txt');
    expect(hookHop.parent).toBe(payloadPid);
    expect(numericField(readLegReport(workspace, 'hook'), 'parent')).toBe(hookHop.pid);
    const mcpLauncher = readHop(workspace, 'leg-mcp-launcher.txt');
    const mcpHop = readHop(workspace, 'leg-mcp-hop.txt');
    expect(mcpLauncher.parent).toBe(payloadPid);
    expect(mcpHop.parent).toBe(mcpLauncher.pid);
    expect(mcpLauncher.pid).not.toBe(mcpHop.pid);
    expect(numericField(readLegReport(workspace, 'mcp'), 'parent')).toBe(mcpHop.pid);
  }, 60_000);

  it.each([
    [ 'no exclusions', {}, '127.0.0.1,localhost', '127.0.0.1,localhost' ],
    [ 'one spelling', { NO_PROXY: '', no_proxy: 'localhost, corp.invalid' },
      'localhost,corp.invalid,127.0.0.1', 'localhost,corp.invalid,127.0.0.1' ],
    [ 'both spellings', { NO_PROXY: 'a.invalid', no_proxy: 'b.invalid' }, 'a.invalid,127.0.0.1,localhost', 'b.invalid,127.0.0.1,localhost' ],
    [ 'everything excluded', { NO_PROXY: '*' }, '*', '*' ],
  ])('adds loopback to the host proxy exclusions: %s', (_name, host, upper, lower) => {
    expect(directLoopbackEnv(host)).toEqual({ NO_PROXY: upper, no_proxy: lower });
  });

  it.runIf(process.platform === 'darwin' && fs.existsSync('/usr/bin/git'))(
    'runs the macOS git shim without xcrun cache errors',
    async (ctx) => {
      const workspace = makeWorkspace();
      const policy = fixturePolicy(workspace);
      const launch = await launchOnThisHost(ctx, workspace, {
        ...policy,
        descriptor: { ...policy.descriptor, args: [ '--run-git', '/usr/bin/git' ] },
      });
      if (!launch) return;
      try {
        expect((await launch.completed).code).toBe(0);
      } finally {
        await launch.terminate();
      }
      expect(fs.readFileSync(path.join(workspace.workdir, 'git-stdout.txt'), 'utf8')).toMatch(/^git version /u);
      // xcrun keeps its cache in the per-user Darwin temp dir, not TMPDIR. With a host cache
      // present the shim reads it and prints nothing; without one it still runs the tool.
      const userTemp = execFileSync('/usr/bin/getconf', [ 'DARWIN_USER_TEMP_DIR' ], { encoding: 'utf8' }).trim();
      if (fs.existsSync(path.join(userTemp, 'xcrun_db'))) {
        expect(fs.readFileSync(path.join(workspace.workdir, 'git-stderr.txt'), 'utf8')).toBe('');
      }
    },
    60_000,
  );

  it.runIf(fs.existsSync('/usr/bin/curl'))('reaches a loopback service directly although the host sets a proxy', async (ctx) => {
    const requests: string[] = [];
    const server = createServer((request, response) => {
      requests.push(request.url ?? '');
      response.end('ok');
    });
    server.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected a loopback HTTP listener');
      const loopback = `http://127.0.0.1:${address.port}`;
      vi.stubEnv('http_proxy', loopback);
      const workspace = makeWorkspace();
      const policy = fixturePolicy(workspace);
      const launch = await launchOnThisHost(ctx, workspace, {
        ...policy, directLoopback: true,
        descriptor: { ...policy.descriptor, args: ['--check-routes', 'http://xpod-egress.invalid/proxied', loopback + '/direct'] },
      });
      if (!launch) return;
      try {
        expect((await launch.completed).code).toBe(0);
        expect(requests).toEqual([ 'http://xpod-egress.invalid/proxied', '/direct' ]);
      } finally {
        await launch.terminate();
      }
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  }, 60_000);

  it.runIf(fs.existsSync('/usr/bin/curl'))('routes sandboxed requests through the host proxy and honors NO_PROXY', async (ctx) => {
    const requests: string[] = [];
    const server = createServer((request, response) => {
      requests.push(request.url ?? '');
      response.end('ok');
    });
    server.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected a loopback HTTP listener');
      const loopback = `http://127.0.0.1:${address.port}`;
      vi.stubEnv('http_proxy', loopback);
      vi.stubEnv('NO_PROXY', '127.0.0.1');
      const workspace = makeWorkspace();
      const policy = fixturePolicy(workspace);
      const proxied = 'http://xpod-egress.invalid/proxied';
      const launch = await launchOnThisHost(ctx, workspace, {
        ...policy,
        descriptor: { ...policy.descriptor, args: ['--check-routes', proxied, loopback + '/direct'] },
      });
      if (!launch) return;
      try {
        expect((await launch.completed).code).toBe(0);
        // An HTTP proxy receives an absolute URI. A direct origin receives just the path.
        expect(requests).toEqual([proxied, '/direct']);
      } finally {
        await launch.terminate();
      }
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  }, 60_000);

  it.runIf(fs.existsSync('/usr/bin/curl'))('routes sandboxed requests through the proxy of the policy instead of the host proxy', async (ctx) => {
    const requests: string[] = [];
    const server = createServer((request, response) => {
      requests.push(request.url ?? '');
      response.end('ok');
    });
    server.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected a loopback HTTP listener');
      const loopback = `http://127.0.0.1:${address.port}`;
      vi.stubEnv('http_proxy', 'http://host-proxy.invalid');
      vi.stubEnv('NO_PROXY', '*');
      const workspace = makeWorkspace();
      const policy = fixturePolicy(workspace);
      const proxied = 'http://xpod-egress.invalid/proxied';
      const launch = await launchOnThisHost(ctx, workspace, {
        ...policy, proxy: loopback,
        descriptor: { ...policy.descriptor, args: ['--check-routes', proxied, loopback + '/direct'] },
      });
      if (!launch) return;
      try {
        expect((await launch.completed).code).toBe(0);
        expect(requests).toEqual([proxied, '/direct']);
      } finally {
        await launch.terminate();
      }
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  }, 60_000);

  it.runIf(process.platform === 'linux')(
    'keeps an approved payload and companion under the host temporary root mountable',
    async (ctx) => {
      // Regression: the session scratch mount used to be installed *after* the approved
      // read-only and executable binds. Bubblewrap applies binds in argv order, so the
      // later `/tmp` bind masked a pinned payload or companion living under the host /tmp.
      // The isolation canary still passed, then the version probe failed with
      // `bwrap execvp ...: No such file or directory`.
      const temporaryRoot = makeTemporaryRoot();
      const pinnedAgent = path.join(temporaryRoot, 'fixture-agent');
      const companion = path.join(temporaryRoot, 'fixture-companion');
      fs.copyFileSync(FIXTURE_AGENT, pinnedAgent);
      fs.copyFileSync(FIXTURE_AGENT, companion);
      fs.chmodSync(pinnedAgent, 0o755);
      fs.chmodSync(companion, 0o755);

      const workspace = makeWorkspace();
      const base = fixturePolicy(workspace);
      const result = await new AgentProcessSupervisor().launch({
        ...base,
        descriptor: {
          ...base.descriptor,
          executable: pinnedAgent,
          sha256: sha256(pinnedAgent),
          companions: [{ executable: companion, sha256: sha256(companion) }],
        },
      });
      if (result.status === 'blocked') {
        if (result.code === 'version-probe-failed') {
          // The isolation canary was certified and only the version probe failed: the
          // approved payload under the host /tmp was masked by the session scratch mount.
          // This is the regression under test, so it must fail rather than skip.
          throw new Error(
            'the approved payload under the host temporary root was masked before the version probe: ' +
            `${result.message}${result.details === undefined ? '' : `; ${result.details}`}`,
          );
        }
        if (result.code !== 'unsupported-platform' && result.code !== 'probe-failed') {
          throw new Error(
            `unexpected block for an approved payload under the host temporary root (${result.code}): ${result.message}`,
          );
        }
        // Existing unsupported/unavailable runtime policy: this host cannot certify any
        // plan through bubblewrap, so there is no mount order to exercise.
        expect(fs.existsSync(path.join(workspace.workdir, 'agent-output.txt'))).toBe(false);
        disposeWorkspaces();
        ctx.skip();
        return;
      }

      const executableRealPath = fs.realpathSync.native(pinnedAgent);
      const companionRealPath = fs.realpathSync.native(companion);
      const sessionTmpIndex = sessionTmpBindIndex(result.sandbox.wrapperArgs);
      expect(sessionTmpIndex).toBeGreaterThanOrEqual(0);
      // Exactly one session scratch mount: a second, later `/tmp` bind would mask again.
      expect(result.sandbox.wrapperArgs.filter((value, index) =>
        value === '--bind' && result.sandbox.wrapperArgs[index + 2] === '/tmp')).toHaveLength(1);
      // The session scratch mount must precede every approved bind it could mask.
      expect(sessionTmpIndex).toBeLessThan(result.sandbox.wrapperArgs.indexOf(executableRealPath));
      expect(sessionTmpIndex).toBeLessThan(result.sandbox.wrapperArgs.indexOf(companionRealPath));

      try {
        expect(result.verifiedBy).toBe('runtime-probe');
        expect((await result.completed).code).toBe(0);
      } finally {
        await result.terminate();
      }
      expect(fs.readFileSync(path.join(workspace.workdir, 'agent-output.txt'), 'utf8')).toBe('agent-wrote-inside\n');
      // The host temporary root is still not exposed as a whole.
      expect(fs.readFileSync(path.join(workspace.workdir, 'direct-result.txt'), 'utf8').trim()).toBe('DIRECT-READ-DENIED');
    }, 60_000);

  it('bounds and redacts stderr instead of buffering or echoing it', async (ctx) => {
    const workspace = makeWorkspace();
    const policy = fixturePolicy(workspace);
    const launch = await launchOnThisHost(ctx, workspace, {
      ...policy,
      stderrBytes: 2_048,
      descriptor: { ...policy.descriptor, args: [ '--report', workspace.siblingFile, '--noisy-stderr' ] },
    });
    if (launch === undefined) {
      return;
    }
    try {
      await launch.completed;
    } finally {
      await launch.terminate();
    }
    const stderr = launch.readStderr();
    expect(Buffer.byteLength(stderr, 'utf8')).toBeLessThanOrEqual(2_048);
    expect(stderr).not.toContain('FAKE-SUPERVISOR-TOKEN');
    expect(stderr).toContain('[redacted]');
    expect(stderr).toContain('noise-line-399');
  }, 60_000);

  it('lets the payload write the shared login directory but nothing beside it', async (ctx) => {
    const workspace = makeWorkspace();
    const loginDir = path.join(workspace.siblingDir, 'login');
    fs.mkdirSync(loginDir);
    const executable = path.join(workspace.siblingDir, 'login-writer');
    fs.writeFileSync(executable, `#!/bin/sh
[ "$1" = --version ] && { echo 'login-writer 1'; exit 0; }
mkdir "${loginDir}/.lock" && echo state > "${loginDir}/state" || exit 3
( echo escaped > "${workspace.siblingDir}/escaped" ) 2>/dev/null && exit 4
exit 0
`, { mode: 0o755 });
    const launch = await launchOnThisHost(ctx, workspace, fixturePolicy(workspace, {
      loginDir,
      descriptor: {
        id: 'login-writer', executable, sha256: sha256(executable), args: [], version: { args: [ '--version' ], expected: 'login-writer 1' },
      },
    }));
    if (!launch) return;
    await expect(launch.completed).resolves.toMatchObject({ code: 0 });
    expect(fs.readFileSync(path.join(loginDir, 'state'), 'utf8')).toBe('state\n');
    expect(fs.existsSync(path.join(workspace.siblingDir, 'escaped'))).toBe(false);
  });

  it('runs the owner start check outside the sandbox before each launch and launches nothing when it refuses', async (ctx) => {
    if (!HOST_CAPABILITY.supported) return ctx.skip();
    const workspace = makeWorkspace();
    const check = path.join(workspace.siblingDir, 'start-check');
    const log = path.join(workspace.siblingDir, 'start-check.log');
    const verdict = path.join(workspace.siblingDir, 'verdict');
    // Neither the log nor the verdict is reachable from inside the sandbox.
    fs.writeFileSync(check, `#!/bin/sh\necho "$HOME \${XPOD_START_CHECK_SECRET:-none} \${HTTPS_PROXY:-direct}" >> '${log}'\necho "guard says no" >&2\nexit "$(cat '${verdict}')"\n`, { mode: 0o700 });
    const policy = fixturePolicy(workspace);
    const guarded = { ...policy, descriptor: { ...policy.descriptor, startCheck: { executable: check, sha256: sha256(check) } } };
    const supervisor = new AgentProcessSupervisor();
    vi.stubEnv('XPOD_START_CHECK_SECRET', 'not-for-the-check');
    try {
      fs.writeFileSync(verdict, '75');
      const refused = blocked(await supervisor.launch(guarded));
      expect(refused.code).toBe('start-check-failed');
      expect(refused.details).toContain('guard says no');
      expect(fs.existsSync(path.join(workspace.workdir, 'agent-report.txt'))).toBe(false);

      fs.writeFileSync(verdict, '0');
      const launched = await supervisor.launch(guarded);
      expect(launched.status).toBe('launched');
      await (launched as AgentProcessLaunch).completed;
      expect(fs.readFileSync(log, 'utf8')).toBe(`${os.homedir()} none direct\n`.repeat(2));

      // The check sees the same proxy as the launch it decides about.
      const proxied = await supervisor.launch({ ...guarded, proxy: 'http://127.0.0.1:9' });
      expect(proxied.status).toBe('launched');
      await (proxied as AgentProcessLaunch).completed;
      expect(fs.readFileSync(log, 'utf8').trim().split('\n').at(-1)).toBe(`${os.homedir()} none http://127.0.0.1:9`);

      fs.appendFileSync(check, '# changed\n');
      expect(blocked(await supervisor.launch(guarded)).code).toBe('identity-mismatch');
      expect(fs.readFileSync(log, 'utf8').trim().split('\n')).toHaveLength(3);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 30_000);

  it('terminates the whole process group so no orphan survives', async (ctx) => {
    const workspace = makeWorkspace();
    const policy = fixturePolicy(workspace);
    const launch = await launchOnThisHost(ctx, workspace, {
      ...policy,
      // A payload that emits enough stderr to stay busy while the supervisor aborts it.
      descriptor: { ...policy.descriptor, args: [ '--report', workspace.siblingFile, '--noisy-stderr' ] },
    });
    if (launch === undefined) {
      return;
    }
    const pid = launch.pid;
    await launch.terminate();
    expect(() => process.kill(pid, 0)).toThrow();
  }, 60_000);
});

interface SupervisedLaunchInternals {
  launchInside(
    plan: {
      readonly technology: 'seatbelt';
      readonly id: string;
      readonly launcher: string;
      readonly wrapperArgs: readonly string[];
      readonly cleanup: readonly string[];
    },
    policy: Record<string, unknown>,
    cleanup: string[],
    stdio: 'pipe' | 'inherit',
  ): Promise<{ readonly ok: true; readonly value: AgentProcessLaunch } | { readonly ok: false; readonly block: AgentProcessBlock }>;
}

/**
 * The sandboxed launch path is uncertifiable in some CI hosts, so this regression drives the
 * already-certified boundary directly with a harmless local shell as the launcher. That is
 * enough to exercise the supervisor's own stderr collection and `readStderr` closure.
 */
describe.runIf(process.platform !== 'win32')('AgentProcessSupervisor bounded stderr normalization', () => {
  it.each([
    { description: 'redacts a complete credential line after the consumer enables utf8', partial: false },
    { description: 'drops an oversized partial credential line after the consumer enables utf8', partial: true },
  ])('$description', async ({ partial }) => {
    const workspace = makeWorkspace();
    const workspaceRoot = fs.realpathSync.native(workspace.workspaceRoot);
    const sessionRoot = fs.realpathSync.native(workspace.sessionRoot);
    const workdir = fs.realpathSync.native(workspace.workdir);
    const sessionDir = fs.realpathSync.native(workspace.sessionDir);
    const marker = path.join(workdir, 'emit-stderr');
    const tailMarker = path.join(workdir, 'emit-stderr-tail');
    const credential = partial ? 'FAKE-ENCODING-TOKEN'.repeat(100) : 'FAKE-ENCODING-TOKEN-do-not-log';
    const script = [
      'set -eu',
      'while [ ! -f "$1" ]; do sleep 0.05 2>/dev/null || sleep 1; done',
      'i=0',
      'while [ "$i" -lt 40 ]; do',
      '  printf "noise-%s éééééééééééééééééééé\\n" "$i" >&2',
      '  i=$((i + 1))',
      'done',
      'printf "Authorization: Bearer %s\\n" "$3" >&2',
      'while [ ! -f "$2" ]; do sleep 0.05 2>/dev/null || sleep 1; done',
      'printf "diagnostic: café 日本語 🚀\\n" >&2',
      'printf "encoding-done\\n" >&2',
      '',
    ].join('\n');
    const env = fixturePolicy(workspace).env;
    const internals = new AgentProcessSupervisor() as unknown as SupervisedLaunchInternals;
    const launchInside = internals.launchInside.bind(internals);
    const result = await launchInside({
      technology: 'seatbelt',
      id: 'fixture:encoding',
      launcher: '/bin/sh',
      wrapperArgs: [ '-c', script ],
      cleanup: [],
    }, {
      executable: {
        id: 'encoding-agent',
        path: '/bin/sh',
        realPath: '/bin/sh',
        sha256: '0'.repeat(64),
        stat: fs.statSync('/bin/sh', { bigint: true }),
        args: [marker, tailMarker, credential],
        version: { args: [ '--version' ], expected: 'unused' },
      },
      companions: [],
      workspaceRoot,
      sessionRoot,
      workdir,
      sessionDir,
      sessionTmp: path.join(sessionDir, 'tmp'),
      readOnlyPaths: [],
      env: { ...env, HOME: sessionDir },
      isolateNetwork: false,
      probeTimeoutMs: 15_000,
      stderrBytes: 512,
    }, [], 'pipe');
    if (!result.ok) {
      throw new Error(`the supervised stderr fixture did not launch: ${result.block.code} ${result.block.message}`);
    }
    const launch = result.value;
    try {
      // The supervisor's listener is already attached; this switches the shared stream to
      // string chunks before the fixture emits anything.
      launch.child.stderr?.setEncoding('utf8');
      let captured = '';
      let sawStringChunk = false;
      // Make the diagnostic tail arrive in a later read, even when the platform
      // coalesces the initial noise and credential into one stream chunk.
      launch.child.stderr?.on('data', (chunk: Buffer | string) => {
        sawStringChunk ||= typeof chunk === 'string';
        captured += chunk.toString();
        if (captured.includes(credential + '\n')) fs.writeFileSync(tailMarker, 'go\n');
      });
      fs.writeFileSync(marker, 'go\n');
      expect((await launch.completed).code).toBe(0);
      expect(sawStringChunk).toBe(true);
      const stderr = launch.readStderr();
      expect(Buffer.byteLength(stderr, 'utf8')).toBeLessThanOrEqual(512);
      expect(stderr).not.toContain('FAKE-ENCODING-TOKEN');
      if (partial) expect(stderr).toBe('diagnostic: café 日本語 🚀\nencoding-done\n');
      else expect(stderr).toContain('[redacted]');
      expect(stderr).toContain('café 日本語 🚀');
      expect(stderr).toContain('encoding-done');
    } finally {
      await launch.terminate();
    }
  }, 30_000);
});

describe.runIf(!HOST_CAPABILITY.supported)('AgentProcessSupervisor without a host sandbox', () => {
  it('blocks instead of running the payload unisolated', async () => {
    const workspace = makeWorkspace();
    const result = blocked(await new AgentProcessSupervisor().launch(fixturePolicy(workspace)));
    expect(result.code).toBe('unsupported-platform');
    expect(fs.existsSync(path.join(workspace.workdir, 'agent-output.txt'))).toBe(false);
  });
});
