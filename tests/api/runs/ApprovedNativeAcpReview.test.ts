import { chmod, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  approvedModelsForExecutor, loadApprovedNativeAcpReview, loginApprovedNativeAcp, NATIVE_ACP_REVIEW_FILENAME,
  readNativeAcpReviewDocument, writeNativeAcpReviewDocument, type NativeAcpReviewDocument,
} from '../../../src/api/runs/ApprovedNativeAcpReview';
import { nativeAcpDeviceStorageRoot, nativeAcpScopeStorageDirectory } from '../../../src/api/runs/InstalledAcpDevices';
import { LocalStorageLock } from '../../../src/api/runs/PiDurableStorageLock';
import { createReviewedAcpInstallation } from '../../../src/api/runs/createReviewedAcpInstallation';

async function withReview(run: (value: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const directory = path.resolve('.test-data', 'native-acp-review');
  await mkdir(directory, { recursive: true });
  const root = await realpath(await mkdtemp(path.join(directory, 'fixture-')));
  try {
    await run(await fixture(root));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function fixture(root: string) {
  const storageRoot = path.join(root, 'review');
  const directory = path.join(root, 'workspace');
  await mkdir(storageRoot, { mode: 0o700 });
  await mkdir(directory);
  const filename = path.join(storageRoot, NATIVE_ACP_REVIEW_FILENAME);
  const scope = { webId: 'https://issuer.test/account#me', podIri: 'https://pod.test/alice/', deviceId: 'mini-fixture' };
  const grant = { credentialRef: 'taskcred_fixture', version: 2 };
  const workspace = `${scope.podIri}work/`;
  const document = {
    schemaVersion: 1,
    deviceId: scope.deviceId,
    executors: [{ id: 'agy', executable: path.join(root, 'agy'), sha256: 'a'.repeat(64), version: 'agy 1.2.3' }],
    scopes: [{ webId: scope.webId, podIri: scope.podIri, grant, workspaces: [{ uri: workspace, directory, executor: 'agy' }] }],
  };
  const forRef = vi.fn(async () => ({ ...grant, clientId: 'fixture-client', clientSecret: 'fixture-secret' }));
  const resolvePod = vi.fn(async () => scope.podIri);
  const load = () => loadApprovedNativeAcpReview({ storageRoot, deviceId: scope.deviceId, taskCredentials: { forRef }, resolvePod });
  const write = (value: unknown = document) => writeFile(filename, JSON.stringify(value), { mode: 0o600 });
  return { scope, workspace, directory, filename, grant, document, forRef, resolvePod, load, write };
}

describe.skipIf(process.platform === 'win32')('approved native ACP installation review', () => {
  it('limits approval to the recorded device, Pod, workspace and live grant version', () => withReview(async f => {
    expect(await f.load()).toBeUndefined();
    await f.write();
    const approved = (await f.load())!;
    expect(approved.executors.map(executor => executor.id)).toEqual(['agy']);
    const signal = new AbortController().signal;
    expect(await approved.resolveContext({ ...f.scope, deviceId: 'foreign' }, signal)).toBeUndefined();
    expect(f.forRef).not.toHaveBeenCalled();
    expect(await approved.resolveContext(f.scope, signal)).toMatchObject({
      auth: { webId: f.scope.webId, authorizedPodUrl: f.scope.podIri }, taskCredential: f.grant,
    });
    expect(f.forRef).toHaveBeenCalledWith({ ownerWebId: f.scope.webId, ...f.grant });
    const workspace = { scope: f.scope, workspace: f.workspace, executor: 'agy' as const, signal };
    expect(await approved.authorizeTaskWorkspace?.(workspace)).toBe(true);
    expect(await approved.authorizeTaskWorkspace?.({ ...workspace, executor: 'claude' })).toBe(false);
    expect(await approved.resolveWorkspace({ ...workspace, runId: 'r', attemptId: 'a', threadId: 't' })).toEqual({ workdir: f.directory });
    f.forRef.mockResolvedValueOnce({ ...f.grant, version: 3, clientId: 'fixture-client', clientSecret: 'fixture-secret' });
    expect(await approved.resolveContext(f.scope, signal)).toBeUndefined();
    f.resolvePod.mockResolvedValueOnce('https://pod.test/other/');
    expect(await approved.resolveContext(f.scope, signal)).toBeUndefined();
    await rm(f.filename);
    expect(await approved.authorizeTaskWorkspace?.(workspace)).toBe(false);
    expect(await approved.resolveContext(f.scope, signal)).toBeUndefined();
  }));

  it('hands the owner Pod grant source to the installation and never invents one', () => withReview(async f => {
    await f.write();
    expect(await f.load()).not.toHaveProperty('podGrants');
    const podGrants = { listAutonomyGrants: vi.fn(async () => []) };
    const approved = (await loadApprovedNativeAcpReview({
      storageRoot: path.dirname(f.filename), deviceId: f.scope.deviceId, taskCredentials: { forRef: f.forRef }, resolvePod: f.resolvePod, podGrants,
    }))!;
    expect(approved.podGrants).toBe(podGrants);
  }));

  it('carries the owner routine scope of one workspace and refuses an unknown or widening declaration', () => withReview(async f => {
    const routine = { workspaceWrite: true, readCommands: [ 'ls', 'git' ], testCommands: [ 'vitest run' ], superagentControl: true };
    const withRoutine = (value: unknown) => ({
      ...f.document, scopes: [{ ...f.document.scopes[0], workspaces: [{ ...f.document.scopes[0].workspaces[0], routine: value }] }],
    });
    const signal = new AbortController().signal;
    const request = { scope: f.scope, workspace: f.workspace, executor: 'agy' as const, signal, runId: 'r', attemptId: 'a', threadId: 't' };
    await f.write(withRoutine(routine));
    const approved = (await f.load())!;
    expect(await approved.resolveWorkspace(request)).toEqual({ workdir: f.directory, routine });
    // A changed declaration is not picked up mid-run; until reloaded nothing is answered directly.
    await f.write(withRoutine({ ...routine, workspaceRead: true }));
    expect(await approved.resolveWorkspace(request)).toEqual({ workdir: f.directory });
    for (const invalid of [ { network: true }, { readCommands: [ 'curl' ] }, { testCommands: [ 'bun install' ] }, { workspaceWrite: 1 } ]) {
      await f.write(withRoutine(invalid));
      await expect(f.load(), JSON.stringify(invalid)).rejects.toThrow(/routine workspace/u);
    }
  }));

  it('names the account of one workspace and keeps a loaded review on the account it was loaded with', () => withReview(async f => {
    const withAccount = (account: unknown) => ({
      ...f.document, scopes: [{ ...f.document.scopes[0], workspaces: [{ ...f.document.scopes[0].workspaces[0], account }] }],
    });
    const signal = new AbortController().signal;
    const request = { scope: f.scope, workspace: f.workspace, executor: 'agy' as const, signal, runId: 'r', attemptId: 'a', threadId: 't' };
    await f.write(withAccount('公司 1'));
    const approved = (await f.load())!;
    expect(await approved.resolveWorkspace(request)).toEqual({ workdir: f.directory, account: '公司 1' });
    await f.write(withAccount('personal'));
    expect(await approved.resolveWorkspace(request)).toEqual({ workdir: f.directory, account: '公司 1' });
    expect(await (await f.load())!.resolveWorkspace(request)).toEqual({ workdir: f.directory, account: 'personal' });
    for (const invalid of [ '', ' work', '../work', 'a/b', 'a\nb', '“x”', 'x'.repeat(41), 1, null ]) {
      await f.write(withAccount(invalid));
      await expect(f.load(), JSON.stringify(invalid)).rejects.toThrow();
    }
  }));

  it('starts AGY with the proxy of its review', () => withReview(async f => {
    const load = async (proxy?: unknown) => {
      await f.write({ ...f.document, executors: [{ ...f.document.executors[0], proxy }] });
      return (await f.load())!.executors[0];
    };
    expect(await load()).toMatchObject({ id: 'agy', proxy: undefined });
    expect(await load('http://127.0.0.1:7897')).toMatchObject({ id: 'agy', proxy: 'http://127.0.0.1:7897' });
    await expect(load('http://user:secret@127.0.0.1:7897')).rejects.toThrow('without a user name, password');
  }));

  it('rejects a shared, symlinked or device-mismatched review', () => withReview(async f => {
    await f.write({ ...f.document, deviceId: 'not-this-node' });
    await expect(f.load()).rejects.toThrow('Invalid native ACP device review');
    await f.write();
    await chmod(f.filename, 0o644);
    await expect(f.load()).rejects.toThrow('must be private');
    await rm(f.filename);
    const other = path.join(f.directory, 'untrusted.json');
    await writeFile(other, JSON.stringify(f.document), { mode: 0o600 });
    await symlink(other, f.filename);
    await expect(f.load()).rejects.toThrow();
  }));

  it('refuses native sign-in for a foreign scope or a device scope with a live writer', () => withReview(async f => {
    const reviewRoot = path.dirname(f.filename);
    const adapter = path.join(path.dirname(f.directory), 'claude-agent-acp');
    const cli = path.join(path.dirname(f.directory), 'claude');
    for (const executable of [adapter, cli]) await writeFile(executable, '', { mode: 0o700 });
    await f.write({
      ...f.document,
      executors: [...f.document.executors, {
        id: 'claude', version: '1.0.0', adapter: { executable: adapter, sha256: 'b'.repeat(64) },
        cli: { executable: cli, sha256: 'c'.repeat(64) },
      }],
      scopes: [{ ...f.document.scopes[0], workspaces: [
        ...f.document.scopes[0].workspaces, { ...f.document.scopes[0].workspaces[0], executor: 'claude' },
      ] }],
    });
    const input = { reviewRoot, scope: f.scope, workspace: f.workspace, executor: 'claude' as const,
      signal: new AbortController().signal };
    await expect(loginApprovedNativeAcp({
      ...input, scope: { ...f.scope, webId: 'https://issuer.test/another#me' },
    })).rejects.toThrow('not approved');
    await expect(loginApprovedNativeAcp({ ...input, workspace: f.scope.podIri + 'another/' })).rejects.toThrow('not approved');
    await expect(loginApprovedNativeAcp({ ...input, executor: 'agy' })).rejects.toThrow('isolated credential store');
    const deviceRoot = nativeAcpDeviceStorageRoot(reviewRoot);
    const scopeRoot = nativeAcpScopeStorageDirectory(deviceRoot, f.scope);
    await mkdir(scopeRoot, { recursive: true, mode: 0o700 });
    const lock = await LocalStorageLock.acquire(scopeRoot);
    try {
      await expect(loginApprovedNativeAcp(input)).rejects.toThrow('ACP device scope is in use');
    } finally {
      await lock.release();
    }
  }));

  it('keeps sibling registrations and reports a reviewed Claude with missing files', () => withReview(async f => {
    const removedRelease = path.join(path.dirname(f.directory), 'removed-claude-release');
    const claude = {
      id: 'claude', version: '1.0.0',
      adapter: { executable: path.join(removedRelease, 'claude-agent-acp'), sha256: 'b'.repeat(64) },
      cli: { executable: path.join(removedRelease, 'claude'), sha256: 'c'.repeat(64) },
    };
    await f.write({ ...f.document, executors: [...f.document.executors, claude] });
    const approved = (await f.load())!;
    const launch = vi.fn();
    const installation = await createReviewedAcpInstallation({
      ...approved, storageRoot: path.join(path.dirname(f.directory), 'runtime'), supervisor: { launch },
    });
    try {
      expect(installation.registry.taskExecutorStatuses?.()).toMatchObject([
        { runner: 'acp:agy', availability: 'unavailable', reason: { code: 'not-installed' } },
        { runner: 'acp:claude', availability: 'unavailable', reason: { code: 'not-installed' },
          installed: false, verified: false },
      ]);
      expect(await approved.resolveContext(f.scope, new AbortController().signal)).toBeDefined();
      expect(launch).not.toHaveBeenCalled();
    } finally {
      await installation.close?.();
    }
  }));

  it('rejects a malformed present Claude executable source', () => withReview(async f => {
    const adapter = path.join(path.dirname(f.directory), 'claude-agent-acp');
    const cli = path.join(path.dirname(f.directory), 'claude');
    const claude = {
      id: 'claude', version: '1.0.0',
      adapter: { executable: adapter, sha256: 'b'.repeat(64) },
      cli: { executable: cli, sha256: 'c'.repeat(64) },
    };
    for (const cliSource of [ 'host', 'installed ', null, 1 ]) {
      await f.write({ ...f.document, executors: [...f.document.executors, { ...claude, cliSource }] });
      await expect(f.load()).rejects.toThrow('Invalid native ACP Claude executable source');
    }
    // Absent is the legacy sibling layout, not a malformed value.
    await f.write({ ...f.document, executors: [...f.document.executors, claude] });
    expect((await f.load())!.executors.map(executor => executor.id)).toEqual([ 'agy', 'claude' ]);
  }));

  it('binds the reviewed installed Claude companion into the native environment', () => withReview(async f => {
    const bin = path.join(path.dirname(f.directory), 'host-bin');
    await mkdir(bin);
    const adapter = path.join(path.dirname(f.directory), 'claude-agent-acp');
    const cli = path.join(bin, 'host-claude');
    for (const executable of [ adapter, cli ]) await writeFile(executable, '', { mode: 0o700 });
    await f.write({
      ...f.document,
      executors: [...f.document.executors, {
        id: 'claude', version: '1.0.0', cliSource: 'installed',
        adapter: { executable: adapter, sha256: 'b'.repeat(64) },
        cli: { executable: cli, sha256: 'c'.repeat(64) },
      }],
    });
    const approved = (await f.load())!;
    const claude = approved.executors.find(executor => executor.id === 'claude')!;
    expect(claude.id).toBe('claude');
    if ('acquire' in claude) throw new Error('The local adapter review must keep its direct file binding');
    const descriptor = claude.resolveDescriptor();
    const canonicalCli = await realpath(cli);
    expect(descriptor.companions).toMatchObject([{ executable: canonicalCli }]);
    // The environment comes from the already bound descriptor, not a fresh read of the review.
    expect(claude.nativeEnvironment?.(path.join(f.directory, 'home'), descriptor, path.join(f.directory, 'login'))).toEqual({
      CLAUDE_CONFIG_DIR: path.join(f.directory, 'home', '.claude'),
      CLAUDE_SECURESTORAGE_CONFIG_DIR: path.join(f.directory, 'login', 'claude'),
      CLAUDE_CODE_TMPDIR: path.join(f.directory, 'home', 'tmp'),
      CLAUDE_CODE_EXECUTABLE: canonicalCli,
    });
    expect(claude.rejectSessionMcp).toBe(true);
  }));

  it('writes a private review that reads back and starts Claude with its reviewed model', () => withReview(async f => {
    const root = path.dirname(f.filename);
    const adapter = path.join(path.dirname(f.directory), 'claude-agent-acp');
    const cli = path.join(path.dirname(f.directory), 'claude');
    for (const executable of [ adapter, cli ]) await writeFile(executable, '', { mode: 0o700 });
    const document = { ...f.document, executors: [{
      id: 'claude', version: '1.0.0', model: 'fixture-model', proxy: 'http://127.0.0.1:7897', startCheck: { executable: cli, sha256: 'd'.repeat(64) },
      adapter: { executable: adapter, sha256: 'b'.repeat(64) }, cli: { executable: cli, sha256: 'c'.repeat(64) },
    }], scopes: [{ ...f.document.scopes[0], workspaces: [{ ...f.document.scopes[0].workspaces[0], executor: 'claude' }] }],
    } as NativeAcpReviewDocument;
    expect(await readNativeAcpReviewDocument(root)).toBeUndefined();
    await writeNativeAcpReviewDocument(root, document);
    expect(await readNativeAcpReviewDocument(root)).toEqual(document);
    const claude = (await f.load())!.executors[0];
    if ('acquire' in claude) throw new Error('The local adapter review must keep its direct file binding');
    expect(claude.nativeEnvironment?.(path.join(f.directory, 'home'), claude.resolveDescriptor(), path.join(f.directory, 'login')))
      .toMatchObject({ ANTHROPIC_MODEL: 'fixture-model' });
    expect(claude.resolveDescriptor().startCheck).toEqual({ executable: cli, sha256: 'd'.repeat(64) });
    expect(claude.proxy).toBe('http://127.0.0.1:7897');
    // A refused replacement leaves the current approval, and no partial file, in place.
    await expect(writeNativeAcpReviewDocument(root, { ...document, deviceId: '' })).rejects.toThrow();
    expect(await readNativeAcpReviewDocument(root)).toEqual(document);
    expect(await readdir(root)).toEqual([ NATIVE_ACP_REVIEW_FILENAME ]);
  }));

  it('parses and binds a reviewed dsh executor with its dependency root', () => withReview(async f => {
    const node = path.join(path.dirname(f.directory), 'node');
    const entry = path.join(path.dirname(f.directory), 'app', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
    await writeFile(node, '', { mode: 0o700 });
    await mkdir(path.dirname(entry), { recursive: true });
    await writeFile(entry, '', { mode: 0o700 });
    const dsh = {
      id: 'dsh', version: '0.2.1-rc.2',
      node: { executable: node, sha256: 'd'.repeat(64) },
      entry: { executable: entry, sha256: 'e'.repeat(64) },
    };
    const document = {
      ...f.document,
      executors: [...f.document.executors, dsh],
      scopes: [{ ...f.document.scopes[0], workspaces: [
        ...f.document.scopes[0].workspaces, { ...f.document.scopes[0].workspaces[0], executor: 'dsh' },
      ] }],
    };
    await f.write(document);
    const approved = (await f.load())!;
    const executor = approved.executors.find(item => item.id === 'dsh')!;
    if ('acquire' in executor) throw new Error('The local dsh review must keep its direct file binding');
    expect(executor.id).toBe('dsh');
    const descriptor = executor.resolveDescriptor();
    expect(descriptor).toMatchObject({
      id: 'dsh-acp',
      executable: await realpath(node),
      args: [ await realpath(entry), '--profile', 'acp' ],
      version: { args: [ await realpath(entry), '--version' ], expected: '0.2.1-rc.2' },
      companions: [{ executable: await realpath(entry) }],
    });
    expect(executor.readOnlyPaths).toContain(path.join(path.dirname(f.directory), 'app', 'node_modules'));
    expect(executor.nativeEnvironment?.(path.join(f.directory, 'home'), descriptor, path.join(f.directory, 'login'))).toMatchObject({ DSH_HOME: path.join(f.directory, 'home', '.dsh') });
    expect(executor.loginArgs).toBeUndefined();
    expect(executor.rejectSessionMcp).toBe(true);
    const signal = new AbortController().signal;
    expect(await approved.authorizeTaskWorkspace?.({ scope: f.scope, workspace: f.workspace, executor: 'dsh', signal })).toBe(true);
    // A directory that is not approved for this scope/executor stays rejected.
    const other = path.join(path.dirname(f.directory), 'unapproved-directory');
    await mkdir(other);
    expect(await approved.authorizeTaskWorkspace?.({ scope: f.scope, workspace: f.workspace, executor: 'dsh', signal })).toBe(true);
    expect(await approved.resolveWorkspace({
      scope: f.scope, workspace: f.workspace, executor: 'dsh', threadId: 't', runId: 'r', attemptId: 'a', signal,
    })).toEqual({ workdir: f.directory });
    expect(await approved.resolveWorkspace({
      scope: f.scope, workspace: f.scope.podIri + 'unapproved/', executor: 'dsh',
      threadId: 't', runId: 'r', attemptId: 'a', signal,
    })).toBeUndefined();
  }));

  it('rejects unknown fields, malformed paths or digests in a dsh review entry', () => withReview(async f => {
    const node = path.join(path.dirname(f.directory), 'node');
    const entry = path.join(path.dirname(f.directory), 'app', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
    const dsh = {
      id: 'dsh', version: '0.2.1-rc.2',
      node: { executable: node, sha256: 'd'.repeat(64) },
      entry: { executable: entry, sha256: 'e'.repeat(64) },
    };
    for (const invalid of [
      { ...dsh, extra: true },
      { ...dsh, node: { ...dsh.node, executable: 'node' } },
      { ...dsh, entry: { ...dsh.entry, executable: '../bin.js' } },
    ]) {
      await f.write({ ...f.document, executors: [...f.document.executors, invalid] });
      await expect(f.load()).rejects.toThrow(/Invalid native ACP|Expected an absolute reviewed path/u);
    }
    for (const digest of ['bad', 'A'.repeat(64)]) {
      await f.write({
        ...f.document,
        executors: [...f.document.executors, { ...dsh, entry: { ...dsh.entry, sha256: digest } }],
      });
      await expect(f.load()).rejects.toThrow('Invalid native ACP executable digest');
    }
  }));

  it('loads a pinned Codex review and refuses anything it does not know', () => withReview(async f => {
    const base = path.dirname(f.directory);
    const files = {
      node: path.join(base, 'node'), cli: path.join(base, 'codex'),
      entry: path.join(base, 'app', 'node_modules', '@agentclientprotocol', 'codex-acp', 'dist', 'index.js'),
    };
    await mkdir(path.dirname(files.entry), { recursive: true });
    for (const file of Object.values(files)) await writeFile(file, '', { mode: 0o700 });
    const pin = (executable: string) => ({ executable, sha256: 'd'.repeat(64) });
    const codex = { id: 'codex', version: '1.0.0', node: pin(files.node), entry: pin(files.entry), cli: pin(files.cli), model: 'fixture-model' };
    const load = async (executor: unknown) => {
      await f.write({ ...f.document, executors: [ ...f.document.executors, executor ] });
      return (await f.load())!;
    };
    const executor = (await load(codex)).executors.find(item => item.id === 'codex')!;
    if ('acquire' in executor) throw new Error('The local Codex review must keep its direct file binding');
    expect(executor.resolveDescriptor()).toMatchObject({ id: 'codex-acp', companions: [ pin(await realpath(files.entry)), pin(await realpath(files.cli)) ] });
    expect(executor.proxy).toBeUndefined();
    const proxied = (await load({ ...codex, proxy: 'http://127.0.0.1:7897/' })).executors.find(item => item.id === 'codex')!;
    expect(proxied).toMatchObject({ proxy: 'http://127.0.0.1:7897' });
    for (const proxy of [ '', 7897, '127.0.0.1:7897', 'socks5://127.0.0.1:7897', 'http://user:secret@127.0.0.1:7897', 'http://127.0.0.1:7897/path', 'http://127.0.0.1:7897?a=b' ]) {
      await expect(load({ ...codex, proxy })).rejects.toThrow('A proxy is an http:// or https:// address without');
    }
    await expect(load({ ...codex, extra: true })).rejects.toThrow('unknown field');
    await expect(load({ ...codex, cli: { ...codex.cli, extra: true } })).rejects.toThrow('unknown field');
    await expect(load({ ...codex, cli: undefined })).rejects.toThrow('Invalid native ACP');
  }));

  it('deduplicates and orders approved models with model before models', () => {
    expect(approvedModelsForExecutor({})).toEqual([]);
    expect(approvedModelsForExecutor({ model: 'gpt-6.3-astra' })).toEqual([ 'gpt-6.3-astra' ]);
    expect(approvedModelsForExecutor({ models: [ 'gpt-6.3-astra', 'gpt-6.1-terra' ] }))
      .toEqual([ 'gpt-6.3-astra', 'gpt-6.1-terra' ]);
    expect(approvedModelsForExecutor({
      model: 'gpt-6.3-astra',
      models: [ 'gpt-6.1-terra', 'gpt-6.3-astra', '  gpt-6.1-terra  ', 'gpt-6.2-sol' ],
    })).toEqual([ 'gpt-6.3-astra', 'gpt-6.1-terra', 'gpt-6.2-sol' ]);
    expect(approvedModelsForExecutor({ model: '   ', models: [ '', 'gemini-helium-medium' ] }))
      .toEqual([ 'gemini-helium-medium' ]);
  });

  it('accepts multi-model declarations on codex, agy, dsh and claude and rejects invalid models lists', () => withReview(async f => {
    const root = path.dirname(f.filename);
    const base = path.dirname(f.directory);
    const node = path.join(base, 'node');
    const codexCli = path.join(base, 'codex');
    const codexEntry = path.join(base, 'app', 'node_modules', '@agentclientprotocol', 'codex-acp', 'dist', 'index.js');
    const dshEntry = path.join(base, 'app', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
    const claudeAdapter = path.join(base, 'claude-agent-acp');
    const claudeCli = path.join(base, 'claude');
    await mkdir(path.dirname(codexEntry), { recursive: true });
    await mkdir(path.dirname(dshEntry), { recursive: true });
    for (const file of [ node, codexCli, codexEntry, dshEntry, claudeAdapter, claudeCli ]) {
      await writeFile(file, '', { mode: 0o700 });
    }
    const pin = (executable: string) => ({ executable, sha256: 'd'.repeat(64) });
    const codex = {
      id: 'codex' as const, version: '1.0.0', node: pin(node), entry: pin(codexEntry), cli: pin(codexCli),
      models: [ 'gpt-6.3-astra', 'gpt-6.1-terra' ],
    };
    const agy = { ...f.document.executors[0], model: 'gemini-helium-medium' };
    const dsh = {
      id: 'dsh' as const, version: '0.2.1-rc.2', node: pin(node), entry: pin(dshEntry),
      model: 'deepseek-v4.1-flash',
    };
    const claude = {
      id: 'claude' as const, version: '1.0.0', adapter: pin(claudeAdapter), cli: pin(claudeCli),
      models: [ 'claude-sonnet-4', 'claude-opus-4' ],
    };
    const document = {
      ...f.document,
      executors: [ agy, codex, dsh, claude ],
    } as NativeAcpReviewDocument;
    await writeNativeAcpReviewDocument(root, document);
    expect(await readNativeAcpReviewDocument(root)).toEqual(document);

    for (const invalidModels of [
      'gpt-6.3-astra',
      [],
      [ '' ],
      [ '   ' ],
      [ ' gpt-6.3-astra' ],
      [ 'gpt-6.3-astra', 123 ],
      [ 'gpt-6.3-astra', 'gpt-6.3-astra' ],
    ]) {
      for (const badExecutor of [
        { ...codex, models: invalidModels },
        { ...agy, models: invalidModels },
        { ...dsh, models: invalidModels },
        { ...claude, models: invalidModels },
      ]) {
        await f.write({ ...f.document, executors: [ badExecutor ] });
        await expect(f.load(), `${badExecutor.id}: ${JSON.stringify(invalidModels)}`).rejects.toThrow();
      }
    }
  }));

  it('revokes one executor without disabling the other or its Pod projection context', () => withReview(async f => {
    const adapter = path.join(path.dirname(f.directory), 'claude-agent-acp');
    const cli = path.join(path.dirname(f.directory), 'claude');
    for (const executable of [adapter, cli]) await writeFile(executable, '', { mode: 0o700 });
    const claude = {
      id: 'claude', version: '1.0.0', adapter: { executable: adapter, sha256: 'b'.repeat(64) },
      cli: { executable: cli, sha256: 'c'.repeat(64) },
    };
    const document = { ...f.document, executors: [...f.document.executors, claude], scopes: [{
      ...f.document.scopes[0], workspaces: [...f.document.scopes[0].workspaces,
        { ...f.document.scopes[0].workspaces[0], executor: 'claude' }],
    }] };
    await f.write(document);
    const approved = (await f.load())!;
    const signal = new AbortController().signal;
    const approval = { scope: f.scope, workspace: f.workspace, executor: 'claude' as const, signal };
    expect(await approved.enabledExecutors?.(f.scope, signal)).toEqual(['agy', 'claude']);
    expect(await approved.verifyExecution?.(approval)).toBe(true);
    await f.write({ ...document, executors: f.document.executors });
    expect(await approved.enabledExecutors?.(f.scope, signal)).toEqual(['agy']);
    expect(await approved.verifyExecution?.(approval)).toBe(false);
    expect(await approved.verifyExecution?.({ ...approval, executor: 'agy' })).toBe(true);
    expect(await approved.resolveContext(f.scope, signal)).toBeDefined();
    await f.write({ ...document, executors: [...f.document.executors, { ...claude, version: '2.0.0' }] });
    expect(await approved.verifyExecution?.(approval)).toBe(false);
  }));
});
