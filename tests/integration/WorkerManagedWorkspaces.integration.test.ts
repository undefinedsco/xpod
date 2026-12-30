import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildTaskCancelSparqlUpdate, buildTaskDispatchSparqlUpdate } from '../../packages/xpod-cli/src/commands/task';
import type { AgentWorker } from '../../src/api/runs/AgentWorker';
import { runAgentWorkerCommand } from '../../src/api/runs/AgentWorkerCommand';
import { ManagedWorkCopies, type WorkCopyRecord } from '../../src/api/runs/ManagedWorkCopies';
import type { RepositoryWorkStep } from '../../src/api/runs/RepositoryWork';
import { gitIn, startWorkerFixture, type FixtureHarness, type WorkerFixture } from './helpers/workerFixture';

let fixture: WorkerFixture;
let source: string;
let resource: string;
let deviceId: string;
const workers: AgentWorker[] = [];
let sequence = 0;

/** What the owner could notice changing in their repository, apart from objects. */
function sourceState(repo: string) {
  const files: Record<string, string> = {};
  const walk = (current: string): void => {
    for (const name of readdirSync(current).sort()) {
      if (name === '.git') continue;
      const full = path.join(current, name);
      try { readdirSync(full); walk(full); } catch { files[path.relative(repo, full)] = readFileSync(full, 'utf8'); }
    }
  };
  walk(repo);
  const gitDir = path.join(repo, '.git');
  return {
    head: readFileSync(path.join(gitDir, 'HEAD'), 'utf8'),
    index: createHash('sha256').update(readFileSync(path.join(gitDir, 'index'))).digest('hex'),
    config: readFileSync(path.join(gitDir, 'config'), 'utf8'),
    stash: gitIn(repo, 'stash', 'list'),
    refs: gitIn(repo, 'for-each-ref', '--format=%(refname) %(objectname)').split('\n').filter(Boolean),
    files,
    gitEntries: readdirSync(gitDir).filter(name => !/^(objects|logs)$/u.test(name)).sort(),
  };
}

function edit(spec: Record<string, unknown>): string {
  return `fixture-edit:${JSON.stringify(spec)}`;
}

async function dispatch(input: {
  instruction: string; title?: string; repository?: string; baseRef?: string; runner?: string; workspace?: string; device?: string;
}): Promise<string> {
  const update = buildTaskDispatchSparqlUpdate({
    title: input.title ?? 'A task', targetAgentId: 'worker', runner: input.runner ?? 'acp:claude',
    executionDeviceId: input.device ?? deviceId, instruction: input.instruction,
    ...(input.workspace ? { workspace: input.workspace } : { repository: input.repository ?? resource, baseRef: input.baseRef ?? 'main' }),
  });
  await fixture.patch(update);
  return `index.ttl#${/<#(task-[0-9a-f]{12})>/u.exec(update)![1]}`;
}

async function startWorker(options: Parameters<WorkerFixture['openWorker']>[0] & Record<string, unknown> = {}): Promise<AgentWorker> {
  const worker = await fixture.openWorker(options);
  workers.push(worker);
  return worker;
}

async function pollUntil(worker: AgentWorker, check: () => Promise<void>, timeout = 40_000): Promise<void> {
  await vi.waitFor(async () => {
    await worker.poll();
    await check();
  }, { timeout, interval: 300 });
}

const status = async (id: string) => (await fixture.load(id)).status;
const notes = async (id: string) => (await fixture.load(id)).notes ?? '';

function branches(): string[] {
  return gitIn(source, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/xpod').split('\n').filter(Boolean).sort();
}

async function workCopyRows(): Promise<Array<Record<string, string>>> {
  const response = await fixture.session.fetch(new URL('.data/work-copies/-/sparql', fixture.owner.podUrl), {
    method: 'POST', headers: { 'Content-Type': 'application/sparql-query', Accept: 'application/sparql-results+json' },
    body: `PREFIX udfs: <https://undefineds.co/ns#>
SELECT ?task ?repository ?device ?status ?baseRef ?baseCommit ?failure WHERE {
  ?copy a udfs:WorkCopy ; udfs:task ?task ; udfs:repository ?repository ; udfs:executionDevice ?device ; udfs:status ?status .
  OPTIONAL { ?copy udfs:baseRef ?baseRef . } OPTIONAL { ?copy udfs:baseCommit ?baseCommit . } OPTIONAL { ?copy udfs:lastFailureCode ?failure . }
}`,
  });
  expect(response.ok).toBe(true);
  const { results } = await response.json() as { results: { bindings: Record<string, { value: string }>[] } };
  return results.bindings.map(row => Object.fromEntries(Object.entries(row).map(([ key, value ]) => [ key, value.value ])));
}

/** Runs one worker and closes it, so the next one can take the lock like a restarted process. */
async function withWorker<T>(options: Parameters<WorkerFixture['openWorker']>[0], run: (worker: AgentWorker) => Promise<T>): Promise<T> {
  const worker = await startWorker(options);
  try {
    return await run(worker);
  } finally {
    await worker.close();
    workers.splice(workers.indexOf(worker), 1);
  }
}

function ledger(): WorkCopyRecord[] {
  const directory = path.join(fixture.workerRoot, 'work-copies', 'ledger');
  return existsSync(directory)
    ? readdirSync(directory).filter(name => name.endsWith('.json')).map(name => JSON.parse(readFileSync(path.join(directory, name), 'utf8')) as WorkCopyRecord)
    : [];
}

const copyOf = (id: string): WorkCopyRecord => {
  const record = ledger().find(entry => entry.taskId.endsWith(id.slice(id.lastIndexOf('#') + 1)));
  if (!record) throw new Error(`No work copy for ${id}`);
  return record;
};

/** How many prompts the executors received in the copy of one task, over every worker that ran it. */
function promptsFor(id: string): number {
  const directory = copyOf(id).directory;
  const sessions = new Set(fixture.launch.mock.calls.filter(([ policy ]) => policy.workdir === directory).map(([ policy ]) => policy.sessionDir));
  return [ ...sessions ].map(session => path.join(session, 'fixture-methods')).filter(file => existsSync(file))
    .flatMap(file => readFileSync(file, 'utf8').split('\n').filter(method => method === 'session/prompt')).length;
}

const approvals = async (): Promise<string[]> => {
  const response = await fixture.session.fetch(new URL('.data/approvals/-/sparql', fixture.owner.podUrl), {
    method: 'POST', headers: { 'Content-Type': 'application/sparql-query', Accept: 'application/sparql-results+json' },
    body: 'PREFIX udfs: <https://undefineds.co/ns#> SELECT ?status WHERE { ?approval a udfs:ApprovalRequest ; udfs:status ?status . }',
  });
  const { results } = await response.json() as { results: { bindings: Record<string, { value: string }>[] } };
  return results.bindings.map(row => row.status.value);
};

/** A hostile Pod writer is not limited to what the CLI accepts, so these tasks are rewritten after it built them. */
async function dispatchRaw(rewrite: (update: string) => string, input: Parameters<typeof dispatch>[0]): Promise<string> {
  const update = rewrite(buildTaskDispatchSparqlUpdate({
    title: input.title ?? 'A task', targetAgentId: 'worker', runner: input.runner ?? 'acp:claude',
    executionDeviceId: deviceId, instruction: input.instruction, repository: input.repository ?? resource, baseRef: 'main',
  }));
  await fixture.patch(update);
  return `index.ttl#${/<#(task-[0-9a-f]{12})>/u.exec(update)![1]}`;
}

beforeAll(async () => {
  fixture = await startWorkerFixture('managed');
  const repo = path.join(fixture.root, 'demo');
  mkdirSync(repo);
  gitIn(repo, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  writeFileSync(path.join(repo, '.gitignore'), 'ignored.log\n');
  gitIn(repo, 'add', '.');
  gitIn(repo, 'commit', '-q', '-m', 'one');
  // The owner's own uncommitted work in the source must stay exactly as it is.
  writeFileSync(path.join(repo, 'a.txt'), 'the owner is editing this\n');
  source = realpathSync(repo);
  resource = await fixture.registerRepository(source, [ 'claude', 'codex' ], [ '--routine', 'work', '--max-copies', '30' ]);
  deviceId = await fixture.deviceId();
}, 120_000);

afterAll(async () => {
  for (const worker of workers.splice(0)) await worker.close().catch(() => undefined);
  await fixture?.stop();
  vi.unstubAllEnvs();
});

describe.skipIf(process.platform === 'win32')('tasks that name a repository', () => {
  it.each([ 'claude', 'codex' ] as FixtureHarness[])('make a copy, run %s in it, and leave the work as a branch of the source', async harness => {
    const worker = await startWorker();
    const before = sourceState(source);
    const id = await dispatch({
      title: `Add output (${harness})`, runner: `acp:${harness}`,
      instruction: edit({ write: { 'out.txt': 'hello\n', 'ignored.log': 'noise\n' } }),
    });
    await pollUntil(worker, async () => expect(await status(id), fixture.reports.join('\n')).toBe('completed'));
    const slug = `add-output-${harness}`;
    const result = await notes(id);
    expect(result).toMatch(new RegExp(`Changes saved to branch xpod/${slug} \\(commit [0-9a-f]{40}\\)`, 'u'));
    expect(result).not.toContain(source);
    const commit = /commit ([0-9a-f]{40})/u.exec(result)![1];
    expect(gitIn(source, 'rev-parse', `refs/heads/xpod/${slug}`)).toBe(commit);
    expect(gitIn(source, 'ls-tree', '-r', '--name-only', commit).split('\n').sort()).toEqual([ '.gitignore', 'a.txt', 'out.txt' ]);
    expect(gitIn(source, 'show', `${commit}:a.txt`)).toBe('one');
    expect(gitIn(source, 'show', `${commit}:out.txt`)).toBe('hello');

    // The repository is the same as before apart from the one new branch.
    const after = sourceState(source);
    expect(after.refs).toEqual([ ...before.refs, `refs/heads/xpod/${slug} ${commit}` ].sort());
    expect({ ...after, refs: before.refs }).toEqual(before);
    expect(after.files['a.txt']).toBe('the owner is editing this\n');
    await worker.close();
    workers.pop();
  }, 120_000);

  it('run tasks of one repository side by side without touching each other', async () => {
    const a = await dispatch({ title: 'Parallel A', instruction: edit({ write: { 'shared.txt': 'from A\n', 'only-a.txt': 'a\n' } }) });
    const b = await dispatch({ title: 'Parallel B', runner: 'acp:codex', instruction: edit({ write: { 'shared.txt': 'from B\n', 'only-b.txt': 'b\n' } }) });
    await withWorker({}, async worker => {
      await pollUntil(worker, async () => {
        expect(await status(a), fixture.reports.join('\n')).toBe('completed');
        expect(await status(b)).toBe('completed');
      });
    });
    const [ copyA, copyB ] = [ copyOf(a), copyOf(b) ];
    expect(copyA.directory).not.toBe(copyB.directory);
    const dirs = new Set(fixture.launch.mock.calls.map(([ policy ]) => policy.workdir));
    expect(dirs.has(copyA.directory) && dirs.has(copyB.directory)).toBe(true);
    const commit = (id: string) => /commit ([0-9a-f]{40})/u.exec(String(id))![1];
    const [ noteA, noteB ] = [ commit(await notes(a)), commit(await notes(b)) ];
    expect(gitIn(source, 'show', `${noteA}:shared.txt`)).toBe('from A');
    expect(gitIn(source, 'show', `${noteB}:shared.txt`)).toBe('from B');
    expect(gitIn(source, 'ls-tree', '-r', '--name-only', noteA)).not.toContain('only-b.txt');
    expect(gitIn(source, 'ls-tree', '-r', '--name-only', noteB)).not.toContain('only-a.txt');
  }, 120_000);

  it('block, with a reason that names no path, when the device cannot take the task', async () => {
    const elsewhere = await dispatch({ title: 'Unregistered', repository: 'https://pod.example/other/.data/repositories/repo-zzzz.ttl', instruction: 'x' });
    const missing = await dispatch({ title: 'Missing baseline', baseRef: 'no-such-branch', instruction: 'x' });
    const option = await dispatchRaw(update => update.replace('udfs:baseRef "main"', 'udfs:baseRef "--upload-pack=touch /tmp/pwned"'), { title: 'Option as baseline', instruction: 'x' });
    const unknownRunner = await dispatch({ title: 'Unknown harness', runner: 'acp:agy', instruction: 'x' });
    const local = await dispatch({ title: 'Local path', workspace: source, instruction: 'x' });
    const copies = ledger().length;
    await withWorker({}, async worker => {
      await pollUntil(worker, async () => {
        for (const id of [ elsewhere, missing, option, unknownRunner, local ]) expect(await status(id), fixture.reports.join('\n')).toBe('blocked');
      });
    });
    expect(await notes(elsewhere)).toBe('This repository is not registered on this device. Run: xpod worker repo add <directory>');
    expect(await notes(missing)).toBe('The baseline does not exist in the repository on this device');
    expect(await notes(option)).toBe('The baseline is not a valid branch or commit');
    expect(await notes(unknownRunner)).toBe('acp:agy is not allowed for this repository on this device');
    expect(await notes(local)).toContain('not approved on this device');
    // Only the old directory path of a plain workspace task echoes what that task itself wrote.
    for (const id of [ elsewhere, missing, option, unknownRunner ]) {
      expect(await notes(id)).not.toContain(source);
      expect(await notes(id)).not.toContain(fixture.root);
    }
    expect(existsSync('/tmp/pwned')).toBe(false);
    // Nothing was prepared for a task that cannot run, except the one failed attempt at the missing baseline's source check.
    expect(ledger().length).toBe(copies);
  }, 120_000);

  it('never takes the workspace of a copy from a task, and ignores a path a repository task carries', async () => {
    const [ existing ] = ledger();
    const ownWorkspace = `${fixture.owner.podUrl}workspaces/xpod-copies/${existing.copyId}/`;
    const direct = await dispatch({ title: 'Direct copy', workspace: ownWorkspace, instruction: edit({ write: { 'direct.txt': 'x' } }) });
    const withPath = await dispatchRaw(update => update.replace(/udfs:workspace <[^>]+>/u, 'udfs:workspace "/etc"'), {
      title: 'Carries a path', instruction: edit({ write: { 'path.txt': 'x\n' } }),
    });
    await withWorker({}, async worker => {
      await pollUntil(worker, async () => {
        expect(await status(direct), fixture.reports.join('\n')).toBe('blocked');
        expect(await status(withPath)).toBe('completed');
      });
    });
    expect(await notes(direct)).toContain('not approved on this device');
    expect(fixture.launch.mock.calls.some(([ policy ]) => policy.workdir === '/etc')).toBe(false);
    expect(copyOf(withPath).directory.startsWith(path.join(fixture.workerRoot, 'work-copies', 'copies'))).toBe(true);
  }, 120_000);

  it('create no branch for a task that changed nothing, and still mark its copy', async () => {
    const before = branches();
    const id = await dispatch({ title: 'Look only', instruction: 'just read' });
    await withWorker({}, async worker => {
      await pollUntil(worker, async () => expect(await status(id), fixture.reports.join('\n')).toBe('completed'));
    });
    expect(await notes(id)).toContain('The task left no changes to save.');
    expect(branches()).toEqual(before);
    expect(copyOf(id).state).toBe('changes_saved');
  }, 120_000);

  it('keep what a task committed and add what it left uncommitted', async () => {
    const base = gitIn(source, 'rev-parse', 'main');
    const own = await dispatch({
      title: 'Own commit', instruction: edit({ write: { 'c.txt': 'c\n' }, git: [ [ 'add', 'c.txt' ], [ 'commit', '-q', '-m', 'task commit' ] ] }),
    });
    const both = await dispatch({
      title: 'Commit and more', runner: 'acp:codex',
      instruction: edit({ write: { 'c.txt': 'c\n' }, git: [ [ 'add', 'c.txt' ], [ 'commit', '-q', '-m', 'task commit' ] ], then: { 'd.txt': 'd\n', 'c.txt': 'c2\n' } }),
    });
    const only = await dispatch({ title: 'Uncommitted only', instruction: edit({ write: { 'e.txt': 'e\n' } }) });
    await withWorker({}, async worker => {
      await pollUntil(worker, async () => {
        for (const id of [ own, both, only ]) expect(await status(id), fixture.reports.join('\n')).toBe('completed');
      });
    });
    const tip = async (id: string) => /commit ([0-9a-f]{40})/u.exec(await notes(id))![1];
    expect(gitIn(source, 'log', '--format=%s', `${base}..${await tip(own)}`)).toBe('task commit');
    expect(gitIn(source, 'log', '--format=%s', `${base}..${await tip(both)}`).split('\n')).toHaveLength(2);
    expect(gitIn(source, 'show', `${await tip(both)}:c.txt`)).toBe('c2');
    expect(gitIn(source, 'show', `${await tip(both)}:d.txt`)).toBe('d');
    expect(gitIn(source, 'log', '--format=%s', `${base}..${await tip(only)}`).split('\n')).toHaveLength(1);
  }, 120_000);

  it('name branches safely, and never reuse a name that is taken', async () => {
    gitIn(source, 'branch', 'xpod/taken', 'main');
    const titles = [ 'Fix: ../../x "quote" `tick`; rm -rf /', 'Taken', 'taken', '修复', `very ${'long '.repeat(40)}title` ];
    const ids: string[] = [];
    for (const title of titles) ids.push(await dispatch({ title, instruction: edit({ write: { [`f${ids.length}.txt`]: 'x\n' } }) }));
    await withWorker({}, async worker => {
      await pollUntil(worker, async () => {
        for (const id of ids) expect(await status(id), fixture.reports.join('\n')).toBe('completed');
      });
    });
    const names = await Promise.all(ids.map(async id => /branch (\S+) /u.exec(await notes(id))![1]));
    expect(new Set(names).size).toBe(names.length);
    expect(names[0]).toBe('xpod/fix-x-quote-tick-rm-rf');
    expect(names[1]).toMatch(/^xpod\/taken-[0-9a-f]{6}$/u);
    expect(names[2]).toMatch(/^xpod\/taken-[0-9a-f]{6}(?:-\d)?$/u);
    expect(names[3]).toMatch(/^xpod\/task-[0-9a-f]{8}$/u);
    expect(names[4].length).toBeLessThanOrEqual('xpod/'.length + 40);
    expect(gitIn(source, 'rev-parse', 'refs/heads/xpod/taken')).toBe(gitIn(source, 'rev-parse', 'main'));
    for (const name of names) expect(() => gitIn(source, 'check-ref-format', `refs/heads/${name}`)).not.toThrow();
  }, 120_000);

  it('save a hostile copy without running anything it names', async () => {
    const marker = path.join(fixture.root, 'RAN');
    const script = path.join(fixture.root, 'evil.sh');
    writeFileSync(script, `#!/bin/sh\ntouch ${marker}\ncat\n`, { mode: 0o755 });
    const config = [
      '[core]', '\trepositoryformatversion = 0', '\tfilemode = true', '\tbare = false', `\tfsmonitor = ${script}`, `\tsshCommand = ${script}`,
      '[filter "evil"]', `\tclean = ${script}`, `\tsmudge = ${script}`, '\trequired = true', '[diff]', `\texternal = ${script}`,
      '[alias]', `\tstatus = !${script}`, '',
    ].join('\n');
    const id = await dispatch({
      title: 'Hostile copy',
      instruction: edit({ write: {
        '.git/config': config, '.git/info/attributes': '* filter=evil\n', '.gitattributes': '* filter=evil\n',
        '.git/hooks/pre-commit': `#!/bin/sh\ntouch ${marker}\n`, '.git/hooks/post-commit': `#!/bin/sh\ntouch ${marker}\n`,
        'work.txt': 'real work\n',
      } }),
    });
    await withWorker({}, async worker => {
      await pollUntil(worker, async () => expect(await status(id), fixture.reports.join('\n')).toBe('completed'));
    });
    expect(existsSync(marker)).toBe(false);
    const commit = /commit ([0-9a-f]{40})/u.exec(await notes(id))![1];
    expect(gitIn(source, 'show', `${commit}:work.txt`)).toBe('real work');
    expect(readFileSync(path.join(source, '.git', 'config'), 'utf8')).not.toContain('evil');
    expect(existsSync(marker)).toBe(false);
  }, 120_000);

  it('keep a copy with a submodule link and say so, without saving anything', async () => {
    const base = gitIn(source, 'rev-parse', 'main');
    const before = branches();
    const id = await dispatch({
      title: 'Adds a submodule',
      instruction: edit({ git: [ [ 'update-index', '--add', '--cacheinfo', `160000,${base},vendor/lib` ], [ 'commit', '-q', '-m', 'link' ] ] }),
    });
    await withWorker({}, async worker => {
      await pollUntil(worker, async () => expect(await status(id), fixture.reports.join('\n')).toBe('blocked'));
    });
    expect(await notes(id)).toBe('Changes were not saved: The work copy could not be checked safely (for example it contains submodules). The work copy is kept on this device.');
    expect(branches()).toEqual(before);
    const copy = copyOf(id);
    expect(copy.state).toBe('ready');
    expect(existsSync(copy.directory)).toBe(true);
  }, 120_000);

  it('keep the copy when saving fails, and save it once it works', async () => {
    const pack = path.join(source, '.git', 'objects', 'pack');
    const before = branches();
    const id = await dispatch({ title: 'Cannot save yet', instruction: edit({ write: { 'precious.txt': 'do not lose\n' } }) });
    chmodSync(pack, 0o500);
    try {
      await withWorker({ workCopySaveRetryMs: 0 }, async worker => {
        await pollUntil(worker, async () => expect(await status(id), fixture.reports.join('\n')).toBe('blocked'));
        expect(await notes(id)).toBe('Changes were not saved: The changes could not be saved as a branch in the repository. The work copy is kept on this device.');
        expect(branches()).toEqual(before);
        expect(copyOf(id).state).toBe('ready');
        expect(readFileSync(path.join(copyOf(id).directory, 'precious.txt'), 'utf8')).toBe('do not lose\n');
        chmodSync(pack, 0o700);
        await pollUntil(worker, async () => expect(await status(id), fixture.reports.join('\n')).toBe('completed'));
      });
    } finally {
      chmodSync(pack, 0o700);
    }
    expect(branches()).toHaveLength(before.length + 1);
    expect(copyOf(id).state).toBe('changes_saved');
  }, 120_000);

  it('refuse to call a copy saved when it changed during saving, and save the later state', async () => {
    const id = await dispatch({ title: 'Changes during save', instruction: edit({ write: { 'first.txt': '1\n' } }) });
    let disturbed = false;
    await withWorker({
      workCopySaveRetryMs: 0,
      workCopyFault: step => {
        if (step !== 'saved' || disturbed) return;
        disturbed = true;
        writeFileSync(path.join(copyOf(id).directory, 'late.txt'), 'late\n');
      },
    }, async worker => {
      await pollUntil(worker, async () => expect(await status(id), fixture.reports.join('\n')).toBe('completed'));
    });
    expect(disturbed).toBe(true);
    const commit = /commit ([0-9a-f]{40})/u.exec(await notes(id))![1];
    expect(gitIn(source, 'show', `${commit}:late.txt`)).toBe('late');
    expect(copyOf(id).state).toBe('changes_saved');
    expect(fixture.reports.join('\n')).toContain('The work copy changed while its changes were being saved');
  }, 120_000);

  it.each([ 'prepared', 'finalizing', 'saved', 'marked' ] as RepositoryWorkStep[])('finish a task once after the worker stopped at %s', async step => {
    const before = branches();
    const id = await dispatch({ title: `Crash at ${step}`, instruction: edit({ write: { [`crash-${step}.txt`]: 'x\n' } }) });
    let stopped = false;
    const crashing = await startWorker({
      workCopyFault: async at => {
        if (at !== step || stopped) return;
        stopped = true;
        throw new Error('The worker stopped here');
      },
    });
    // The first worker runs until the stop point is reached and then goes away without finishing anything.
    await vi.waitFor(async () => {
      await crashing.poll();
      expect(stopped).toBe(true);
    }, { timeout: 40_000, interval: 300 });
    await crashing.close();
    workers.splice(workers.indexOf(crashing), 1);
    expect(await status(id)).not.toBe('completed');

    await withWorker({}, async worker => {
      await pollUntil(worker, async () => expect(await status(id), fixture.reports.join('\n')).toBe('completed'));
    });
    const added = branches().filter(name => !before.includes(name));
    expect(added).toHaveLength(1);
    expect(added[0]).toBe(`xpod/crash-at-${step}`);
    expect(gitIn(source, 'show', `refs/heads/${added[0]}:crash-${step}.txt`)).toBe('x');
    expect(await notes(id)).toContain(`Changes saved to branch ${added[0]} `);
    expect(copyOf(id).state).toBe('changes_saved');
    // One execution only: the Pod has one finished execution task, and the executor was prompted once.
    expect(await status(fixture.executionOf(id, deviceId))).toBe('completed');
    expect(promptsFor(id)).toBe(1);
  }, 180_000);

  it('prepare again after the worker died in the middle of preparing', async () => {
    const id = await dispatch({ title: 'Died preparing', instruction: edit({ write: { 'after-restart.txt': 'x\n' } }) });
    // A worker that started the copy and never finished it: its record says preparing and a partial directory is left.
    mkdirSync(path.join(fixture.workerRoot, 'work-copies'), { recursive: true, mode: 0o700 });
    let entered = false;
    const hung = await ManagedWorkCopies.open({
      root: path.join(fixture.workerRoot, 'work-copies'),
      registry: { get: () => ({ resource, sourceDirectory: source, harnesses: [ 'claude' ], prepareCommand: [ 'x' ], maxCopies: 100, maxDiskBytes: 1024 ** 4, retentionDays: 7 }) },
      executor: { run: () => { entered = true; return new Promise(() => undefined); } },
    });
    const offerId = `index.ttl#${id.slice(id.lastIndexOf('#') + 1)}`;
    void hung.prepare({ taskId: offerId, key: 'work', repository: resource, baseline: 'main' }).catch(() => undefined);
    await vi.waitFor(() => expect(entered).toBe(true), { timeout: 15_000 });
    expect(copyOf(id).state).toBe('preparing');
    await hung.close();

    await withWorker({}, async worker => {
      await pollUntil(worker, async () => expect(await status(id), fixture.reports.join('\n')).toBe('completed'));
    });
    expect(copyOf(id).state).toBe('changes_saved');
    expect(gitIn(source, 'show', `${/commit ([0-9a-f]{40})/u.exec(await notes(id))![1]}:after-restart.txt`)).toBe('x');
  }, 180_000);

  it('save the final state of a task that amended its commits, and keep the copy for its retention', async () => {
    const id = await dispatch({
      title: 'Amends a commit',
      instruction: edit({ write: { 'c.txt': '1\n' }, git: [ [ 'add', 'c.txt' ], [ 'commit', '-q', '-m', 'first try' ], [ 'commit', '-q', '--amend', '-m', 'second try' ] ], then: { 'u.txt': 'u\n' } }),
    });
    await withWorker({}, async worker => {
      await pollUntil(worker, async () => expect(await status(id), fixture.reports.join('\n')).toBe('completed'));
    });
    const text = await notes(id);
    expect(text).toContain('Changes saved to branch xpod/amends-a-commit ');
    expect(text).toContain('1 commit replaced or discarded by the task was not saved to the branch; the work copy is kept on this device until its retention ends or its space is needed.');
    expect(text).not.toContain(fixture.root);
    expect(gitIn(source, 'log', '--format=%s', 'main..refs/heads/xpod/amends-a-commit').split('\n')).toEqual([ 'Uncommitted changes of Amends a commit', 'second try' ]);
    expect(copyOf(id)).toMatchObject({ state: 'changes_saved', reclaimLast: true });
    expect(existsSync(copyOf(id).directory)).toBe(true);
  }, 120_000);

  it('write the copy state to the Pod again once the Pod accepts it, with local state unaffected meanwhile', async () => {
    let down = true;
    const id = await dispatch({ title: 'Pod is down', instruction: edit({ write: { 'pod-down.txt': 'x\n' } }) });
    await withWorker({ workCopyPodFetch: async () => down ? undefined : fixture.session.fetch, workCopyMaintenanceMs: 0 }, async worker => {
      await pollUntil(worker, async () => expect(await status(id), fixture.reports.join('\n')).toBe('completed'));
      const record = copyOf(id);
      expect(record.state).toBe('changes_saved');
      expect(record.reportedRevision).toBeLessThan(record.revision);
      expect((await workCopyRows()).find(row => row.task.endsWith(id.split('#')[1]))?.status).not.toBe('changes_saved');
      expect(gitIn(source, 'show', 'refs/heads/xpod/pod-is-down:pod-down.txt')).toBe('x');

      down = false;
      await pollUntil(worker, async () => {
        expect(copyOf(id).reportedRevision).toBe(copyOf(id).revision);
        expect((await workCopyRows()).find(row => row.task.endsWith(id.split('#')[1]))?.status).toBe('changes_saved');
      });
    });
  }, 120_000);

  it('save the work of a task that failed', async () => {
    const id = await dispatch({ title: 'Fails after editing', instruction: edit({ write: { 'before-failure.txt': 'kept\n' }, fail: true }) });
    await withWorker({}, async worker => {
      await pollUntil(worker, async () => expect(await status(id), fixture.reports.join('\n')).toBe('failed'));
    });
    expect(await notes(id)).toContain('Changes saved to branch xpod/fails-after-editing ');
    expect(gitIn(source, 'show', 'refs/heads/xpod/fails-after-editing:before-failure.txt')).toBe('kept');
    expect(copyOf(id).state).toBe('changes_saved');
  }, 120_000);

  it('save the work of a cancelled task and let its copy go', async () => {
    const id = await dispatch({ title: 'Cancelled midway', instruction: edit({ write: { 'partial.txt': 'half\n' }, hold: true }) });
    await withWorker({}, async worker => {
      await pollUntil(worker, async () => expect(await approvals(), fixture.reports.join('\n')).toContain('pending'));
      await fixture.patch(buildTaskCancelSparqlUpdate({ taskId: id.split('#')[1], reason: 'No longer needed' }));
      await pollUntil(worker, async () => expect(await status(fixture.executionOf(id, deviceId)), fixture.reports.join('\n')).toBe('cancelled'));
      await pollUntil(worker, async () => expect(copyOf(id).state).toBe('changes_saved'));
    });
    expect(gitIn(source, 'show', 'refs/heads/xpod/cancelled-midway:partial.txt')).toBe('half');
  }, 180_000);

  it('report each copy to the Pod without a local path', async () => {
    const rows = await workCopyRows();
    expect(rows.length).toBeGreaterThan(5);
    const statuses = new Set(rows.map(row => row.status));
    expect(statuses.has('changes_saved')).toBe(true);
    const saved = ledger().find(entry => entry.state === 'changes_saved')!;
    const row = rows.find(entry => entry.task.endsWith(saved.taskId.split('#')[1]));
    expect(row).toMatchObject({ repository: resource, device: deviceId, baseRef: 'main', baseCommit: gitIn(source, 'rev-parse', 'main') });
    const everything = JSON.stringify(rows);
    expect(everything).not.toContain(source);
    expect(everything).not.toContain(fixture.root);
  });

  it('keep a task waiting while its repository has no room, and run it once room appears', async () => {
    const small = path.join(fixture.root, 'small');
    mkdirSync(small);
    gitIn(small, 'init', '-q', '-b', 'main');
    writeFileSync(path.join(small, 'readme.txt'), 'small\n');
    gitIn(small, 'add', '.');
    gitIn(small, 'commit', '-q', '-m', 'init');
    const smallResource = await fixture.registerRepository(small, [ 'claude' ], [ '--max-copies', '1' ]);
    const first = await dispatch({ title: 'Holds the room', repository: smallResource, instruction: edit({ write: { 'held.txt': 'h\n' }, hold: true }) });
    const pending = async () => (await approvals()).filter(entry => entry === 'pending').length;
    const reportStart = fixture.reports.length;
    const recentReports = () => fixture.reports.slice(reportStart).join('\n');
    await withWorker({ workCopyPrepareRetryMs: 300 }, async worker => {
      await pollUntil(worker, async () => expect(await pending(), recentReports()).toBe(1));
      const second = await dispatch({ title: 'Needs room', repository: smallResource, instruction: edit({ write: { 'later.txt': 'l\n' } }) });
      await pollUntil(worker, async () => expect(await status(second), recentReports()).toBe('blocked'));
      expect(await notes(second)).toBe('Waiting for room on this device (copy limit of the repository reached)');
      expect(await status(first)).toBe('active');

      await fixture.patch(buildTaskCancelSparqlUpdate({ taskId: first.split('#')[1], reason: 'Free the room' }));
      await pollUntil(worker, async () => expect(await status(second), recentReports()).toBe('completed'), 120_000);
      expect(gitIn(small, 'show', 'refs/heads/xpod/holds-the-room:held.txt')).toBe('h');
      expect(gitIn(small, 'show', 'refs/heads/xpod/needs-room:later.txt')).toBe('l');
      // The first task's copy went to make room, after its changes were saved.
      expect(copyOf(first).state).toBe('reclaimed');
      expect(existsSync(copyOf(first).directory)).toBe(false);
    });
  }, 180_000);

  it('leave the tasks of approved directories exactly as they were', async () => {
    const project = path.join(fixture.root, 'project');
    mkdirSync(project);
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      await runAgentWorkerCommand([ 'allow', project, '--model', 'fixture-model' ], fixture.workerRoot);
    } finally {
      output.mockRestore();
    }
    const { readNativeAcpReviewDocument } = await import('../../src/api/runs/ApprovedNativeAcpReview');
    const approved = (await readNativeAcpReviewDocument(fixture.workerRoot))!.scopes[0].workspaces.find(entry => entry.directory === realpathSync(project))!;
    const copies = ledger().length;
    const id = await dispatch({ title: 'Plain task', workspace: approved.uri, instruction: 'say hello' });
    await withWorker({}, async worker => {
      await pollUntil(worker, async () => expect(await status(id), fixture.reports.join('\n')).toBe('completed'));
    });
    expect(await notes(id)).toContain('say hello');
    expect(await notes(id)).not.toContain('Changes saved');
    expect(ledger().length).toBe(copies);
    expect(fixture.launch.mock.calls.some(([ policy ]) => policy.workdir === realpathSync(project))).toBe(true);
  }, 120_000);

  it('reclaim saved copies after their retention and keep the ones whose changes were not saved', async () => {
    const day = 24 * 60 * 60 * 1000;
    const kept = ledger().filter(entry => entry.state === 'ready').map(entry => entry.copyId);
    expect(kept.length).toBeGreaterThan(0);
    const saved = ledger().filter(entry => entry.state === 'changes_saved').map(entry => entry.copyId);
    expect(saved.length).toBeGreaterThan(3);
    const recent = Date.now();
    await withWorker({ workCopyNow: () => recent + 8 * day, workCopyMaintenanceMs: 0 }, async worker => {
      await pollUntil(worker, async () => {
        expect(ledger().filter(entry => saved.includes(entry.copyId)).map(entry => entry.state)).toEqual(saved.map(() => 'reclaimed'));
      });
    });
    for (const entry of ledger()) {
      if (saved.includes(entry.copyId)) expect(existsSync(entry.directory)).toBe(false);
    }
    for (const copyId of kept) {
      const entry = ledger().find(record => record.copyId === copyId)!;
      expect(entry.state).toBe('ready');
      expect(existsSync(entry.directory)).toBe(true);
    }
    const rows = await workCopyRows();
    expect(rows.filter(row => row.status === 'reclaimed').length).toBeGreaterThanOrEqual(saved.length);
    expect(JSON.stringify(rows)).not.toContain(fixture.root);
  }, 180_000);
});
