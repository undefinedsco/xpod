import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { buildTaskCancelSparqlUpdate, buildTaskDispatchSparqlUpdate } from '../src/commands/task';
import { buildReportSubmitSparqlUpdate, resolveDailyReportsRelativePath } from '../src/commands/report';
import { runCli } from '../src/core';
import type { ModuleStore } from '../src/module-store';
import {
  compactPodSparqlUri,
  CORE_POD_SPARQL_RESOURCES,
  normalizePodSparqlScope,
} from '../src/commands/rdf';

test('task dispatch SPARQL update carries swarm role and model tier only when provided', () => {
  const withSwarm = buildTaskDispatchSparqlUpdate({
    instruction: 'Audit the storage adapter',
    targetAgentId: 'worker',
    title: 'Storage audit',
    ownedPaths: ['src/storage'],
    swarmRole: 'verifier',
    modelTier: 'strong',
    notifyOnFinish: false,
  });
  expect(withSwarm).toContain('a udfs:Task');
  expect(withSwarm).toContain('udfs:instruction "Audit the storage adapter"');
  expect(withSwarm).toContain('udfs:agentId "worker"');
  expect(withSwarm).toContain('udfs:ownedPaths "src/storage"');
  expect(withSwarm).toContain('udfs:swarmRole "verifier"');
  expect(withSwarm).toContain('udfs:modelTier "strong"');
  expect(withSwarm).toContain('udfs:notifyOnFinish false');

  const withoutSwarm = buildTaskDispatchSparqlUpdate({ instruction: 'Plain task' });
  expect(withoutSwarm).toContain('a udfs:Task');
  expect(withoutSwarm).not.toContain('udfs:swarmRole');
  expect(withoutSwarm).not.toContain('udfs:modelTier');
  // A Task without these dates is skipped by every reader of the shared model.
  expect(/dcterms:created "[^"]+Z"\^\^xsd:dateTime/u.test(withoutSwarm)).toBe(true);
  expect(/dcterms:modified "[^"]+Z"\^\^xsd:dateTime/u.test(withoutSwarm)).toBe(true);
  expect(withoutSwarm).toContain('PREFIX xsd:');
});

test('task dispatch with a repository names it as the workspace and carries the baseline, never a path', () => {
  const repository = 'https://pod.example/alice/.data/repositories/repo-1.ttl';
  const update = buildTaskDispatchSparqlUpdate({ instruction: 'Fix it', repository, baseRef: 'release/1.2' });
  expect(update).toContain(`udfs:workspace <${repository}>`);
  expect(update).toContain(`udfs:repository <${repository}>`);
  expect(update).toContain('udfs:baseRef "release/1.2"');
  const bare = buildTaskDispatchSparqlUpdate({ instruction: 'Fix it', repository });
  expect(bare).not.toContain('udfs:baseRef');
  const plain = buildTaskDispatchSparqlUpdate({ instruction: 'Fix it', workspace: 'https://pod.example/alice/workspaces/app/' });
  expect(plain).not.toContain('udfs:repository');
  expect(() => buildTaskDispatchSparqlUpdate({ instruction: 'x', repository, workspace: 'https://pod.example/w/' })).toThrow('not both');
  expect(() => buildTaskDispatchSparqlUpdate({ instruction: 'x', baseRef: 'main' })).toThrow('--base needs --repository');
  for (const bad of [ '/work/app', 'file:///work/app', 'https://user:pw@pod.example/r', 'https://pod.example/r#frag', 'not a url' ]) {
    expect(() => buildTaskDispatchSparqlUpdate({ instruction: 'x', repository: bad })).toThrow('Invalid repository IRI');
  }
  for (const bad of [ '../x', 'a..b', '-rf', 'main@{1}', 'a b', '--upload-pack=x', 'x.lock' ]) {
    expect(() => buildTaskDispatchSparqlUpdate({ instruction: 'x', repository, baseRef: bad })).toThrow('Invalid base');
  }
});

test('task cancel SPARQL update only matches an existing Task', () => {
  const update = buildTaskCancelSparqlUpdate({ taskId: 'https://pod.example/data/task/index.ttl#task-1', reason: 'No longer needed' });
  const where = update.slice(update.indexOf('WHERE {'));
  expect(where.split('\n')[1].trim()).toBe('<#task-1> a udfs:Task .');
  expect(update).toContain('udfs:status "cancelled"');
});

test('worker forwards to the on-demand api module', async () => {
  const calls: unknown[] = [];
  const store = { run: async (...call: unknown[]) => { calls.push(call); return 7; } } as unknown as ModuleStore;
  expect(await runCli(['worker', 'allow', '/work/app', '--model', 'm'], store)).toBe(7);
  expect(calls).toEqual([['api', ['agent-worker', 'allow', '/work/app', '--model', 'm']]]);
});

test('report submit SPARQL update emits review triples and maps approved to accepted', () => {
  const approved = buildReportSubmitSparqlUpdate({
    taskId: 'https://pod.example/data/task/index.ttl#task-1',
    verdict: 'approved',
    summary: 'All checks passed',
    runId: 'https://pod.example/data/runs/index.ttl#run-1',
    evidenceIds: ['https://pod.example/data/task/index.ttl#ev-1'],
    findings: ['tests pass'],
    nextAction: 'merge',
  });
  expect(approved).toContain('a udfs:Report');
  expect(approved).toContain('udfs:outcome "accepted"');
  expect(approved).not.toContain('udfs:outcome "approved"');
  expect(approved).toContain('udfs:verdict "approved"');
  expect(approved).toContain('udfs:task <https://pod.example/data/task/index.ttl#task-1>');
  expect(approved).toContain('dcterms:abstract "All checks passed"');
  expect(approved).toContain('udfs:run <https://pod.example/data/runs/index.ttl#run-1>');
  expect(approved).toContain('udfs:evidence <https://pod.example/data/task/index.ttl#ev-1>');
  expect(approved).toContain('udfs:findings "tests pass"');
  expect(approved).toContain('udfs:nextAction "merge"');

  const rejected = buildReportSubmitSparqlUpdate({
    taskId: 'https://pod.example/data/task/index.ttl#task-2',
    verdict: 'rejected',
    summary: 'Needs work',
  });
  expect(rejected).toContain('udfs:outcome "rejected"');
  expect(rejected).toContain('udfs:verdict "rejected"');
  expect(resolveDailyReportsRelativePath(new Date('2026-03-05T12:00:00Z')))
    .toBe('.data/reports/2026/03/05/reports.ttl');
});

test('normalizePodSparqlScope accepts safe relative containers and rejects sensitive or traversal scopes', () => {
  expect(normalizePodSparqlScope()).toBe('.data/');
  expect(normalizePodSparqlScope('.data')).toBe('.data/');
  expect(normalizePodSparqlScope('.data/')).toBe('.data/');
  expect(normalizePodSparqlScope(' notes/projects/ ')).toBe('notes/projects/');
  expect(normalizePodSparqlScope('custom-crm/')).toBe('custom-crm/');

  for (const forbidden of [
    'settings/',
    '.internal/',
    '.well-known/',
    'profile/',
    'Settings/private/',
    '..',
    '.data/../settings/',
    '.data/./tasks/',
    '.data//tasks/',
    'https://pod.example/data/',
    '//pod.example/data/',
    '/',
    '.data/credentials/',
    '.data/.acl',
    '.data/.acp',
    '.data/.meta',
    '.data%2e%2e/settings/',
    '.data/tasks/?x=1',
  ]) {
    expect(() => normalizePodSparqlScope(forbidden)).toThrow();
  }
});

test('rdf schema client resources cover core Pod models and CURIE compaction', () => {
  const names = CORE_POD_SPARQL_RESOURCES.map((resource) => resource.name);
  expect(names).toEqual([
    'task', 'run', 'evidence', 'report', 'approval',
    'agentConfig', 'credential', 'aiProvider', 'aiModel',
  ]);
  const prefixes = new Map<string, string>();
  expect(compactPodSparqlUri('https://undefineds.co/ns#Task', prefixes)).toBe('udfs:Task');
  expect(prefixes.get('udfs')).toBe('https://undefineds.co/ns#');
  expect(compactPodSparqlUri('http://schema.org/about')).toBe('schema:about');
  expect(compactPodSparqlUri('https://example.invalid/unknown')).toBeUndefined();
});

for (const args of [
  ['task', 'dispatch', '--help'],
  ['rdf', 'sparql', '--help'],
  ['report', 'submit', '--help'],
]) {
  test(`runCli ${args.join(' ')} exits cleanly with help output`, () => {
    const core = new URL('../src/core.ts', import.meta.url).pathname;
    const result = spawnSync('bun', ['-e', `
      import { runCli } from ${JSON.stringify(core)};
      await runCli(${JSON.stringify(args)});
    `], { encoding: 'utf8', timeout: 10_000 });
    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain('Error:');
    expect(result.stdout).toContain(args[0]);
    for (const flag of args.slice(1).filter((value) => value.startsWith('--'))) {
      expect(result.stdout).toContain(flag.replace(/^--/u, ''));
    }
  });
}
