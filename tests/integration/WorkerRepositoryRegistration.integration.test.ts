import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { buildTaskDispatchSparqlUpdate } from '../../packages/xpod-cli/src/commands/task';
import { runAgentWorkerCommand } from '../../src/api/runs/AgentWorkerCommand';
import { readNativeAcpReviewDocument } from '../../src/api/runs/ApprovedNativeAcpReview';
import { WorkCopyRepositoryRegistry } from '../../src/api/runs/WorkCopyRepositoryRegistry';
import { gitIn, startWorkerFixture, type WorkerFixture } from './helpers/workerFixture';

let fixture: WorkerFixture | undefined;

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await fixture?.stop();
  fixture = undefined;
});

function makeRepository(parent: string, name: string): string {
  const repo = path.join(parent, name);
  mkdirSync(repo, { recursive: true });
  gitIn(repo, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  gitIn(repo, 'add', 'a.txt');
  gitIn(repo, 'commit', '-q', '-m', 'one');
  return realpathSync(repo);
}

it.skipIf(process.platform === 'win32')('registers a repository in the Pod and on this device, and keeps `worker allow` as it was', async () => {
  fixture = await startWorkerFixture('repo-add');
  const { workerRoot, session, owner } = fixture;
  const source = makeRepository(fixture.root, 'demo');
  const output: string[] = [];
  const run = async (...args: string[]) => {
    output.length = 0;
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { output.push(String(chunk)); return true; });
    try { await runAgentWorkerCommand(args, workerRoot); } finally { spy.mockRestore(); }
    return output.join('');
  };
  const rows = async (): Promise<string[]> => {
    const response = await session.fetch(new URL('.data/repositories/-/sparql', owner.podUrl), {
      method: 'POST', headers: { 'Content-Type': 'application/sparql-query', Accept: 'application/sparql-results+json' },
      body: 'PREFIX dcterms: <http://purl.org/dc/terms/> SELECT ?title WHERE { ?r a <https://undefineds.co/ns#Repository> ; dcterms:title ?title . }',
    });
    expect(response.ok).toBe(true);
    const { results } = await response.json() as { results: { bindings: Record<string, { value: string }>[] } };
    return results.bindings.map(row => row.title.value);
  };

  const resource = await fixture.registerRepository(source, [ 'claude' ]);
  expect(resource).toMatch(new RegExp(`^${owner.podUrl}\\.data/repositories/repo-[0-9a-f]{16}\\.ttl$`));
  expect(await rows()).toEqual([ 'demo' ]);
  const review = (await readNativeAcpReviewDocument(workerRoot))!;
  expect(review.executors.map(({ id }) => id)).toEqual([ 'claude' ]);
  expect(review.scopes[0].workspaces).toEqual([]);

  // Registering again reuses the Pod resource and keeps what was not changed.
  const again = await run('repo', 'add', source, '--routine', 'work', '--max-copies', '2', '--max-disk', '5');
  expect(again).toContain(resource);
  expect(await rows()).toEqual([ 'demo' ]);
  let registry = await WorkCopyRepositoryRegistry.load(workerRoot, review.deviceId);
  expect(registry.get(resource)).toMatchObject({
    sourceDirectory: source, harnesses: [ 'claude' ], maxCopies: 2, maxDiskBytes: 5 * 1024 ** 3, retentionDays: 7,
    routine: { workspaceRead: true, workspaceWrite: true },
  });
  expect(again).toContain('A device limit alone never skips a question');

  // A second harness is added to the first; a prepare command is pinned and never run through a shell.
  await fixture.registerRepository(source, [ 'codex' ], [ '--prepare', '--', process.execPath, '-e', 'process.exit(0)' ]);
  registry = await WorkCopyRepositoryRegistry.load(workerRoot, review.deviceId);
  const entry = registry.get(resource)!;
  expect(entry.harnesses).toEqual([ 'claude', 'codex' ]);
  expect(entry.prepareCommand).toEqual([ realpathSync(process.execPath), '-e', 'process.exit(0)' ]);
  expect(entry.prepareExecutable).toMatchObject({ versionArgs: [ '--version' ], version: process.version });
  expect(entry.routine).toMatchObject({ workspaceWrite: true });
  expect(JSON.stringify(entry)).not.toContain(owner.clientSecret);
  await run('repo', 'add', source, '--revoke-harness', 'codex', '--no-prepare');
  expect((await WorkCopyRepositoryRegistry.load(workerRoot, review.deviceId)).get(resource)).toMatchObject({ harnesses: [ 'claude' ] });
  expect((await WorkCopyRepositoryRegistry.load(workerRoot, review.deviceId)).get(resource)?.prepareCommand).toBeUndefined();

  const listing = await run('repo', 'list');
  expect(listing).toContain(source);
  expect(listing).toContain(resource);
  expect(listing).toContain('acp:claude');
  expect(await run('status')).toContain(resource);

  await expect(run('repo', 'add', path.join(fixture.root, 'missing'))).rejects.toThrow();
  mkdirSync(path.join(fixture.root, 'plain'));
  await expect(run('repo', 'add', path.join(fixture.root, 'plain'))).rejects.toThrow('not the top directory of a git repository');
  await expect(run('repo', 'add', source, '--routine', 'everything')).rejects.toThrow('Choose one of these routines');
  await expect(run('repo', 'add', source, '--harness', 'agy')).rejects.toThrow('Choose one of these harnesses');
  await expect(run('repo', 'add', source, '--prepare')).rejects.toThrow('--prepare needs a program');
  await expect(run('repo', 'add', source, '--max-copies', '0')).rejects.toThrow('copies');
  await expect(run('repo', 'add', source, '--prepare', '--', '/nonexistent/tool')).rejects.toThrow();
  await expect(run('repo', 'frobnicate', source)).rejects.toThrow('Unknown command');
  // Nothing of a refused request was kept.
  expect((await WorkCopyRepositoryRegistry.load(workerRoot, review.deviceId)).get(resource)).toMatchObject({ maxCopies: 2 });

  // A repository task reads back from the Pod with the shared fields and no local path.
  const update = buildTaskDispatchSparqlUpdate({ instruction: 'say hello', repository: resource, baseRef: 'main', runner: 'acp:claude' });
  await fixture.patch(update);
  const dispatched = await fixture.load(`index.ttl#${/<#(task-[0-9a-f]{12})>/u.exec(update)![1]}`);
  expect(dispatched).toMatchObject({ repository: resource, baseRef: 'main', workspace: resource, prompt: 'say hello' });
  expect(JSON.stringify(dispatched)).not.toContain(source);

  // `worker allow` still approves a directory exactly as before, next to the repository.
  const project = path.join(fixture.root, 'project');
  mkdirSync(project);
  expect(await run('allow', project, '--model', 'fixture-model')).toContain(`Approved ${realpathSync(project)}`);
  const after = (await readNativeAcpReviewDocument(workerRoot))!;
  expect(after.scopes[0].workspaces.map(({ directory, executor }) => [ directory, executor ])).toEqual([ [ realpathSync(project), 'claude' ] ]);

  await run('repo', 'remove', source);
  expect((await WorkCopyRepositoryRegistry.load(workerRoot, review.deviceId)).get(resource)).toBeUndefined();
  expect(await rows()).toEqual([ 'demo' ]);
  await expect(run('repo', 'remove', source)).rejects.toThrow('is not registered');
  expect(execFileSync('git', [ 'status', '--porcelain' ], { cwd: source, encoding: 'utf8' })).toBe('');
  expect(readFileSync(path.join(source, 'a.txt'), 'utf8')).toBe('one\n');
}, 180_000);
