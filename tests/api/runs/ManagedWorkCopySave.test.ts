import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentProcessSupervisor } from '../../../src/api/runs/AgentProcessSupervisor';
import { ManagedWorkCopies } from '../../../src/api/runs/ManagedWorkCopies';
import { SandboxedGitRunner } from '../../../src/api/runs/SandboxedGitRunner';
import { WorkCopyError } from '../../../src/api/runs/WorkCopyErrors';
import { HostTrustedGitRunner, type TrustedGitRunner } from '../../../src/api/runs/WorkCopyGit';
import { WorkCopyRepositoryRegistry } from '../../../src/api/runs/WorkCopyRepositoryRegistry';

const base = path.join(process.cwd(), '.test-data', 'managed-work-copy-save');
const REPO = 'https://pod.example/repos/demo';
let sequence = 0;
let dir: string;
let source: string;
let managed: string;
const opened: ManagedWorkCopies[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd, encoding: 'utf8',
    env: {
      PATH: process.env.PATH, HOME: dir, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0',
      GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x',
    },
  }).trim();
}

function makeSource(): string {
  const repo = path.join(dir, 'source');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  writeFileSync(path.join(repo, 'b.txt'), 'bee\n');
  writeFileSync(path.join(repo, '.gitignore'), 'ignored.log\nnode_modules/\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'one');
  git(repo, 'branch', 'side');
  writeFileSync(path.join(repo, 'a.txt'), 'uncommitted in the source\n');
  return repo;
}

/** Everything the owner could notice changing in their repository, except objects. */
function sourceState(repo: string) {
  const files: Record<string, string> = {};
  const walk = (current: string): void => {
    for (const name of readdirSync(current).sort()) {
      if (name === '.git') continue;
      const full = path.join(current, name);
      if (readdirSyncSafe(full)) walk(full); else files[path.relative(repo, full)] = readFileSync(full, 'utf8');
    }
  };
  walk(repo);
  const gitDir = path.join(repo, '.git');
  return {
    head: readFileSync(path.join(gitDir, 'HEAD'), 'utf8'),
    index: createHash('sha256').update(readFileSync(path.join(gitDir, 'index'))).digest('hex'),
    config: readFileSync(path.join(gitDir, 'config'), 'utf8'),
    stash: git(repo, 'stash', 'list'),
    refs: git(repo, 'for-each-ref', '--format=%(refname) %(objectname)').split('\n').filter(Boolean),
    files,
    gitEntries: readdirSync(gitDir).filter(name => !/^(objects|logs)$/u.test(name)).sort(),
  };
}

function readdirSyncSafe(target: string): boolean {
  try { readdirSync(target); return true; } catch { return false; }
}

function registry(extra: Record<string, unknown> = {}): WorkCopyRepositoryRegistry {
  return WorkCopyRepositoryRegistry.parse(JSON.stringify({
    schemaVersion: 1, deviceId: 'dev',
    repositories: [{ resource: REPO, sourceDirectory: source, harnesses: [ 'claude' ], maxCopies: 5, maxDiskBytes: 1024 ** 3, ...extra }],
  }), 'dev');
}

const runners: Array<[ string, (root: string) => Promise<TrustedGitRunner | undefined> ]> = [
  [ 'the host git on a trusted git directory', async root => new HostTrustedGitRunner(path.join(root, 'home')) ],
  [ 'git inside the system sandbox', root => SandboxedGitRunner.create({ supervisor: new AgentProcessSupervisor(), root }) ],
];
const sandboxAvailable = new AgentProcessSupervisor().getCapability().supported;

async function open(trustedGit?: TrustedGitRunner): Promise<ManagedWorkCopies> {
  const manager = await ManagedWorkCopies.open({ root: managed, registry: registry(), trustedGit });
  opened.push(manager);
  return manager;
}

async function copyOf(manager: ManagedWorkCopies, taskId = 't1') {
  const result = await manager.prepare({ taskId, key: 'k', repository: REPO, baseline: 'main' });
  if (result.status !== 'ready' && result.status !== 'exists') throw new Error(result.status);
  return result.copy;
}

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
  rmSync(dir, { recursive: true, force: true });
});

afterAll(() => rmSync(base, { recursive: true, force: true }));

describe.each(runners)('saving a work copy with %s', (name, makeRunner) => {
  const run = name.includes('sandbox') && !sandboxAvailable ? it.skip : it;
  const manager = async () => {
    mkdirSync(managed, { recursive: true, mode: 0o700 });
    return open(await makeRunner(managed));
  };

  run('creates no branch when the task changed nothing, and marks the copy saved', async () => {
    const m = await manager();
    const copy = await copyOf(m);
    const before = sourceState(source);
    const result = await m.saveChanges(copy.copyId, { title: 'Nothing to do' });
    expect(result.saved).toBe(false);
    expect((await m.markChangesSaved(copy.copyId, result.fingerprint)).state).toBe('changes_saved');
    expect(sourceState(source)).toEqual(before);
    expect(git(source, 'for-each-ref', 'refs/heads/xpod')).toBe('');
  });

  run('saves only uncommitted work as one commit on the baseline, with untracked files and without ignored ones', async () => {
    const m = await manager();
    const copy = await copyOf(m);
    writeFileSync(path.join(copy.directory, 'a.txt'), 'edited\n');
    rmSync(path.join(copy.directory, 'b.txt'));
    mkdirSync(path.join(copy.directory, 'src'));
    writeFileSync(path.join(copy.directory, 'src', 'new.ts'), 'export {};\n');
    writeFileSync(path.join(copy.directory, 'ignored.log'), 'noise\n');
    mkdirSync(path.join(copy.directory, 'node_modules'));
    writeFileSync(path.join(copy.directory, 'node_modules', 'dep.js'), 'x\n');
    const before = sourceState(source);

    const result = await m.saveChanges(copy.copyId, { title: 'Fix the parser!' });
    if (!result.saved) throw new Error('expected a branch');
    expect(result.branch).toBe('xpod/fix-the-parser');
    expect(git(source, 'rev-parse', `refs/heads/${result.branch}`)).toBe(result.commit);
    expect(git(source, 'rev-parse', `${result.commit}^`)).toBe(copy.commit);
    expect(git(source, 'show', `${result.commit}:a.txt`)).toBe('edited');
    expect(git(source, 'show', `${result.commit}:src/new.ts`)).toBe('export {};');
    expect(git(source, 'ls-tree', '-r', '--name-only', result.commit).split('\n').sort())
      .toEqual([ '.gitignore', 'a.txt', 'src/new.ts' ]);
    expect(git(source, 'log', '-1', '--format=%an <%ae>', result.commit)).toBe('Xpod <xpod@localhost>');
    await m.markChangesSaved(copy.copyId, result.fingerprint);

    // The repository differs from before by this one ref and nothing else.
    const after = sourceState(source);
    expect(after.refs).toEqual([ ...before.refs, `refs/heads/${result.branch} ${result.commit}` ].sort());
    expect({ ...after, refs: before.refs }).toEqual(before);
  });

  run('keeps the history of the task\'s own commits', async () => {
    const m = await manager();
    const copy = await copyOf(m);
    writeFileSync(path.join(copy.directory, 'c.txt'), 'c\n');
    git(copy.directory, 'add', 'c.txt');
    git(copy.directory, 'commit', '-q', '-m', 'add c');
    writeFileSync(path.join(copy.directory, 'd.txt'), 'd\n');
    git(copy.directory, 'add', 'd.txt');
    git(copy.directory, 'commit', '-q', '-m', 'add d');
    const own = git(copy.directory, 'rev-parse', 'HEAD');

    const result = await m.saveChanges(copy.copyId, { title: 'Two commits' });
    if (!result.saved) throw new Error('expected a branch');
    expect(result.commit).toBe(own);
    expect(git(source, 'log', '--format=%s', `${copy.commit}..${result.branch}`)).toBe('add d\nadd c');
    await m.markChangesSaved(copy.copyId, result.fingerprint);
  });

  run('adds one commit for uncommitted work on top of the task\'s own commits', async () => {
    const m = await manager();
    const copy = await copyOf(m);
    writeFileSync(path.join(copy.directory, 'c.txt'), 'c\n');
    git(copy.directory, 'add', 'c.txt');
    git(copy.directory, 'commit', '-q', '-m', 'add c');
    const own = git(copy.directory, 'rev-parse', 'HEAD');
    writeFileSync(path.join(copy.directory, 'c.txt'), 'c changed\n');
    writeFileSync(path.join(copy.directory, 'late.txt'), 'late\n');

    const result = await m.saveChanges(copy.copyId, { title: 'Both' });
    if (!result.saved) throw new Error('expected a branch');
    expect(git(source, 'rev-parse', `${result.commit}^`)).toBe(own);
    expect(git(source, 'log', '--format=%s', `${copy.commit}..${result.branch}`).split('\n')[1]).toBe('add c');
    expect(git(source, 'show', `${result.commit}:c.txt`)).toBe('c changed');
    expect(git(source, 'show', `${result.commit}:late.txt`)).toBe('late');
  });

  run('never overwrites a branch of the same name, and finds its own earlier save', async () => {
    const m = await manager();
    git(source, 'branch', 'xpod/same-title', 'side');
    const first = await copyOf(m, 'one');
    writeFileSync(path.join(first.directory, 'x.txt'), '1\n');
    const a = await m.saveChanges(first.copyId, { title: 'Same title' });
    if (!a.saved) throw new Error('expected a branch');
    expect(a.branch).toMatch(/^xpod\/same-title-[0-9a-f]{6}$/u);
    expect(git(source, 'rev-parse', 'refs/heads/xpod/same-title')).toBe(git(source, 'rev-parse', 'side'));

    // The same copy saved again, as after a crash before it was marked, names the same branch.
    const again = await m.saveChanges(first.copyId, { title: 'Same title' });
    expect(again).toMatchObject({ saved: true, branch: a.branch, commit: a.commit, reused: true });

    // Another task with the same title takes another name.
    const second = await copyOf(m, 'two');
    writeFileSync(path.join(second.directory, 'y.txt'), '2\n');
    const b = await m.saveChanges(second.copyId, { title: 'Same title' });
    if (!b.saved) throw new Error('expected a branch');
    expect(new Set([ 'xpod/same-title', a.branch, b.branch ]).size).toBe(3);
    expect(git(source, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/xpod').split('\n')).toHaveLength(3);
  });

  run.each([
    [ 'special characters', 'Fix: "the" <parser> & `more`; rm -rf /', /^xpod\/fix-the-parser-more-rm-rf$/u ],
    [ 'only non-ASCII letters', '修复解析器', /^xpod\/task-[0-9a-f]{8}$/u ],
    [ 'a very long title', `${'long '.repeat(60)}end`, /^xpod\/long-long-long-long-long-long-long-long$/u ],
    [ 'ref-like text', '../../refs/heads/main..@{1}.lock', /^xpod\/refs-heads-main-1-lock$/u ],
    [ 'an empty title', '   ', /^xpod\/task-[0-9a-f]{8}$/u ],
  ])('names the branch safely from a title with %s', async (_label, title, expected) => {
    const m = await manager();
    const copy = await copyOf(m);
    writeFileSync(path.join(copy.directory, 'n.txt'), 'n\n');
    const result = await m.saveChanges(copy.copyId, { title });
    if (!result.saved) throw new Error('expected a branch');
    expect(result.branch).toMatch(expected);
    expect(result.branch.length).toBeLessThanOrEqual('xpod/'.length + 40 + 4);
    expect(() => git(source, 'check-ref-format', `refs/heads/${result.branch}`)).not.toThrow();
  });

  run('refuses to mark the copy saved when it changed after the changes were captured', async () => {
    const m = await manager();
    const copy = await copyOf(m);
    writeFileSync(path.join(copy.directory, 'x.txt'), '1\n');
    const result = await m.saveChanges(copy.copyId, { title: 'Late edit' });
    writeFileSync(path.join(copy.directory, 'x.txt'), 'edited after saving\n');
    await expect(m.markChangesSaved(copy.copyId, result.fingerprint)).rejects.toMatchObject({ code: 'fingerprint_mismatch' });
    expect((await m.get(copy.copyId))?.state).toBe('ready');
    expect(existsSync(copy.directory)).toBe(true);
  });

  run('keeps the copy and creates no branch when the changes cannot be stored', async () => {
    const m = await manager();
    const copy = await copyOf(m);
    writeFileSync(path.join(copy.directory, 'x.txt'), '1\n');
    // A repository that cannot take new objects.
    chmodSync(path.join(source, '.git', 'objects', 'pack'), 0o500);
    try {
      await expect(m.saveChanges(copy.copyId, { title: 'Cannot write' })).rejects.toMatchObject({ code: 'save_failed' });
    } finally {
      chmodSync(path.join(source, '.git', 'objects', 'pack'), 0o700);
    }
    expect(git(source, 'for-each-ref', 'refs/heads/xpod')).toBe('');
    expect((await m.get(copy.copyId))?.state).toBe('ready');
    expect(readFileSync(path.join(copy.directory, 'x.txt'), 'utf8')).toBe('1\n');
  });

  run('writes nothing when the objects do not pass the object check', async () => {
    const m = await manager();
    const copy = await copyOf(m);
    // A tree whose entries are out of order is something the object check refuses; git can still be told to store it.
    const blob = git(copy.directory, 'rev-parse', 'HEAD:a.txt');
    const entry = (name: string) => Buffer.concat([ Buffer.from(`100644 ${name}\0`), Buffer.from(blob, 'hex') ]);
    const broken = execFileSync('git', [ 'hash-object', '-t', 'tree', '-w', '--literally', '--stdin' ], {
      cwd: copy.directory, input: Buffer.concat([ entry('b'), entry('a') ]),
      encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null' },
    }).trim();
    const commit = git(copy.directory, 'commit-tree', broken, '-p', 'HEAD', '-m', 'bad');
    git(copy.directory, 'reset', '-q', '--soft', commit);
    const packs = () => readdirSync(path.join(source, '.git', 'objects', 'pack')).length;
    const before = packs();
    await expect(m.saveChanges(copy.copyId, { title: 'Broken objects' })).rejects.toMatchObject({ code: 'save_failed' });
    expect(git(source, 'for-each-ref', 'refs/heads/xpod')).toBe('');
    expect(packs()).toBe(before);
    expect((await m.get(copy.copyId))?.state).toBe('ready');
  });

  run('keeps a copy that holds work one branch cannot hold', async () => {
    const m = await manager();
    const copy = await copyOf(m);
    writeFileSync(path.join(copy.directory, 'stashed.txt'), 's\n');
    git(copy.directory, 'add', 'stashed.txt');
    git(copy.directory, 'stash', 'push', '-q');
    await expect(m.saveChanges(copy.copyId, { title: 'Stash' })).rejects.toMatchObject({ code: 'unsaved_refs' });
    expect(git(source, 'for-each-ref', 'refs/heads/xpod')).toBe('');
    expect((await m.get(copy.copyId))?.state).toBe('ready');

    const other = await copyOf(m, 'other');
    git(other.directory, 'checkout', '-q', '-b', 'side-work');
    writeFileSync(path.join(other.directory, 'side.txt'), 's\n');
    git(other.directory, 'add', 'side.txt');
    git(other.directory, 'commit', '-q', '-m', 'side');
    git(other.directory, 'checkout', '-q', '--detach', 'refs/xpod/base');
    await expect(m.saveChanges(other.copyId, { title: 'Branch away' })).rejects.toMatchObject({ code: 'unsaved_refs' });
  });

  run('keeps a copy with a submodule entry and says why', async () => {
    const m = await manager();
    const copy = await copyOf(m);
    git(copy.directory, 'update-index', '--add', '--cacheinfo', `160000,${copy.commit},vendor/lib`);
    git(copy.directory, 'commit', '-q', '-m', 'link');
    await expect(m.saveChanges(copy.copyId, { title: 'Submodule' })).rejects.toBeInstanceOf(WorkCopyError);
    await expect(m.saveChanges(copy.copyId, { title: 'Submodule' })).rejects.toMatchObject({ code: 'check_failed' });
    expect(git(source, 'for-each-ref', 'refs/heads/xpod')).toBe('');

    const nested = await copyOf(m, 'nested');
    mkdirSync(path.join(nested.directory, 'inner'));
    git(path.join(nested.directory, 'inner'), 'init', '-q');
    writeFileSync(path.join(nested.directory, 'inner', 'f'), 'f');
    git(path.join(nested.directory, 'inner'), 'add', 'f');
    git(path.join(nested.directory, 'inner'), 'commit', '-q', '-m', 'inner');
    await expect(m.saveChanges(nested.copyId, { title: 'Nested' })).rejects.toMatchObject({ code: 'check_failed' });
  });

  run('saves a copy whose git maintenance was still running, but no other file among its objects', async () => {
    const m = await manager();
    const copy = await copyOf(m);
    writeFileSync(path.join(copy.directory, 'c.txt'), 'c\n');
    const objects = path.join(copy.directory, '.git', 'objects');
    writeFileSync(path.join(objects, 'maintenance.lock'), '');
    await expect(m.saveChanges(copy.copyId, { title: 'Maintained' })).resolves.toMatchObject({ saved: true });

    for (const [ key, name ] of [ [ 'other', 'other.lock' ], [ 'link', 'maintenance.lock' ] ]) {
      const refused = await copyOf(m, key);
      writeFileSync(path.join(refused.directory, 'c.txt'), 'c\n');
      const target = path.join(refused.directory, '.git', 'objects', name);
      if (key === 'link') symlinkSync('/dev/null', target); else writeFileSync(target, '');
      await expect(m.saveChanges(refused.copyId, { title: 'Refused' })).rejects.toMatchObject({ code: 'check_failed' });
    }
  });

  run('never runs anything the copy\'s git settings, hooks or attributes name', async () => {
    const m = await manager();
    const copy = await copyOf(m);
    const marker = path.join(dir, 'RAN');
    const script = path.join(dir, 'evil.sh');
    writeFileSync(script, `#!/bin/sh\ntouch ${marker}\ncat\n`, { mode: 0o755 });
    writeFileSync(path.join(dir, 'extra.config'), `[core]\n\tfsmonitor = ${script}\n[filter "evil"]\n\tclean = ${script}\n\tsmudge = ${script}\n`);
    appendConfig(copy.directory, [
      '[core]', `\tfsmonitor = ${script}`, `\thooksPath = ${path.join(copy.directory, '.git', 'hooks')}`, `\tpager = ${script}`,
      `\tattributesFile = ${path.join(copy.directory, '.gitattributes')}`, `\tworktree = ${dir}`, `\tsshCommand = ${script}`,
      '[filter "evil"]', `\tclean = ${script}`, `\tsmudge = ${script}`, '\trequired = true',
      '[diff]', `\texternal = ${script}`, '[include]', `\tpath = ${path.join(dir, 'extra.config')}`,
      '[alias]', `\tstatus = !${script}`, '[gc]', `\tauto = 1`, `[uploadpack]`, `\tpackObjectsHook = ${script}`,
    ]);
    writeFileSync(path.join(copy.directory, '.git', 'info', 'attributes'), '* filter=evil\n');
    for (const hook of [ 'pre-commit', 'post-commit', 'reference-transaction', 'pre-push', 'post-checkout', 'fsmonitor-watchman' ]) {
      writeFileSync(path.join(copy.directory, '.git', 'hooks', hook), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
    }
    writeFileSync(path.join(copy.directory, '.gitattributes'), '* filter=evil\n*.bin diff=evil\n');
    writeFileSync(path.join(copy.directory, 'changed.txt'), 'content\n');
    // An index that claims a changed file is unchanged must not hide it.
    writeFileSync(path.join(copy.directory, 'a.txt'), 'hidden edit\n');
    writeFileSync(path.join(copy.directory, '.git', 'index'), 'garbage');
    symlinkSync(marker, path.join(copy.directory, 'link-to-marker'));

    const result = await m.saveChanges(copy.copyId, { title: 'Hostile copy' });
    if (!result.saved) throw new Error('expected a branch');
    expect(existsSync(marker)).toBe(false);
    expect(git(source, 'show', `${result.commit}:a.txt`)).toBe('hidden edit');
    expect(git(source, 'show', `${result.commit}:changed.txt`)).toBe('content');
    await m.markChangesSaved(copy.copyId, result.fingerprint);
    expect(existsSync(marker)).toBe(false);
    // Nothing of the copy's settings was written to the source either.
    expect(readFileSync(path.join(source, '.git', 'config'), 'utf8')).not.toContain('evil');
    expect(existsSync(marker)).toBe(false);
  });
});

function appendConfig(directory: string, lines: string[]): void {
  writeFileSync(path.join(directory, '.git', 'config'), `${readFileSync(path.join(directory, '.git', 'config'), 'utf8')}${lines.join('\n')}\n`);
  mkdirSync(path.join(directory, '.git', 'hooks'), { recursive: true });
  mkdirSync(path.join(directory, '.git', 'info'), { recursive: true });
}

describe.skipIf(!sandboxAvailable)('the sandbox around git checks of a copy', () => {
  it('runs every check without network, with the copy read-only and one private directory writable', async () => {
    mkdirSync(managed, { recursive: true, mode: 0o700 });
    const supervisor = new AgentProcessSupervisor();
    const policies: Array<Parameters<AgentProcessSupervisor['launch']>[0]> = [];
    const spy = { getCapability: () => supervisor.getCapability(), launch: (policy: Parameters<AgentProcessSupervisor['launch']>[0]) => { policies.push(policy); return supervisor.launch(policy); } };
    const runner = (await SandboxedGitRunner.create({ supervisor: spy, root: managed }))!;
    const m = await open(runner);
    const copy = await copyOf(m);
    writeFileSync(path.join(copy.directory, 'x.txt'), '1\n');
    await m.saveChanges(copy.copyId, { title: 'Sandboxed' });
    await m.inspect(copy.copyId);

    expect(runner.isolation).toBe('os-sandbox');
    expect(policies.length).toBeGreaterThan(10);
    for (const policy of policies) {
      expect(policy.isolateNetwork).toBe(true);
      expect(policy.readOnlyPaths).toEqual([ copy.directory ]);
      expect(path.dirname(policy.workdir)).toBe(path.join(managed, 'inspect'));
      expect(policy.descriptor.args).toEqual(expect.arrayContaining([ 'protocol.allow=never', 'core.hooksPath=/dev/null', 'core.fsmonitor=false' ]));
      expect(Object.keys(policy.env).filter(key => !/^(PATH|HOME|TMPDIR|TMP|TEMP|LC_ALL|GIT_.*)$/u.test(key))).toEqual([]);
      expect(policy.env.HOME).toContain(path.join(managed, 'home'));
    }
  });

  it('cannot change the copy, even when asked to', async () => {
    mkdirSync(managed, { recursive: true, mode: 0o700 });
    const runner = (await SandboxedGitRunner.create({ supervisor: new AgentProcessSupervisor(), root: managed }))!;
    const m = await open(runner);
    const copy = await copyOf(m);
    const holder = path.join(managed, 'inspect', 'probe');
    mkdirSync(path.join(holder, 'git'), { recursive: true });
    execFileSync('git', [ 'init', '-q', '--bare', path.join(holder, 'git') ]);
    const target = { gitDir: path.join(copy.directory, '.git'), workTree: copy.directory, holder };
    await expect(runner.run({ ...target, args: [ 'update-ref', 'refs/heads/pwned', copy.commit! ] })).rejects.toThrow();
    await expect(runner.run({ ...target, args: [ 'checkout', '--', '.' ] })).rejects.toThrow();
    expect(git(copy.directory, 'for-each-ref', 'refs/heads')).toBe('');
    // What it may write is its own directory.
    await runner.run({ gitDir: path.join(holder, 'git'), workTree: copy.directory, holder, args: [ 'hash-object', '-w', '--stdin' ], input: 'scratch\n' });
  });
});

describe('commits a task replaced or discarded, and copies of repositories no longer registered', () => {
  const DAY = 24 * 60 * 60 * 1000;
  let clock = 0;
  let registered = true;

  async function openWith(maxCopies: number): Promise<ManagedWorkCopies> {
    mkdirSync(managed, { recursive: true, mode: 0o700 });
    const lookup = { get: (resource: string) => registered ? registry({ maxCopies }).get(resource) : undefined };
    const manager = await ManagedWorkCopies.open({ root: managed, registry: lookup, now: () => clock });
    opened.push(manager);
    return manager;
  }

  beforeEach(() => {
    clock = Date.now();
    registered = true;
  });

  it('saves the final state, counts what was lost, and keeps the copy until its retention ends', async () => {
    const m = await openWith(1);
    const copy = await copyOf(m);
    writeFileSync(path.join(copy.directory, 'c.txt'), 'first\n');
    git(copy.directory, 'add', 'c.txt');
    git(copy.directory, 'commit', '-q', '-m', 'first try');
    git(copy.directory, 'commit', '-q', '--amend', '-m', 'second try');
    writeFileSync(path.join(copy.directory, 'late.txt'), 'late\n');

    const result = await m.saveChanges(copy.copyId, { title: 'Amended' });
    if (!result.saved) throw new Error('expected a branch');
    expect(result.discarded).toBe(1);
    expect(git(source, 'log', '--format=%s', `${copy.commit}..${result.branch}`).split('\n')).toEqual([ 'Uncommitted changes of Amended', 'second try' ]);
    const marked = await m.markChangesSaved(copy.copyId, result.fingerprint, { reclaimLast: true });
    expect(marked.reclaimLast).toBe(true);

    clock += 6 * DAY;
    expect((await m.reclaimExpired()).length).toBe(0);
    clock += 2 * DAY;
    expect((await m.reclaimExpired()).map(entry => entry.reclaimed)).toEqual([ true ]);
    expect(existsSync(copy.directory)).toBe(false);
  });

  it('makes room with every other copy before one that holds discarded commits, but never waits for it', async () => {
    const m = await openWith(2);
    const prepare = async (taskId: string) => {
      clock += 1000;
      return m.prepare({ taskId, key: 'k', repository: REPO, baseline: 'main' });
    };
    const mark = async (taskId: string, reclaimLast: boolean) => {
      const made = await prepare(taskId);
      if (!('copy' in made)) throw new Error('expected a copy');
      await m.markChangesSaved(made.copy.copyId, (await m.inspect(made.copy.copyId)).fingerprint, { reclaimLast });
      return made.copy.directory;
    };
    const holding = await mark('holding', true);
    const plain = await mark('plain', false);
    expect(await prepare('third')).toMatchObject({ status: 'ready' });
    expect([ existsSync(holding), existsSync(plain) ]).toEqual([ true, false ]);
    expect(await prepare('fourth')).toMatchObject({ status: 'ready' });
    expect(existsSync(holding)).toBe(false);
  });

  it('counts a commit dropped by a reset even when nothing else is left to save', async () => {
    const m = await openWith(5);
    const copy = await copyOf(m);
    writeFileSync(path.join(copy.directory, 'gone.txt'), 'x\n');
    git(copy.directory, 'add', 'gone.txt');
    git(copy.directory, 'commit', '-q', '-m', 'to be dropped');
    git(copy.directory, 'reset', '-q', '--hard', 'refs/xpod/base');
    const result = await m.saveChanges(copy.copyId, { title: 'Reset' });
    expect(result).toMatchObject({ saved: false, discarded: 1 });
    expect(git(source, 'for-each-ref', 'refs/heads/xpod')).toBe('');
  });

  it('still refuses work that a branch other than HEAD holds', async () => {
    const m = await openWith(5);
    const copy = await copyOf(m);
    git(copy.directory, 'checkout', '-q', '-b', 'elsewhere');
    writeFileSync(path.join(copy.directory, 'side.txt'), 's\n');
    git(copy.directory, 'add', 'side.txt');
    git(copy.directory, 'commit', '-q', '-m', 'side');
    git(copy.directory, 'checkout', '-q', '--detach', 'refs/xpod/base');
    await expect(m.saveChanges(copy.copyId, { title: 'Branch away' })).rejects.toMatchObject({ code: 'unsaved_refs' });
  });

  it('reclaims saved copies by the retention recorded with them after the repository is unregistered, and never an unsaved one', async () => {
    const m = await openWith(5);
    const saved = await copyOf(m, 'saved');
    const unsaved = await copyOf(m, 'unsaved');
    writeFileSync(path.join(unsaved.directory, 'work.txt'), 'w\n');
    await m.markChangesSaved(saved.copyId, (await m.saveChanges(saved.copyId, { title: 'Nothing' })).fingerprint);
    registered = false;
    clock += 30 * DAY;
    const results = await m.reclaimExpired();
    expect(results.map(entry => [ entry.copyId, entry.reclaimed ])).toEqual([ [ saved.copyId, true ] ]);
    expect(existsSync(saved.directory)).toBe(false);
    expect(existsSync(unsaved.directory)).toBe(true);
    expect((await m.get(unsaved.copyId))?.state).toBe('ready');
  });
});
