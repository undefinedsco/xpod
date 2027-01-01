import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { AgentProcessLaunch, AgentProcessPolicy } from '../../../src/api/runs/AgentProcessSupervisor';
import {
  loginReviewedAcpExecutor, nativeAcpRuntimeRoot, reviewedClaudeAcpExecutor, reviewedCodexAcpExecutor, type ReviewedAcpLoginSupervisor,
} from '../../../src/api/runs/createReviewedAcpInstallation';
import { nativeAcpDeviceStorageRoot, nativeAcpScopeStorageDirectory } from '../../../src/api/runs/InstalledAcpDevices';
import { LocalStorageLock } from '../../../src/api/runs/PiDurableStorageLock';
import type { RunProjectionScope } from '../../../src/api/runs/RunProjectionOutbox';

// These tests never run the official client and never read a real credential. They
// exercise the program-owned status readback with a local fake supervisor and
// synthetic status documents only.

const testDataDir = path.resolve('.test-data', 'native-acp-login-readback');
const scope: RunProjectionScope = {
  webId: 'https://issuer.test/account#me',
  podIri: 'https://pod.test/alice/',
  deviceId: 'mini-readback-fixture',
};
const workspace = `${scope.podIri}work/`;

interface Fixture {
  reviewRoot: string;
  workdir: string;
  executor: ReturnType<typeof reviewedClaudeAcpExecutor>;
}

const roots: string[] = [];

async function fixture(): Promise<Fixture> {
  await mkdir(testDataDir, { recursive: true });
  const root = await realpath(await mkdtemp(path.join(testDataDir, 'readback-')));
  roots.push(root);
  const reviewRoot = path.join(root, 'review');
  const workdir = path.join(root, 'workspace');
  await mkdir(reviewRoot, { mode: 0o700 });
  await mkdir(workdir);
  const adapter = path.join(root, 'claude-agent-acp');
  const cli = path.join(root, 'claude');
  for (const executable of [adapter, cli]) await writeFile(executable, '', { mode: 0o700 });
  // The descriptor only needs pinned-shaped values; the fake supervisor never hashes.
  const pin = (executable: string) => ({ executable, sha256: createHash('sha256').update(executable).digest('hex') });
  return {
    reviewRoot, workdir,
    executor: reviewedClaudeAcpExecutor({ adapter: pin(adapter), cli: pin(cli), version: '2.1.268 (Claude Code)' }),
  };
}

interface StatusReply {
  code: number | null;
  stdout?: string;
  stderr?: string;
  neverCompletes?: boolean;
}

interface FakeSupervisorOptions {
  /** Builds the status reply from the exact policy the login readback supplied. */
  status?(policy: AgentProcessPolicy): StatusReply;
  login?(policy: AgentProcessPolicy): Promise<void>;
}

/** Store the stdin stream so tests can prove the piped probe consumed no terminal input. */
const handles: { stdin: PassThrough; terminated: boolean }[] = [];

function fakeSupervisor(options: FakeSupervisorOptions = {}) {
  const interactive: AgentProcessPolicy[] = [];
  const status: AgentProcessPolicy[] = [];
  const supervisor: ReviewedAcpLoginSupervisor = {
    async launchInteractive(policy) {
      interactive.push(policy);
      await options.login?.(policy);
      return launchHandle({ code: 0, stdout: '' });
    },
    async launch(policy) {
      status.push(policy);
      const reply = options.status?.(policy) ?? { code: 0 };
      return launchHandle(reply);
    },
  };
  return { supervisor, interactive, status };
}

function launchHandle(reply: StatusReply): AgentProcessLaunch {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdin = new PassThrough();
  const handle = { stdin, terminated: false };
  handles.push(handle);
  let settle!: (value: { code: number | null; signal: NodeJS.Signals | null }) => void;
  const completed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    settle = resolve;
  });
  const terminate = async (): Promise<void> => {
    handle.terminated = true;
    stdout.destroy();
    settle({ code: null, signal: 'SIGTERM' });
  };
  setImmediate(() => {
    if (reply.neverCompletes) return;
    if (reply.stdout !== undefined) stdout.write(reply.stdout);
    stdout.end();
    stderr.end(reply.stderr);
    settle({ code: reply.code, signal: null });
  });
  return {
    status: 'launched', technology: 'seatbelt', isolation: 'os-sandbox', verifiedBy: 'runtime-probe',
    evidence: {
      plan: 'fixture', probeExecuted: true, workspaceWrite: true, canaryReadDenied: true, canaryWriteDenied: true,
    },
    executable: {
      id: 'claude-acp', path: '/fixture', realPath: '/fixture', sha256: '0'.repeat(64), version: 'fixture',
    },
    command: { path: '/fixture', args: [] },
    sandbox: { launcher: 'fixture', wrapperArgs: [] },
    child: { stdout, stderr, stdin } as unknown as AgentProcessLaunch['child'],
    pid: 1,
    readStderr: () => '',
    terminate,
    completed,
  };
}

function statusDocument(configDirectory: string, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', configDirectory, ...overrides });
}

async function login(f: Fixture, supervisor: ReviewedAcpLoginSupervisor,
  signal = new AbortController().signal, statusTimeoutMs?: number, account?: string) {
  return loginReviewedAcpExecutor({
    reviewRoot: f.reviewRoot, scope, workspace, workdir: f.workdir, account,
    executor: f.executor, signal, revalidate: async () => undefined, supervisor, statusTimeoutMs,
  });
}

afterAll(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('native Claude login completion readback', () => {
  it('confirms only a documented claude.ai login in the exact programmed native home', async () => {
    const f = await fixture();
    handles.length = 0;
    const fake = fakeSupervisor({ status: policy => ({ code: 0, stdout: statusDocument(policy.env.CLAUDE_CONFIG_DIR) }) });
    await expect(login(f, fake.supervisor)).resolves.toBeUndefined();
    expect(fake.interactive).toHaveLength(1);
    expect(fake.status).toHaveLength(1);
    const [ interactive, readback ] = [ fake.interactive[0]!, fake.status[0]! ];
    expect(interactive.descriptor.args).toEqual([ '--cli', 'auth', 'login' ]);
    expect(readback.descriptor.args).toEqual([ '--cli', 'auth', 'status' ]);
    // Same sandbox policy, scratch cwd, exact native home and explicit config directory.
    expect(readback.workdir).toBe(interactive.workdir);
    expect(readback.sessionDir).toBe(interactive.sessionDir);
    // The login adds TERM for the interactive client; everything else is identical.
    const { TERM: _term, ...loginEnvironment } = interactive.env;
    expect(readback.env).toEqual(loginEnvironment);
    // The login itself lands outside this workspace's native home, where every workspace finds it.
    expect(path.dirname(interactive.env.CLAUDE_SECURESTORAGE_CONFIG_DIR!)).toBe(interactive.loginDir);
    expect(readback.loginDir).toBe(interactive.loginDir);
    expect(path.relative(interactive.sessionDir, interactive.loginDir!)).toMatch(/^\.\./u);
    expect(interactive.env.TERM).toBe('xterm-256color');
    expect(readback.envAllowlist).toEqual(interactive.envAllowlist);
    expect(readback.bindings).toEqual(interactive.bindings);
    expect(readback.descriptor.sha256).toBe(interactive.descriptor.sha256);
    // The piped probe closed stdin and consumed no interactive input.
    expect(handles.at(-1)?.stdin.writableEnded).toBe(true);
  });

  it('signs Codex in with a device code and accepts only its ChatGPT login', async () => {
    const f = await fixture();
    const base = path.dirname(f.workdir);
    const files = {
      node: path.join(base, 'node'), cli: path.join(base, 'codex'),
      entry: path.join(base, 'node_modules/@agentclientprotocol/codex-acp/dist/index.js'),
    };
    await mkdir(path.dirname(files.entry), { recursive: true });
    await writeFile(path.resolve(files.entry, '../../package.json'), '{}');
    for (const file of Object.values(files)) await writeFile(file, '', { mode: 0o700 });
    const pin = (executable: string) => ({ executable, sha256: createHash('sha256').update(executable).digest('hex') });
    const codex = {
      ...f, executor: reviewedCodexAcpExecutor({ node: pin(files.node), entry: pin(files.entry), cli: pin(files.cli), version: '1.2.3' }),
    };
    const signedIn = fakeSupervisor({
      login: async policy => { await writeFile(path.join(policy.env.CODEX_HOME, 'auth.json'), 'synthetic', { mode: 0o600 }); },
      status: () => ({ code: 0, stderr: 'Logged in using ChatGPT\n' }),
    });
    await login(codex, signedIn.supervisor);
    const [ interactive, readback ] = [ signedIn.interactive[0]!, signedIn.status[0]! ];
    expect(interactive.descriptor.args).toEqual([ files.entry, 'cli', 'login', '--device-auth' ]);
    expect(readback.descriptor.args).toEqual([ files.entry, 'cli', 'login', 'status' ]);
    expect(interactive.env.CODEX_HOME).toBe(readback.env.CODEX_HOME);
    expect(interactive.loginDir).toBeUndefined();
    const logins = path.join(nativeAcpRuntimeRoot(f.reviewRoot), 'logins');
    const [account] = await readdir(logins);
    expect(await readFile(path.join(logins, account, 'auth.json'), 'utf8')).toBe('synthetic');

    const apiKey = fakeSupervisor({ status: () => ({ code: 0, stderr: 'Logged in using an API key - fixture-secret\n' }) });
    const refused = await login(codex, apiKey.supervisor).catch((error: Error) => error);
    expect(refused).toMatchObject({ message: 'The official client reported no ChatGPT login' });
  });

  it('keeps each named account in a login directory of its own', async () => {
    const f = await fixture();
    const fake = fakeSupervisor({ status: policy => ({ code: 0, stdout: statusDocument(policy.env.CLAUDE_CONFIG_DIR) }) });
    for (const account of [ undefined, 'work', 'personal', 'work' ]) await login(f, fake.supervisor, undefined, undefined, account);
    const directories = fake.interactive.map(policy => policy.loginDir);
    expect(new Set(directories).size).toBe(3);
    expect(directories[3]).toBe(directories[1]);
    expect(new Set(fake.interactive.map(policy => policy.sessionDir)).size).toBe(1);
  });

  it.each([
    [ 'empty output', () => ({ code: 0, stdout: '' }) ],
    [ 'truncated JSON', () => ({ code: 0, stdout: '{"loggedIn":true' }) ],
    [ 'non-object JSON', () => ({ code: 0, stdout: 'null' }) ],
    [ 'missing loggedIn', () => ({ code: 0, stdout: JSON.stringify({ authMethod: 'claude.ai', configDirectory: 'x' }) }) ],
    [ 'logged out', policy => ({ code: 0, stdout: statusDocument(policy.env.CLAUDE_CONFIG_DIR, { loggedIn: false }) }) ],
    [ 'other workspace directory', () => ({ code: 0, stdout: statusDocument('/tmp/another-workspace/.claude') }) ],
    [ 'relative directory', () => ({ code: 0, stdout: statusDocument('.claude') }) ],
    [ 'missing directory', policy => ({
      code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }),
    }) ],
    [ 'directory with trailing separator', policy => ({
      code: 0, stdout: statusDocument(`${policy.env.CLAUDE_CONFIG_DIR}/`),
    }) ],
    [ 'non-string directory', () => ({ code: 0, stdout: statusDocument(42 as unknown as string) }) ],
    [ 'unauthorized method', policy => ({
      code: 0, stdout: statusDocument(policy.env.CLAUDE_CONFIG_DIR, { authMethod: 'oauth_token' }),
    }) ],
    [ 'console api key', policy => ({
      code: 0, stdout: statusDocument(policy.env.CLAUDE_CONFIG_DIR, { authMethod: 'api_key' }),
    }) ],
    [ 'profile credential', policy => ({
      code: 0, stdout: statusDocument(policy.env.CLAUDE_CONFIG_DIR, { authMethod: 'third_party' }),
    }) ],
    [ 'process exit 1', policy => ({ code: 1, stdout: statusDocument(policy.env.CLAUDE_CONFIG_DIR) }) ],
    [ 'process exit 2', () => ({ code: 2 }) ],
  ] as [string, (policy: AgentProcessPolicy) => StatusReply][])('refuses %s as a scoped login success', async (_label, reply) => {
    const f = await fixture();
    await expect(login(f, fakeSupervisor({ status: reply }).supervisor)).rejects.toThrow();
  });

  it('refuses an over-budget status document and kills the probe', async () => {
    const f = await fixture();
    handles.length = 0;
    const fake = fakeSupervisor({ status: () => ({ code: 0, stdout: 'x'.repeat(70 * 1024) }) });
    await expect(login(f, fake.supervisor)).rejects.toThrow('bounded');
    expect(handles.at(-1)?.terminated).toBe(true);
  });

  it('never copies the status document or account details into an error', async () => {
    const f = await fixture();
    const secret = 'sk-ant-fixture-that-must-not-leak';
    const fake = fakeSupervisor({ status: policy => ({ code: 0, stdout: JSON.stringify({
      loggedIn: true, authMethod: 'api_key', configDirectory: policy.env.CLAUDE_CONFIG_DIR,
      account: { email: 'someone@example.test' }, token: secret,
    }) }) });
    const error = await login(f, fake.supervisor).then(() => undefined, (reason: Error) => reason);
    expect(error?.message).toMatch(/authentication method/u);
    expect(error?.message).not.toContain(secret);
    expect(error?.message).not.toContain('someone@example.test');
  });

  it('refuses a cancelled status probe and reaps the process', async () => {
    const f = await fixture();
    handles.length = 0;
    const fake = fakeSupervisor({ status: () => ({ code: null, neverCompletes: true }) });
    const cancellation = new AbortController();
    const outcome = login(f, fake.supervisor, cancellation.signal).then(
      () => undefined, (error: Error) => error);
    await vi.waitFor(() => expect(fake.status).toHaveLength(1));
    cancellation.abort(new Error('operator cancelled'));
    expect((await outcome)?.message).toMatch(/cancelled/u);
    expect(handles.at(-1)?.terminated).toBe(true);
  });

  it('bounds a hanging status probe by timeout and holds the scope writer lock for the readback', async () => {
    const f = await fixture();
    let competing: Promise<unknown> | undefined;
    const fake = fakeSupervisor({
      status: () => {
        // Called while the login still holds the exact scope guard.
        const directory = nativeAcpScopeStorageDirectory(nativeAcpDeviceStorageRoot(f.reviewRoot), scope);
        competing = LocalStorageLock.acquire(directory).then(
          lock => lock.release().then(() => 'acquired'), (error: Error) => error);
        return { code: null, neverCompletes: true };
      },
    });
    const outcome = login(f, fake.supervisor, undefined, 250).then(
      () => undefined, (error: Error) => error);
    await vi.waitFor(() => expect(competing).toBeDefined());
    // A competing writer cannot take the scope while the status readback runs.
    expect(String(await competing)).toMatch(/already owned/u);
    expect((await outcome)?.message).toMatch(/timed out/u);
    // Released after the readback fails, so a later login can take the scope again.
    const lock = await LocalStorageLock.acquire(nativeAcpScopeStorageDirectory(
      nativeAcpDeviceStorageRoot(f.reviewRoot), scope));
    await lock.release();
  });
});
