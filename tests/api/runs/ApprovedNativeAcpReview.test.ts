import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { loadApprovedNativeAcpReview, loginApprovedNativeAcp, NATIVE_ACP_REVIEW_FILENAME } from '../../../src/api/runs/ApprovedNativeAcpReview';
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
    expect(claude.nativeEnvironment?.(path.join(f.directory, 'home'), descriptor)).toEqual({
      CLAUDE_CONFIG_DIR: path.join(f.directory, 'home', '.claude'),
      CLAUDE_CODE_EXECUTABLE: canonicalCli,
    });
    expect(claude.rejectSessionMcp).toBe(true);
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
