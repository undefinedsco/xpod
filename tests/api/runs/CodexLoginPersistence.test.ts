import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentProcessLaunch, AgentProcessPolicy } from '../../../src/api/runs/AgentProcessSupervisor';
import { createReviewedAcpInstallation, loginReviewedAcpExecutor, nativeAcpRuntimeRoot, reviewedCodexAcpExecutor } from '../../../src/api/runs/createReviewedAcpInstallation';

const roots: string[] = [];
const scope = { webId: 'https://owner.test/#me', podIri: 'https://pod.test/owner/', deviceId: 'fixture-mini' };
type Mode = 'success' | 'failed' | 'cancelled' | 'status-failed' | 'status-timeout' | 'changed-shared' | 'missing-candidate' | 'linked-candidate' | 'public-candidate' | 'directory-candidate' | 'hold';

function handle(code: number | undefined, stderr = '', onHold?: (finish: (code: number) => void) => void): AgentProcessLaunch {
  const stdout = new PassThrough();
  const err = new PassThrough();
  const stdin = new PassThrough();
  let finish!: (code: number) => void;
  const completed = new Promise<{ code: number; signal: null }>(resolve => {
    finish = code => resolve({ code, signal: null });
  });
  onHold?.(finish);
  setImmediate(() => {
    if (code === undefined) return;
    err.end(stderr);
    finish(code);
  });
  return {
    status: 'launched', child: { stdout, stderr: err, stdin }, completed,
    terminate: async () => { finish(1); },
  } as unknown as AgentProcessLaunch;
}

async function fixture() {
  const data = path.resolve('.test-data/codex-login-persistence');
  await mkdir(data, { recursive: true });
  const root = await realpath(await mkdtemp(path.join(data, 'fixture-')));
  roots.push(root);
  const workdir = path.join(root, 'workspace');
  await mkdir(workdir);
  const files = { node: path.join(root, 'node'), cli: path.join(root, 'codex'), entry: path.join(root, 'node_modules/@agentclientprotocol/codex-acp/dist/index.js') };
  await mkdir(path.dirname(files.entry), { recursive: true });
  await writeFile(path.resolve(files.entry, '../../package.json'), '{}');
  for (const name of Object.values(files)) await writeFile(name, '', { mode: 0o700 });
  const pin = (executable: string) => ({ executable, sha256: createHash('sha256').update(executable).digest('hex') });
  const executor = reviewedCodexAcpExecutor({ node: pin(files.node), cli: pin(files.cli), entry: pin(files.entry), version: 'fixture' });
  const reviewRoot = path.join(root, 'review');
  let shared: string | undefined;
  let held: ((code: number) => void) | undefined;
  const policies: AgentProcessPolicy[] = [];
  const run = async (mode: Mode) => {
    const controller = new AbortController();
    await loginReviewedAcpExecutor({
      reviewRoot, scope, workspace: `${scope.podIri}work/`, workdir, executor,
      signal: controller.signal, revalidate: async () => undefined, statusTimeoutMs: 5,
      supervisor: {
        async launchInteractive(policy) {
          policies.push(policy);
          const auth = path.join(policy.env.CODEX_HOME, 'auth.json');
          // Official device login removes the existing entry before saving.
          await rm(auth, { force: true });
          if (mode !== 'missing-candidate') await writeFile(auth, 'synthetic-new', { mode: 0o600 });
          if (mode === 'linked-candidate') {
            const other = path.join(root, 'unverified');
            await writeFile(other, 'synthetic-unverified', { mode: 0o600 });
            await rm(auth);
            await symlink(other, auth);
          }
          if (mode === 'public-candidate') await chmod(auth, 0o644);
          if (mode === 'directory-candidate') {
            await rm(auth);
            await mkdir(auth, { mode: 0o700 });
          }
          if (mode === 'cancelled') controller.abort();
          return handle(mode === 'hold' ? undefined : mode === 'failed' ? 1 : 0, '', finish => {
            if (mode === 'hold') held = finish;
          });
        },
        async launch(policy) {
          policies.push(policy);
          if (mode === 'changed-shared') await writeFile(shared!, 'synthetic-concurrent', { mode: 0o600 });
          return handle(mode === 'status-timeout' ? undefined : mode === 'status-failed' ? 1 : 0, 'Logged in using ChatGPT\n');
        },
      },
    });
    const logins = path.join(nativeAcpRuntimeRoot(reviewRoot), 'logins');
    const entries = await readdir(logins);
    shared = path.join(logins, entries[0], 'auth.json');
  };
  await run('success');
  await writeFile(shared!, 'synthetic-existing', { mode: 0o600 });
  return { root, reviewRoot, workdir, executor, run, policies, shared: shared!, held: () => held };
}

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe('Codex shared authorization survives an unsuccessful replacement', () => {
  it.each<Mode>(['failed', 'cancelled', 'status-failed', 'status-timeout', 'missing-candidate', 'linked-candidate', 'public-candidate', 'directory-candidate'])(
    'keeps the existing shared file unchanged when login is %s', async mode => {
      const f = await fixture();
      const before = await lstat(f.shared);
      await expect(f.run(mode)).rejects.toThrow();
      expect(await readFile(f.shared, 'utf8')).toBe('synthetic-existing');
      expect((await lstat(f.shared)).ino).toBe(before.ino);
    },
  );

  it('does not overwrite a shared authorization changed while a candidate is being verified', async () => {
    const f = await fixture();
    await expect(f.run('changed-shared')).rejects.toThrow();
    expect(await readFile(f.shared, 'utf8')).toBe('synthetic-concurrent');
  });

  it('keeps existing authorization usable while one login owns the scope and another is rejected', async () => {
    const f = await fixture();
    const pending = f.run('hold').catch(error => error);
    try {
      await vi.waitFor(() => expect(f.held()).toBeTypeOf('function'));
      expect(await readFile(f.shared, 'utf8')).toBe('synthetic-existing');
      await expect(f.run('success')).rejects.toThrow('scope is in use');
      expect(await readFile(f.shared, 'utf8')).toBe('synthetic-existing');
    } finally {
      f.held()?.(1);
      await pending;
    }
  });

  it('gives the official login and status the same candidate store but no write access to the shared store', async () => {
    const f = await fixture();
    await expect(f.run('success')).rejects.toThrow('旧授权已保留');
    const [login, status] = f.policies.slice(-2);
    expect(login.env.CODEX_HOME).toBe(status.env.CODEX_HOME);
    expect(login.env.CODEX_HOME).not.toBe(path.dirname(f.shared));
    expect(login.loginDir).toBeUndefined();
    expect(login.env.CODEX_HOME).toBe(path.join(login.sessionDir, ".codex"));
    expect(status.loginDir).toBe(login.loginDir);
    expect(await readFile(f.shared, 'utf8')).toBe('synthetic-existing');
  });
});

async function remoteFixture(holdStatus = false) {
  const f = await fixture();
  const descriptor = f.executor.resolveDescriptor();
  let finishLogin!: (code: number) => void;
  let statusStarted = false;
  let account: string | undefined;
  const policies: AgentProcessPolicy[] = [];
  const installation = await createReviewedAcpInstallation({
    storageRoot: nativeAcpRuntimeRoot(f.reviewRoot),
    executors: [{
      ...f.executor,
      // Probe identity is fixed; these tests exercise only host login lifecycle.
      probe: async () => ({
        id: 'codex', protocol: 'acp', argv: descriptor.args, status: 'available',
        executable: { id: descriptor.id, path: descriptor.executable, version: descriptor.version.expected },
        lifecycle: { installed: true, probed: true, authenticated: 'unknown', verified: false },
        capabilities: [], missingCapabilities: [], unsupportedCapabilities: [],
      }),
    }],
    resolveWorkspace: async () => ({ workdir: f.workdir, account }),
    resolveContext: async () => undefined,
    supervisor: {
      async launch(policy) {
        policies.push(policy);
        if (policy.descriptor.args.includes('status')) {
          statusStarted = true;
          return handle(holdStatus ? undefined : 0, 'Logged in using ChatGPT\n');
        }
        const auth = path.join(policy.env.CODEX_HOME, 'auth.json');
        await rm(auth, { force: true });
        await writeFile(auth, 'synthetic-remote', { mode: 0o600 });
        const result = handle(undefined, '', finish => { finishLogin = finish; });
        setImmediate(() => result.child.stdout?.emit('data', 'https://auth.openai.com/codex/device\nTEST-ONLY\n'));
        return result;
      },
    },
  });
  const controller = new AbortController();
  const open = () => installation.openLogin!({
    scope, workspace: `${scope.podIri}work/`, executor: 'codex', threadId: 'thread',
    runId: 'run', attemptId: 'attempt', signal: controller.signal,
  });
  return {
    ...f, policies, installation, controller, open,
    finish: (code: number) => finishLogin(code),
    statusStarted: () => statusStarted,
    changeAccount: () => { account = 'other'; },
  };
}

describe('remote Codex login publication', () => {
  it.each(['failed', 'cancelled', 'authority-changed'] as const)('preserves the prior shared login when remote login is %s', async mode => {
    const f = await remoteFixture();
    const session = await f.open();
    expect(session).toBeDefined();
    try {
      if (mode === 'authority-changed') f.changeAccount();
      if (mode === 'cancelled') f.controller.abort();
      else f.finish(mode === 'failed' ? 1 : 0);
      expect(await session!.finished).toBe(false);
      expect(await readFile(f.shared, 'utf8')).toBe('synthetic-existing');
    } finally {
      await session?.close();
      await f.installation.close?.();
    }
  });

  it('does not publish when close races with the official status readback', async () => {
    const f = await remoteFixture(true);
    const session = await f.open();
    try {
      f.finish(0);
      await vi.waitFor(() => expect(f.statusStarted()).toBe(true));
      await session!.close();
      expect(await session!.finished).toBe(false);
      expect(await readFile(f.shared, 'utf8')).toBe('synthetic-existing');
    } finally {
      await session?.close();
      await f.installation.close?.();
    }
  });

  it('serializes same-account remote replacements and releases ownership after failure', async () => {
    const f = await remoteFixture();
    const first = await f.open();
    try {
      await expect(f.open()).rejects.toMatchObject({ code: 'PI_DURABLE_STORAGE_BUSY' });
      expect(await readFile(f.shared, 'utf8')).toBe('synthetic-existing');
      f.finish(1);
      expect(await first!.finished).toBe(false);
      await first!.close();
      await rm(f.shared); // Synthetic fixture explicitly models an empty account store.
      const next = await f.open();
      try {
        f.finish(0);
        expect(await next!.finished).toBe(true);
        expect(await readFile(f.shared, 'utf8')).toBe('synthetic-remote');
        expect(f.policies.every(policy => policy.loginDir === undefined)).toBe(true);
      } finally {
        await next?.close();
      }
    } finally {
      await first?.close();
      await f.installation.close?.();
    }
  });
});

it('does not let a settle timeout become success after a delayed status confirmation', async () => {
  const { openNativeLoginSession } = await import('../../../src/api/runs/NativeLoginSession');
  let exited!: (code: number) => void;
  const launch = handle(undefined, '', finish => { exited = finish; });
  let confirmed!: () => void;
  const confirm = vi.fn(() => new Promise<void>(resolve => { confirmed = resolve; }));
  const terminate = vi.spyOn(launch, 'terminate');
  const opening = openNativeLoginSession({
    launch, spec: { urlPrefixes: ['https://example.invalid/'], shownCode: /^(TEST-ONLY)$/mu },
    confirm, signal: new AbortController().signal, urlTimeoutMs: 1_000, submitTimeoutMs: 5,
  });
  launch.child.stdout?.emit('data', 'https://example.invalid/\nTEST-ONLY\n');
  const session = await opening;
  exited(0);
  await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce());
  const result = session.settle();
  await vi.waitFor(() => expect(terminate).toHaveBeenCalledOnce());
  confirmed();
  expect(await result).toBe('failed');
  expect(await session.finished).toBe(false);
  await session.close();
});

it('isolates publication ownership by account without granting the client access to its guard', async () => {
  const { beginCodexLogin } = await import('../../../src/api/runs/CodexLoginTransaction');
  const f = await fixture();
  const storageRoot = nativeAcpRuntimeRoot(f.reviewRoot);
  const otherAccount = path.join(storageRoot, 'logins', 'other-fixture-account');
  await mkdir(otherAccount, { mode: 0o700 });
  const first = await beginCodexLogin(storageRoot, path.dirname(f.shared));
  const other = await beginCodexLogin(storageRoot, otherAccount);
  try {
    await expect(beginCodexLogin(storageRoot, path.dirname(f.shared))).rejects.toMatchObject({ code: 'PI_DURABLE_STORAGE_BUSY' });
    expect(first.home).not.toBe(other.home);
    expect(await readFile(f.shared, 'utf8')).toBe('synthetic-existing');
    expect(await readdir(path.dirname(f.shared))).toEqual(['auth.json']);
    expect(await readdir(otherAccount)).toEqual([]);
  } finally {
    await first.close();
    await other.close();
  }
});

it('stops the bridge after one owner-review conflict instead of issuing another login', async () => {
  const { createAgentSignIn } = await import('../../../src/api/runs/AgentSignInBridge');
  const f = await remoteFixture();
  const openLogin = vi.fn(async () => { const session = await f.open(); setImmediate(() => f.finish(0)); return session; });
  try {
    const signIn = createAgentSignIn({ attemptId: 'attempt', target: 'https://pod.test/run', executor: 'codex',
      deviceSignal: new AbortController().signal, resolveSource: async () => undefined, setWaiting: () => undefined,
      openLogin, pollMs: 1, signInMs: 2000 });
    await expect(signIn()).rejects.toThrow('旧授权已保留');
    expect(openLogin).toHaveBeenCalledTimes(1);
    expect(await readFile(f.shared, 'utf8')).toBe('synthetic-existing');
  } finally { await f.installation.close?.(); }
});
