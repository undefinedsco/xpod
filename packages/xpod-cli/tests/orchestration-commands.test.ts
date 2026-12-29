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


test('report reviewer identity remains optional for legacy callers and is serialized only in metadata when supplied', () => {
  const common = { taskId: 'task/index.ttl#task_1', verdict: 'approved', summary: 'Reviewed exact evidence' } as const;
  const legacy = buildReportSubmitSparqlUpdate(common);
  expect(legacy).not.toContain('udfs:reviewerRunId');
  const reviewed = buildReportSubmitSparqlUpdate({ ...common, reviewerRunId: 'task/reviewer/2026/12/27/runs.ttl#reviewer_1' });
  const metadataLine = reviewed.split('\n').findIndex(line => /<#report-[a-f0-9]+-meta> udfs:verdict/u.test(line));
  expect(metadataLine).toBeGreaterThan(0);
  expect(reviewed.split('\n').slice(metadataLine).join('\n'))
    .toContain('udfs:reviewerRunId "task/reviewer/2026/12/27/runs.ttl#reviewer_1"');
  for (const reviewerRunId of ['', '  ', '\n']) {
    expect(() => buildReportSubmitSparqlUpdate({ ...common, reviewerRunId })).toThrow();
  }
});

function runReviewCli(args: string[]) {
  const core = new URL('../src/core.ts', import.meta.url).pathname;
  return spawnSync('bun', ['-e', `
    import { runCli } from ${JSON.stringify(core)};
    process.env.XPOD_INVOCATION_TOKEN = 'fixture-token';
    globalThis.fetch = async (url, init) => new Response(JSON.stringify({
      wire: { url: String(url), method: init?.method, body: init?.body }
    }), { headers: { 'content-type': 'application/json' } });
    await runCli(${JSON.stringify([...args, '--url', 'https://pod.test', '--pod-url', 'https://pod.test/owner/', '--json'])});
  `], { encoding: 'utf8', timeout: 10_000 });
}

for (const [operation, extra] of [
  ['reviewer-inspect', []],
  ['reviewer-opinion', ['--evidence-digest', 'a'.repeat(64), '--verdict', 'change_requested', '--summary', 'Add missing evidence']],
] as const) {
  test(`runCli superagent ${operation} parses flags into the reviewer wire schema`, () => {
    const result = runReviewCli(['superagent', operation, '--run-id', 'task/worker/2026/12/27/runs.ttl#run_1', ...extra]);
    expect(result.status).toBe(0);
    const envelope = JSON.parse(result.stdout);
    expect(envelope.ok).toBe(true);
    expect(envelope.data.wire.method).toBe('POST');
    const body = JSON.parse(envelope.data.wire.body);
    expect(body).toEqual(operation === 'reviewer-inspect'
      ? { operation: 'inspect', runId: 'task/worker/2026/12/27/runs.ttl#run_1' }
      : { operation: 'opinion', runId: 'task/worker/2026/12/27/runs.ttl#run_1', evidenceDigest: 'a'.repeat(64),
          verdict: 'change_requested', summary: 'Add missing evidence' });
  });
}

test('runCli report submit forwards the reviewer Run in the existing metadata', () => {
  const result = runReviewCli(['report', 'submit', '--task', 'index.ttl#task_1', '--run', 'task/worker/2026/12/27/runs.ttl#run_1',
    '--reviewer-run-id', 'task/reviewer/2026/12/27/runs.ttl#reviewer_1', '--evidence', 'evidence/2026/12/27.ttl#e1',
    '--verdict', 'approved', '--summary', 'Ready']);
  expect(result.status).toBe(0);
  const envelope = JSON.parse(result.stdout);
  expect(envelope.data.wire.method).toBe('PATCH');
  expect(envelope.data.wire.body).toContain('udfs:reviewerRunId "task/reviewer/2026/12/27/runs.ttl#reviewer_1"');
  expect(envelope.data.wire.body).toContain('udfs:evidence "evidence/2026/12/27.ttl#e1"');
});


for (const [args, code] of [
  [['superagent', 'reviewer-inspect'], 'missing_option'],
  [['superagent', 'reviewer-opinion', '--run-id', 'run_target'], 'missing_option'],
  [['superagent', 'reviewer-opinion', '--run-id', 'run_target', '--evidence-digest', 'A'.repeat(64),
    '--verdict', 'approved', '--summary', 'Ready'], 'invalid_reviewer_opinion'],
  [['report', 'submit', '--task', 'task_1', '--verdict', 'approved', '--summary', 'Ready', '--reviewer-run-id', ' '], 'invalid_reviewer_run'],
] as const) {
  test(`runCli rejects incomplete or invalid reviewer arguments (${args[0]} ${args[1]}, ${code}, ${args.length})`, () => {
    const result = runReviewCli([...args]);
    expect(result.status).toBe(2);
    const envelope = JSON.parse(result.stdout);
    expect(envelope.ok).toBe(false);
    expect(envelope.code).toBe(code);
    expect(envelope.data?.wire).toBeUndefined();
  });
}
