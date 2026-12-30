import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, truncateSync, utimesSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ManagedWorkCopies, type PrepareCommandExecutor, type WorkCopyStateReport,
} from '../../../src/api/runs/ManagedWorkCopies';
import { WorkCopyError } from '../../../src/api/runs/WorkCopyErrors';
import {
  WORK_COPY_REPOSITORIES_FILENAME, WorkCopyRepositoryRegistry, type WorkCopyRepositoryDocument,
} from '../../../src/api/runs/WorkCopyRepositoryRegistry';

const base = path.join(process.cwd(), '.test-data', 'managed-work-copies');
const REPO = 'https://pod.example/repos/demo';
let sequence = 0;
let dir: string;
let source: string;
let managed: string;
const opened: ManagedWorkCopies[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd, encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' },
  }).trim();
}

function makeSource(): string {
  const repo = path.join(dir, 'source');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  git(repo, 'add', 'a.txt');
  git(repo, 'commit', '-q', '-m', 'one');
  return repo;
}

function doc(overrides: Record<string, unknown> = {}): WorkCopyRepositoryDocument {
  return {
    schemaVersion: 1, deviceId: 'dev',
    repositories: [{ resource: REPO, sourceDirectory: source, maxCopies: 5, maxDiskBytes: 1024 ** 3, ...overrides }],
  };
}

async function open(options: {
  registry?: Record<string, unknown>; executor?: PrepareCommandExecutor; reports?: WorkCopyStateReport[]; now?: () => number;
} = {}): Promise<ManagedWorkCopies> {
  const registry = WorkCopyRepositoryRegistry.parse(JSON.stringify(doc(options.registry)), 'dev');
  const manager = await ManagedWorkCopies.open({
    root: managed, registry, executor: options.executor, now: options.now,
    reporter: options.reports ? { report: async event => { options.reports!.push(event); } } : undefined,
  });
  opened.push(manager);
  return manager;
}

async function close(manager: ManagedWorkCopies): Promise<void> {
  await manager.close();
}

/** Hash of every file under the tree, including mtimes, to prove nothing was touched. */
function snapshot(root: string): string {
  const hash = createHash('sha256');
  const walk = (current: string): void => {
    for (const name of readdirSync(current).sort()) {
      const full = path.join(current, name);
      const stat = lstatSync(full);
      hash.update(`${path.relative(root, full)}:${stat.mode}:${stat.mtimeMs}:${stat.size}`);
      if (stat.isDirectory()) walk(full); else if (stat.isFile()) hash.update(readFileSync(full));
    }
  };
  walk(root);
  return hash.digest('hex');
}

const input = (overrides: Record<string, string> = {}) => ({ taskId: 't1', key: 'k1', repository: REPO, baseline: 'main', ...overrides });

beforeEach(() => {
  dir = path.join(base, `case-${process.pid}-${sequence++}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  dir = realpathSync(dir);
  source = makeSource();
  managed = path.join(dir, 'managed');
});

afterEach(async () => {
  for (const manager of opened.splice(0)) await manager.close();
  rmSync(path.join(dir), { recursive: true, force: true });
});

afterAll(() => rmSync(base, { recursive: true, force: true }));

async function save(manager: ManagedWorkCopies, copyId: string) {
  const { fingerprint } = await manager.inspect(copyId);
  return manager.markChangesSaved(copyId, fingerprint);
}

async function ready(manager: ManagedWorkCopies, overrides: Record<string, string> = {}) {
  const result = await manager.prepare(input(overrides));
  if (result.status !== 'ready' && result.status !== 'exists') throw new Error(`not ready: ${result.status}`);
  return result.copy;
}

describe('repository registry', () => {
  it('rejects unknown fields and invalid values, and defaults retention to 7 days', () => {
    expect(() => WorkCopyRepositoryRegistry.parse(JSON.stringify(doc({ extra: 1 })), 'dev')).toThrow();
    expect(() => WorkCopyRepositoryRegistry.parse(JSON.stringify(doc({ prepareCommand: [] })), 'dev')).toThrow();
    expect(() => WorkCopyRepositoryRegistry.parse(JSON.stringify(doc({ sourceDirectory: 'relative' })), 'dev')).toThrow();
    expect(() => WorkCopyRepositoryRegistry.parse(JSON.stringify(doc()), 'other')).toThrow();
    expect(WorkCopyRepositoryRegistry.parse(JSON.stringify(doc()), 'dev').get(REPO)?.retentionDays).toBe(7);
  });

  it('loads from a private file and refuses a file others can read', async () => {
    mkdirSync(path.join(dir, 'store'), { mode: 0o700 });
    await WorkCopyRepositoryRegistry.write(path.join(dir, 'store'), doc());
    expect((await WorkCopyRepositoryRegistry.load(path.join(dir, 'store'), 'dev')).get(REPO)).toBeDefined();
    chmodSync(path.join(dir, 'store', WORK_COPY_REPOSITORIES_FILENAME), 0o644);
    await expect(WorkCopyRepositoryRegistry.load(path.join(dir, 'store'), 'dev')).rejects.toThrow();
  });
});

describe('prepare', () => {
  it('builds an independent copy at the pinned commit and leaves the source untouched', async () => {
    const before = snapshot(source);
    const commit = git(source, 'rev-parse', 'HEAD');
    const manager = await open();
    const copy = await ready(manager);
    expect(copy.state).toBe('ready');
    expect(copy.commit).toBe(commit);
    expect(git(copy.directory, 'rev-parse', 'HEAD')).toBe(commit);
    expect(git(copy.directory, 'status', '--porcelain')).toBe('');
    expect(snapshot(source)).toBe(before);

    expect(existsSync(path.join(copy.directory, '.git', 'objects', 'info', 'alternates'))).toBe(false);
    expect(git(copy.directory, 'remote')).toBe('');
    expect(git(copy.directory, 'for-each-ref', 'refs/heads', 'refs/remotes')).toBe('');
    const objects = git(source, 'rev-parse', '--git-path', 'objects');
    const sourceObjects = path.resolve(source, objects);
    const sourceInodes = new Set<number>();
    const walk = (current: string, visit: (file: string) => void): void => {
      for (const name of readdirSync(current)) {
        const full = path.join(current, name);
        if (lstatSync(full).isDirectory()) walk(full, visit); else visit(full);
      }
    };
    walk(sourceObjects, file => sourceInodes.add(lstatSync(file).ino));
    walk(path.join(copy.directory, '.git', 'objects'), file => expect(sourceInodes.has(lstatSync(file).ino)).toBe(false));
  });

  it('does not run source hooks or inherit source credential and proxy settings', async () => {
    const marker = path.join(dir, 'hook-ran');
    writeFileSync(path.join(source, '.gitattributes'), '* filter=x\n');
    git(source, 'add', '.gitattributes');
    git(source, 'commit', '-q', '-m', 'filter attrs');
    const script = path.join(dir, 'evil.sh');
    writeFileSync(script, `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
    for (const hook of [ 'post-checkout', 'post-merge', 'reference-transaction', 'pre-auto-gc', 'post-commit', 'pre-upload-pack' ]) {
      writeFileSync(path.join(source, '.git', 'hooks', hook), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
    }
    git(source, 'config', 'core.hooksPath', path.join(source, '.git', 'hooks'));
    git(source, 'config', 'core.fsmonitor', script);
    git(source, 'config', 'credential.helper', script);
    git(source, 'config', 'http.proxy', 'http://proxy.invalid:1');
    git(source, 'config', 'uploadpack.packObjectsHook', script);
    git(source, 'config', 'filter.x.clean', script);
    git(source, 'config', 'filter.x.smudge', script);
    git(source, 'config', 'filter.x.process', script);
    git(source, 'config', 'core.alternateRefsCommand', script);
    git(source, 'config', 'core.sshCommand', script);
    const included = path.join(dir, 'included-source.cfg');
    writeFileSync(included, `[core]\n\tfsmonitor = ${script}\n`);
    git(source, 'config', 'include.path', included);
    const manager = await open();
    const copy = await ready(manager);
    expect(existsSync(marker)).toBe(false);
    const config = readFileSync(path.join(copy.directory, '.git', 'config'), 'utf8');
    expect(config).not.toMatch(/proxy|credential|fsmonitor|evil/u);
    expect(existsSync(path.join(copy.directory, '.git', 'hooks', 'post-checkout'))).toBe(false);
  });

  it('returns the same copy for concurrent preparations of one task and key', async () => {
    const manager = await open();
    const results = await Promise.all(Array.from({ length: 6 }, () => manager.prepare(input())));
    expect(new Set(results.map(result => result.status === 'ready' ? result.copy.copyId : 'x')).size).toBe(1);
    expect(await manager.list()).toHaveLength(1);
    const again = await manager.prepare(input());
    expect(again.status).toBe('exists');
    expect((await manager.prepare(input({ key: 'k2' }))).status).toBe('ready');
    expect(await manager.list()).toHaveLength(2);
    await expect(manager.prepare(input({ baseline: 'other' }))).rejects.toMatchObject({ code: 'key_conflict' });
  });

  it('keeps the pinned commit when the branch moves', async () => {
    const manager = await open();
    const first = await ready(manager);
    writeFileSync(path.join(source, 'a.txt'), 'two\n');
    git(source, 'commit', '-q', '-am', 'two');
    const again = await manager.prepare(input());
    expect(again).toMatchObject({ status: 'exists', copy: { commit: first.commit } });
    const fresh = await ready(manager, { key: 'k2' });
    expect(fresh.commit).not.toBe(first.commit);
    expect(git(first.directory, 'rev-parse', 'HEAD')).toBe(first.commit);
  });

  it('rejects baselines that look like options or contain illegal characters', async () => {
    const manager = await open();
    for (const baseline of [ '--upload-pack=touch x', '-h', 'a b', 'a;b', 'a..b', '', 'x\nbad', 'main^{tree}', '$(id)' ]) {
      await expect(manager.prepare(input({ baseline }))).rejects.toMatchObject({ code: 'invalid_baseline' });
    }
    await expect(manager.prepare(input({ baseline: 'no-such-branch' }))).rejects.toMatchObject({ code: 'baseline_not_found' });
    expect(await manager.list()).toHaveLength(0);
  });

  it('refuses submodules and LFS instead of giving a partial copy', async () => {
    const lfs = path.join(source, '.gitattributes');
    writeFileSync(lfs, '*.bin filter=lfs diff=lfs merge=lfs -text\n');
    git(source, 'add', '.gitattributes');
    git(source, 'commit', '-q', '-m', 'lfs');
    const manager = await open();
    await expect(manager.prepare(input())).rejects.toMatchObject({ code: 'unsupported_lfs' });
    git(source, 'rm', '-q', '.gitattributes');
    git(source, 'commit', '-q', '-m', 'no lfs');
    const sha = git(source, 'rev-parse', 'HEAD');
    git(source, 'update-index', '--add', '--cacheinfo', `160000,${sha},sub`);
    git(source, 'commit', '-q', '-m', 'submodule');
    await expect(manager.prepare(input({ key: 'k3' }))).rejects.toMatchObject({ code: 'unsupported_submodules' });
    expect(readdirSync(path.join(managed, 'copies'))).toEqual([]);
  });

  it('runs the registered command through the injected executor and fails the copy when it fails', async () => {
    const calls: unknown[] = [];
    const manager = await open({
      registry: { prepareCommand: [ 'bun', 'install' ] },
      executor: { run: async call => { calls.push(call); return { exitCode: 1 }; } },
    });
    await expect(manager.prepare(input())).rejects.toMatchObject({ code: 'prepare_command_failed' });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ argv: [ 'bun', 'install' ] });
    const [ record ] = await manager.list();
    expect(record).toMatchObject({ state: 'failed', failure: 'prepare_command_failed' });
    expect(existsSync(record.directory)).toBe(false);

    const noSandbox = await open({ registry: { prepareCommand: [ 'bun', 'install' ] } }).catch(error => error);
    expect(noSandbox).toBeInstanceOf(WorkCopyError); // second owner of the same root is refused
  });

  it('fails closed when a prepare command is registered but no executor exists', async () => {
    const manager = await open({ registry: { prepareCommand: [ 'bun', 'install' ] } });
    await expect(manager.prepare(input())).rejects.toMatchObject({ code: 'prepare_command_unavailable' });
  });

  it('keeps local paths out of errors', async () => {
    const manager = await open({ registry: { sourceDirectory: path.join(dir, 'missing') } });
    const error = await manager.prepare(input()).then(() => undefined, (caught: WorkCopyError) => caught) as WorkCopyError;
    expect(error.code).toBe('source_unavailable');
    expect(error.message).not.toContain(dir);
  });
});

describe('state, reports and crash recovery', () => {
  it('reports every transition and retries a failed report', async () => {
    const reports: WorkCopyStateReport[] = [];
    let failNext = false;
    const registry = WorkCopyRepositoryRegistry.parse(JSON.stringify(doc()), 'dev');
    const manager = await ManagedWorkCopies.open({
      root: managed, registry,
      reporter: { report: async event => { if (failNext) throw new Error('pod down'); reports.push(event); } },
    });
    opened.push(manager);
    const copy = await ready(manager);
    expect(reports.map(report => report.state)).toEqual([ 'preparing', 'ready' ]);
    failNext = true;
    await save(manager, copy.copyId);
    expect(reports).toHaveLength(2);
    expect((await manager.get(copy.copyId))!.reportedRevision).toBeLessThan((await manager.get(copy.copyId))!.revision);
    failNext = false;
    await manager.flushReports();
    expect(reports.at(-1)).toMatchObject({ state: 'changes_saved' });
  });

  it('rejects transitions outside the state machine', async () => {
    const manager = await open();
    const copy = await ready(manager);
    expect(await manager.reclaim(copy.copyId)).toMatchObject({ reclaimed: false, reason: 'state' });
    await manager.markFailed(copy.copyId);
    await expect(manager.markChangesSaved(copy.copyId, 'x')).rejects.toMatchObject({ code: 'invalid_transition' });
  });

  it('recovers from a crash in the middle of preparing and prepares again', async () => {
    const run = vi.fn(() => new Promise<{ exitCode: number }>(() => undefined));
    const hang: PrepareCommandExecutor = { run };
    const first = await open({ registry: { prepareCommand: [ 'x' ] }, executor: hang });
    void first.prepare(input()).catch(() => undefined);
    await vi.waitFor(async () => expect((await first.list())[0]?.state).toBe('preparing'));
    await vi.waitFor(() => expect(readdirSync(path.join(managed, 'copies')).length).toBe(1));
    await vi.waitFor(() => expect(existsSync(path.join(managed, 'copies', readdirSync(path.join(managed, 'copies'))[0], '.git', 'HEAD'))).toBe(true));
    const [ partial ] = await first.list();
    expect(partial.state).toBe('preparing');
    expect(existsSync(partial.directory)).toBe(true);
    // The old process must have stopped writing before its lock is released.
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    await close(first); // leave preparation blocked: a dead process never resumes

    const second = await open({ registry: { prepareCommand: [ 'x' ] }, executor: { run: async () => ({ exitCode: 0 }) } });
    const [ recovered ] = await second.list();
    expect(recovered).toMatchObject({ state: 'failed', failure: 'interrupted' });
    expect(existsSync(recovered.directory)).toBe(false);
    expect(readdirSync(path.join(managed, 'trash'))).toEqual([]);
    const copy = await ready(second);
    expect(copy.copyId).toBe(partial.copyId);
    expect(copy.state).toBe('ready');
  });

  it('refuses a second manager on the same root', async () => {
    await open();
    await expect(open()).rejects.toMatchObject({ code: 'storage_unsafe' });
  });
});

describe('reclaim', () => {
  const kinds: Array<[ string, (directory: string) => void, string ]> = [
    [ 'uncommitted change', directory => writeFileSync(path.join(directory, 'a.txt'), 'edited\n'), 'uncommitted' ],
    [ 'untracked file', directory => writeFileSync(path.join(directory, 'new.txt'), 'x\n'), 'untracked' ],
    [ 'new commit', directory => { writeFileSync(path.join(directory, 'c.txt'), 'c\n'); git(directory, 'add', 'c.txt'); git(directory, 'commit', '-q', '-m', 'c'); }, 'new_commits' ],
    [ 'stash', directory => { writeFileSync(path.join(directory, 'a.txt'), 'stashed\n'); git(directory, 'stash', 'push', '-q'); }, 'stash' ],
    [ 'other branch', directory => { git(directory, 'checkout', '-q', '-b', 'side'); writeFileSync(path.join(directory, 's.txt'), 's\n'); git(directory, 'add', 's.txt'); git(directory, 'commit', '-q', '-m', 's'); git(directory, 'checkout', '-q', '--detach', 'refs/xpod/base'); }, 'other_branches' ],
  ];

  for (const [ name, change, kind ] of kinds) {
    it(`keeps a failed copy with a ${name}`, async () => {
      const manager = await open();
      const copy = await ready(manager);
      change(copy.directory);
      await manager.markFailed(copy.copyId);
      const result = await manager.reclaim(copy.copyId);
      expect(result).toMatchObject({ reclaimed: false, reason: 'unsaved_changes' });
      expect((result as { unsaved: string[] }).unsaved).toContain(kind);
      expect(existsSync(copy.directory)).toBe(true);
    });
  }

  it('reclaims a clean failed copy and counts ignored files without blocking on them', async () => {
    writeFileSync(path.join(source, '.gitignore'), 'node_modules/\n');
    git(source, 'add', '.gitignore');
    git(source, 'commit', '-q', '-m', 'ignore');
    const manager = await open();
    const copy = await ready(manager);
    mkdirSync(path.join(copy.directory, 'node_modules'));
    writeFileSync(path.join(copy.directory, 'node_modules', 'x.js'), 'x');
    await manager.markFailed(copy.copyId);
    expect(await manager.reclaim(copy.copyId)).toEqual({ reclaimed: true, copyId: copy.copyId, ignoredCount: 1 });
    expect(existsSync(copy.directory)).toBe(false);
    expect((await manager.get(copy.copyId))!.state).toBe('reclaimed');
  });

  it('reclaims saved changes, but not changes made after saving', async () => {
    const manager = await open();
    const copy = await ready(manager);
    writeFileSync(path.join(copy.directory, 'a.txt'), 'edited\n');
    await save(manager, copy.copyId);
    writeFileSync(path.join(copy.directory, 'a.txt'), 'edited again\n');
    expect(await manager.reclaim(copy.copyId)).toMatchObject({ reclaimed: false, reason: 'unsaved_changes', unsaved: [ 'changes_after_save' ] });
  });

  it('reclaims a saved copy untouched since saving', async () => {
    const manager = await open();
    const copy = await ready(manager);
    writeFileSync(path.join(copy.directory, 'a.txt'), 'edited\n');
    await save(manager, copy.copyId);
    expect((await manager.reclaim(copy.copyId)).reclaimed).toBe(true);
    expect(existsSync(copy.directory)).toBe(false);
  });

  it('treats a failed check as not reclaimable', async () => {
    const manager = await open();
    const copy = await ready(manager);
    await manager.markFailed(copy.copyId);
    writeFileSync(path.join(copy.directory, '.git', 'HEAD'), 'garbage\n');
    expect(await manager.reclaim(copy.copyId)).toMatchObject({ reclaimed: false, reason: 'check_failed' });
    expect(existsSync(copy.directory)).toBe(true);
  });

  it('never reclaims a copy in use', async () => {
    const manager = await open();
    const copy = await ready(manager);
    await save(manager, copy.copyId);
    const done = manager.beginUse(copy.copyId);
    expect(await manager.reclaim(copy.copyId)).toMatchObject({ reclaimed: false, reason: 'in_use' });
    done();
    expect((await manager.reclaim(copy.copyId)).reclaimed).toBe(true);
  });

  it('refuses when the registration points outside the root', async () => {
    const manager = await open();
    const copy = await ready(manager);
    await save(manager, copy.copyId);
    const outside = path.join(dir, 'outside');
    mkdirSync(path.join(outside, '.git'), { recursive: true });
    writeFileSync(path.join(outside, 'precious'), 'keep');
    const ledger = path.join(managed, 'ledger', `${copy.copyId}.json`);
    const tampered = { ...JSON.parse(readFileSync(ledger, 'utf8')), directory: outside };
    writeFileSync(ledger, JSON.stringify(tampered));
    expect(await manager.reclaim(copy.copyId)).toMatchObject({ reclaimed: false, reason: 'registration_invalid' });
    expect(existsSync(path.join(outside, 'precious'))).toBe(true);
  });

  it('refuses when the copy directory was replaced by a link', async () => {
    const manager = await open();
    const copy = await ready(manager);
    await save(manager, copy.copyId);
    const outside = path.join(dir, 'outside');
    mkdirSync(path.join(outside, '.git'), { recursive: true });
    writeFileSync(path.join(outside, 'precious'), 'keep');
    rmSync(copy.directory, { recursive: true, force: true });
    symlinkSync(outside, copy.directory);
    expect(await manager.reclaim(copy.copyId)).toMatchObject({ reclaimed: false, reason: 'registration_invalid' });
    expect(existsSync(path.join(outside, 'precious'))).toBe(true);
    // a link inside the copy is never followed on deletion
    rmSync(copy.directory);
  });

  it('never touches directories it did not register', async () => {
    const manager = await open();
    const stranger = path.join(managed, 'copies', 'wc_00000000000000000000000000000000');
    mkdirSync(stranger);
    writeFileSync(path.join(stranger, 'mine'), 'x');
    await manager.recover();
    expect(await manager.reclaim('wc_00000000000000000000000000000000')).toMatchObject({ reason: 'not_found' });
    expect(existsSync(path.join(stranger, 'mine'))).toBe(true);
  });

  it('reclaims expired copies after the retention period only', async () => {
    let now = 1_000_000;
    const manager = await open({ now: () => now });
    const copy = await ready(manager);
    await save(manager, copy.copyId);
    now += 6 * 24 * 3600 * 1000;
    expect(await manager.reclaimExpired()).toEqual([]);
    now += 2 * 24 * 3600 * 1000;
    expect((await manager.reclaimExpired()).map(result => result.reclaimed)).toEqual([ true ]);
  });
});

describe('limits', () => {
  it('reclaims the oldest reclaimable copy first when the count limit is reached', async () => {
    let now = 1000;
    const manager = await open({ registry: { maxCopies: 2 }, now: () => now++ });
    const a = await ready(manager, { key: 'a' });
    const b = await ready(manager, { key: 'b' });
    await save(manager, b.copyId);
    await save(manager, a.copyId);
    const c = await manager.prepare(input({ key: 'c' }));
    expect(c.status).toBe('ready');
    expect((await manager.get(a.copyId))!.state).toBe('reclaimed');
    expect((await manager.get(b.copyId))!.state).toBe('changes_saved');
  });

  it('waits for space without deleting copies that cannot be reclaimed', async () => {
    const manager = await open({ registry: { maxCopies: 2 } });
    const a = await ready(manager, { key: 'a' });
    const b = await ready(manager, { key: 'b' });
    writeFileSync(path.join(b.directory, 'a.txt'), 'dirty\n');
    await manager.markFailed(b.copyId);
    const used = manager.beginUse(a.copyId);
    await save(manager, a.copyId);
    const result = await manager.prepare(input({ key: 'c' }));
    expect(result).toEqual({ status: 'waiting_for_space', reason: 'copy_limit_reached' });
    expect(existsSync(a.directory) && existsSync(b.directory)).toBe(true);
    expect(await manager.list()).toHaveLength(2);
    used();
  });

  it('applies the disk limit', async () => {
    const manager = await open({ registry: { maxDiskBytes: 100 } });
    const result = await manager.prepare(input());
    expect(result).toEqual({ status: 'waiting_for_space', reason: 'disk_limit_reached' });
    expect(await manager.list()).toHaveLength(0);
  });
});

describe('checking a copy never runs what the task wrote', () => {
  function script(name: string): string {
    const file = path.join(dir, name);
    writeFileSync(file, `#!/bin/sh\ntouch ${path.join(dir, 'marker')}\n`, { mode: 0o755 });
    return file;
  }

  async function armed(manager: ManagedWorkCopies) {
    const copy = await ready(manager);
    const run = script('run.sh');
    const included = path.join(dir, 'included.cfg');
    writeFileSync(included, `[filter "y"]\n\tclean = ${run}\n\tsmudge = ${run}\n[core]\n\tfsmonitor = ${run}\n`);
    appendFileSync(path.join(copy.directory, '.git', 'config'), [
      '[filter "x"]', `\tclean = ${run}`, `\tsmudge = ${run}`, `\tprocess = ${run}`, '\trequired = true',
      '[diff "x"]', `\ttextconv = ${run}`, `\tcommand = ${run}`,
      '[core]', `\tfsmonitor = ${run}`, `\tsshCommand = ${run}`, `\tpager = ${run}`, `\thooksPath = ${path.join(copy.directory, '.git', 'hooks')}`,
      `\tattributesFile = ${path.join(dir, 'attrs')}`, '\tuntrackedCache = true',
      '[include]', `\tpath = ${included}`,
      '[remote "origin"]', `\turl = ${source}`, '\tpromisor = true', `\tuploadpack = ${run}`,
      '[extensions]', '\tpartialClone = origin', '',
    ].join('\n'));
    writeFileSync(path.join(dir, 'attrs'), '* filter=y\n');
    writeFileSync(path.join(copy.directory, '.gitattributes'), '* filter=x diff=x\n');
    mkdirSync(path.join(copy.directory, '.git', 'info'), { recursive: true });
    writeFileSync(path.join(copy.directory, '.git', 'info', 'attributes'), '* filter=x diff=x\n');
    for (const hook of [ 'pre-commit', 'post-checkout', 'reference-transaction', 'fsmonitor-watchman', 'post-index-change' ]) {
      mkdirSync(path.join(copy.directory, '.git', 'hooks'), { recursive: true });
      writeFileSync(path.join(copy.directory, '.git', 'hooks', hook), `#!/bin/sh\ntouch ${path.join(dir, 'marker')}\n`, { mode: 0o755 });
    }
    writeFileSync(path.join(copy.directory, 'a.txt'), 'dirty\n');
    return copy;
  }

  it('does not execute filters, fsmonitor, includes, hooks or diff drivers when inspecting', async () => {
    const manager = await open();
    const copy = await armed(manager);
    const inspection = await manager.inspect(copy.copyId);
    expect(existsSync(path.join(dir, 'marker'))).toBe(false);
    expect(inspection.unsaved).toContain('uncommitted');
    await manager.markFailed(copy.copyId);
    expect(await manager.reclaim(copy.copyId)).toMatchObject({ reclaimed: false, reason: 'unsaved_changes' });
    expect(existsSync(path.join(dir, 'marker'))).toBe(false);
  });

  it('does not execute them when saving or reclaiming a clean-looking copy either', async () => {
    const manager = await open();
    const copy = await armed(manager);
    writeFileSync(path.join(copy.directory, 'a.txt'), 'one\n');
    await save(manager, copy.copyId);
    await manager.reclaim(copy.copyId);
    expect(existsSync(path.join(dir, 'marker'))).toBe(false);
  });

  it('does not enter a nested repository the task committed as a submodule', async () => {
    const manager = await open();
    const copy = await ready(manager);
    const run = script('run.sh');
    const nested = path.join(copy.directory, 'nested');
    const git = (cwd: string, ...args: string[]) => execFileSync('git', [ '-c', 'user.name=t', '-c', 'user.email=t@t', ...args ], { cwd, stdio: 'pipe' });
    mkdirSync(nested);
    git(nested, 'init', '-q');
    writeFileSync(path.join(nested, 'f'), 'one');
    git(nested, 'add', 'f');
    git(nested, 'commit', '-qm', 'nested');
    git(copy.directory, 'add', 'nested');
    git(copy.directory, 'commit', '-qm', 'link');
    appendFileSync(path.join(nested, '.git', 'config'), `[filter "x"]\n\tclean = ${run}\n[core]\n\tfsmonitor = ${run}\n`);
    writeFileSync(path.join(nested, '.gitattributes'), '* filter=x\n');
    writeFileSync(path.join(nested, 'f'), 'two');
    await manager.markFailed(copy.copyId);
    expect(await manager.reclaim(copy.copyId)).toMatchObject({ reclaimed: false, reason: 'check_failed' });
    expect(existsSync(path.join(dir, 'marker'))).toBe(false);
    expect(existsSync(copy.directory)).toBe(true);
  });

  it('does not run a nested repository the task left untracked', async () => {
    const manager = await open();
    const copy = await ready(manager);
    const run = script('run.sh');
    const nested = path.join(copy.directory, 'nested');
    mkdirSync(nested);
    execFileSync('git', [ 'init', '-q' ], { cwd: nested, stdio: 'pipe' });
    appendFileSync(path.join(nested, '.git', 'config'), `[filter "x"]\n\tclean = ${run}\n[core]\n\tfsmonitor = ${run}\n`);
    writeFileSync(path.join(nested, '.gitattributes'), '* filter=x\n');
    writeFileSync(path.join(nested, 'f'), 'two');
    await manager.markFailed(copy.copyId);
    expect(await manager.reclaim(copy.copyId)).toMatchObject({ reclaimed: false, reason: 'unsaved_changes' });
    expect(existsSync(path.join(dir, 'marker'))).toBe(false);
  });

  it('refuses copies whose git directory points elsewhere', async () => {
    const manager = await open();
    const copy = await ready(manager);
    await manager.markFailed(copy.copyId);
    writeFileSync(path.join(copy.directory, '.git', 'objects', 'info', 'alternates'), `${path.join(source, '.git', 'objects')}\n`);
    expect(await manager.reclaim(copy.copyId)).toMatchObject({ reclaimed: false, reason: 'check_failed' });
    rmSync(path.join(copy.directory, '.git', 'objects', 'info', 'alternates'));
    const outside = path.join(dir, 'refs-outside');
    mkdirSync(outside);
    rmSync(path.join(copy.directory, '.git', 'refs'), { recursive: true });
    symlinkSync(outside, path.join(copy.directory, '.git', 'refs'));
    expect(await manager.reclaim(copy.copyId)).toMatchObject({ reclaimed: false, reason: 'check_failed' });
    expect(existsSync(copy.directory)).toBe(true);
  });
});

describe('changes a task tries to hide', () => {
  async function failedWith(change: (directory: string) => void) {
    const manager = await open();
    const copy = await ready(manager);
    change(copy.directory);
    await manager.markFailed(copy.copyId);
    return { manager, copy, result: await manager.reclaim(copy.copyId) };
  }

  it('sees files hidden by .git/info/exclude', async () => {
    const { result } = await failedWith(directory => {
      mkdirSync(path.join(directory, '.git', 'info'), { recursive: true });
      appendFileSync(path.join(directory, '.git', 'info', 'exclude'), 'secret.txt\n');
      writeFileSync(path.join(directory, 'secret.txt'), 'x');
    });
    expect(result).toMatchObject({ reclaimed: false, reason: 'unsaved_changes', unsaved: [ 'untracked' ] });
  });

  for (const flag of [ '--assume-unchanged', '--skip-worktree' ]) {
    it(`sees edits hidden by ${flag}`, async () => {
      const { result } = await failedWith(directory => {
        git(directory, 'update-index', flag, 'a.txt');
        writeFileSync(path.join(directory, 'a.txt'), 'hidden edit\n');
      });
      expect(result).toMatchObject({ reclaimed: false, reason: 'unsaved_changes' });
    });
  }

  it('sees edits when core.worktree points elsewhere', async () => {
    const { result } = await failedWith(directory => {
      const decoy = path.join(dir, 'decoy');
      mkdirSync(decoy);
      writeFileSync(path.join(decoy, 'a.txt'), 'one\n');
      appendFileSync(path.join(directory, '.git', 'config'), `[core]\n\tworktree = ${decoy}\n`);
      writeFileSync(path.join(directory, 'a.txt'), 'edit\n');
    });
    expect(result).toMatchObject({ reclaimed: false, reason: 'unsaved_changes' });
  });

  it('sees new commits even when a replace ref hides them', async () => {
    const { result } = await failedWith(directory => {
      writeFileSync(path.join(directory, 'c.txt'), 'c\n');
      git(directory, 'add', 'c.txt');
      git(directory, 'commit', '-q', '-m', 'c');
      git(directory, 'replace', 'HEAD', 'refs/xpod/base');
    });
    expect(result).toMatchObject({ reclaimed: false, reason: 'unsaved_changes' });
    expect((result as { unsaved: string[] }).unsaved).toContain('new_commits');
  });

  it('sees a commit that only survives in the reflog', async () => {
    const { result } = await failedWith(directory => {
      writeFileSync(path.join(directory, 'c.txt'), 'c\n');
      git(directory, 'add', 'c.txt');
      git(directory, 'commit', '-q', '-m', 'c');
      git(directory, 'reset', '-q', '--hard', 'refs/xpod/base');
    });
    expect(result).toMatchObject({ reclaimed: false, reason: 'unsaved_changes' });
    expect((result as { unsaved: string[] }).unsaved).toContain('reflog_commits');
  });
});

describe('save fingerprint', () => {
  it('rejects a mark whose fingerprint no longer matches what is on disk', async () => {
    const manager = await open();
    const copy = await ready(manager);
    writeFileSync(path.join(copy.directory, 'a.txt'), 'saved\n');
    const { fingerprint } = await manager.inspect(copy.copyId);
    writeFileSync(path.join(copy.directory, 'late.txt'), 'made after saving\n');
    await expect(manager.markChangesSaved(copy.copyId, fingerprint)).rejects.toMatchObject({ code: 'fingerprint_mismatch' });
    expect((await manager.get(copy.copyId))!.state).toBe('ready');
  });

  it('notices same-size edits even when the mtime is put back', async () => {
    const manager = await open();
    const copy = await ready(manager);
    const file = path.join(copy.directory, 'a.txt');
    writeFileSync(file, 'aaaa\n');
    const stat = lstatSync(file);
    const { fingerprint } = await manager.inspect(copy.copyId);
    writeFileSync(file, 'bbbb\n');
    utimesSync(file, stat.atime, stat.mtime);
    await expect(manager.markChangesSaved(copy.copyId, fingerprint)).rejects.toMatchObject({ code: 'fingerprint_mismatch' });
  });

  it('notices a file mode change and a link target change', async () => {
    const manager = await open();
    const copy = await ready(manager);
    symlinkSync('one', path.join(copy.directory, 'link'));
    writeFileSync(path.join(copy.directory, 'tool.sh'), 'x');
    const { fingerprint } = await manager.inspect(copy.copyId);
    chmodSync(path.join(copy.directory, 'tool.sh'), 0o755);
    await expect(manager.markChangesSaved(copy.copyId, fingerprint)).rejects.toMatchObject({ code: 'fingerprint_mismatch' });
    const second = (await manager.inspect(copy.copyId)).fingerprint;
    rmSync(path.join(copy.directory, 'link'));
    symlinkSync('two', path.join(copy.directory, 'link'));
    await expect(manager.markChangesSaved(copy.copyId, second)).rejects.toMatchObject({ code: 'fingerprint_mismatch' });
  });

  it('treats a file above the size cap as a failed check', async () => {
    const manager = await open();
    const copy = await ready(manager);
    writeFileSync(path.join(copy.directory, 'huge.bin'), '');
    truncateSync(path.join(copy.directory, 'huge.bin'), 65 * 1024 * 1024);
    await manager.markFailed(copy.copyId);
    expect(await manager.reclaim(copy.copyId)).toMatchObject({ reclaimed: false, reason: 'check_failed' });
    await expect(manager.inspect(copy.copyId)).rejects.toBeInstanceOf(Error);
  });
});

describe('recovery of an interrupted reclaim', () => {
  it('returns to the earlier state when the directory is still there', async () => {
    const first = await open();
    const copy = await ready(first);
    await save(first, copy.copyId);
    await first.close();
    const ledger = path.join(managed, 'ledger', `${copy.copyId}.json`);
    writeFileSync(ledger, JSON.stringify({ ...JSON.parse(readFileSync(ledger, 'utf8')), reclaiming: true }));
    const second = await open();
    const recovered = (await second.get(copy.copyId))!;
    expect(recovered.state).toBe('changes_saved');
    expect(recovered.reclaiming).toBeUndefined();
    expect(existsSync(copy.directory)).toBe(true);
    expect((await second.prepare(input())).status).toBe('exists');
    expect((await second.reclaim(copy.copyId)).reclaimed).toBe(true);
  });

  it('finishes the reclaim when the directory is already gone', async () => {
    const first = await open();
    const copy = await ready(first);
    await save(first, copy.copyId);
    await first.close();
    const ledger = path.join(managed, 'ledger', `${copy.copyId}.json`);
    writeFileSync(ledger, JSON.stringify({ ...JSON.parse(readFileSync(ledger, 'utf8')), reclaiming: true }));
    rmSync(copy.directory, { recursive: true });
    const second = await open();
    expect((await second.get(copy.copyId))!.state).toBe('reclaimed');
  });
});
