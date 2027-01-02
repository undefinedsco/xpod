import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { drizzle } from '@undefineds.co/drizzle-solid';
import { approvalResource, auditResource, evidenceResource, grantResource, runResource, taskResource, type ApprovalRow, type EvidenceRow, type RunRow, type TaskRow } from '@undefineds.co/models';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { buildTaskDispatchSparqlUpdate } from '../../packages/xpod-cli/src/commands/task';
import type { AgentWorker } from '../../src/api/runs/AgentWorker';
import { decisionKindIri, type ApprovalJudge, type JudgeOpinion } from '../../src/api/runs/ApprovalJudge';
import { gitIn, startWorkerFixture, type WorkerFixture } from './helpers/workerFixture';

let fixture: WorkerFixture;
let worker: AgentWorker;
let source: string;
let resource: string;
let opinion: Partial<JudgeOpinion> = {};
const judge = vi.fn<Parameters<ApprovalJudge['judge']>, ReturnType<ApprovalJudge['judge']>>(async () => ({ model: 'own', switched: false, opinion: {
  question: '要装 jsdom 吗？', why: '测试缺它', action: '只装在副本里', kind: 'install', lean: 'approved', confidence: 'high', reason: '测试需要它', ...opinion,
} }));
/** A command that reaches past the copy, so the worker has to ask. */
const ASKS = 'fixture-request-command:npm install jsdom';

const pod = () => drizzle({ info: { webId: fixture.owner.webId, isLoggedIn: true }, fetch: fixture.session.fetch },
  { podUrl: fixture.owner.podUrl, schema: { approvalResource, auditResource, evidenceResource, grantResource, runResource, taskResource } });
const assistant = () => new URL('agents/__secretary__/', fixture.owner.podUrl).href;
const approvals = async () => (await pod().select().from(approvalResource) as ApprovalRow[])
  .map(row => ({ ...row, state: JSON.parse(row.context ?? '{}').assistantDecision as Record<string, unknown> | undefined }));

async function dispatch(title: string, instruction: string): Promise<string> {
  const update = buildTaskDispatchSparqlUpdate({
    title, targetAgentId: 'worker', runner: 'acp:claude', executionDeviceId: await fixture.deviceId(), instruction, repository: resource, baseRef: 'main',
  });
  await fixture.patch(update);
  return `index.ttl#${/<#(task-[0-9a-f]{12})>/u.exec(update)![1]}`;
}

async function pollUntil<T>(check: () => Promise<T | undefined | false>, timeout = 40_000): Promise<T> {
  let found: T | undefined | false;
  await vi.waitFor(async () => {
    await worker.poll();
    found = await check();
    if (!found) throw new Error('not yet');
  }, { timeout, interval: 300 });
  return found as T;
}

/** What the request was decided on, read back the way any client of the owner would. */
async function materialOf(approvalId: string): Promise<{ run: string; material: Record<string, unknown> }> {
  const about = pod().resolveRowIri(approvalResource, { id: approvalId });
  const rows = (await pod().select().from(evidenceResource) as EvidenceRow[]).filter(row => row.about === about);
  expect(rows).toHaveLength(1);
  expect(rows[0].evidenceKind).toBe('decision_material');
  const response = await fixture.session.fetch(rows[0].source!);
  expect(response.status).toBe(200);
  return { run: rows[0].run!, material: await response.json() as Record<string, unknown> };
}

/** The request this task published, once it reached the given phase. */
const inPhase = (known: Set<string>, phase: string) => pollUntil(async () =>
  (await approvals()).find(row => !known.has(row.id) && row.state?.phase === phase));
const finished = (id: string) => pollUntil(async () => (await fixture.load(id)).status === 'completed');
const effectOf = (branch: string) => gitIn(source, 'ls-tree', '--name-only', `refs/heads/xpod/${branch}`).split('\n').includes('fixture-approval-effect');
const known = async () => new Set((await approvals()).map(row => row.id));

beforeAll(async () => {
  fixture = await startWorkerFixture('decision');
  source = path.join(fixture.root, 'source');
  mkdirSync(source);
  gitIn(source, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(source, 'readme.md'), 'hello\n');
  gitIn(source, 'add', '.');
  gitIn(source, 'commit', '-qm', 'first');
  resource = await fixture.registerRepository(source, [ 'claude' ]);
  worker = await fixture.openWorker({ approvalJudge: { judge } });
}, 180_000);

afterAll(async () => {
  await worker?.close();
  await fixture?.stop();
}, 60_000);

it('runs a command inside the copy without asking anybody', async () => {
  const before = await known();
  const id = await dispatch('Builds inside', 'fixture-request-command:bun run build');
  await finished(id);
  expect(effectOf('builds-inside')).toBe(true);
  expect(await known()).toEqual(before);
  expect(judge).not.toHaveBeenCalled();
}, 90_000);

it('decides in the assistant\'s name after the countdown, and leaves a record of it', async () => {
  opinion = {};
  const before = await known();
  const id = await dispatch('Decides alone', ASKS);
  const counting = await inPhase(before, 'counting');
  expect(counting).toMatchObject({ status: 'pending', assignedTo: fixture.owner.webId, leaseOwner: 'linx:auto-judge' });
  expect(counting.state).toMatchObject({ question: '要装 jsdom 吗？', lean: 'approved', confidence: 'high', kindLabel: '装依赖' });
  await finished(id);
  expect(effectOf('decides-alone')).toBe(true);
  const decided = (await approvals()).find(row => row.id === counting.id)!;
  expect(decided).toMatchObject({
    status: 'approved', decisionBy: assistant(), decisionRole: 'secretary', onBehalfOf: fixture.owner.webId, reason: '测试需要它',
  });
  expect(decided.state).toMatchObject({ phase: 'decided', how: 'waited' });
  const audits = await pod().select().from(auditResource);
  expect(audits).toContainEqual(expect.objectContaining({ action: 'inbox.approval.auto_approved', actor: assistant(), onBehalfOf: fixture.owner.webId }));
}, 90_000);

it('takes the owner\'s own answer during the countdown', async () => {
  opinion = {};
  const before = await known();
  const id = await dispatch('Owner says no', `${ASKS} --token hunter2hunter2`);
  const counting = await inPhase(before, 'counting');
  await pod().updateById(approvalResource, counting.id, {
    status: 'rejected', decisionBy: fixture.owner.webId, decisionRole: 'human', resolvedAt: new Date(),
  });
  await finished(id);
  const decided = (await approvals()).find(row => row.id === counting.id)!;
  expect(decided).toMatchObject({ status: 'rejected', decisionBy: fixture.owner.webId });
  const { run, material } = await materialOf(counting.id);
  expect(material).toMatchObject({
    v: 1, request: { command: { line: expect.stringContaining('npm install jsdom') } }, redacted: true,
  });
  expect(JSON.stringify(material)).not.toContain('hunter2');
  expect(judge.mock.calls.at(-1)![0].material).toEqual(material);
  // The owner's wording and the offered task are reached through the Run, not copied.
  const [ { task } ] = (await pod().select().from(runResource) as RunRow[]).filter(row => run.endsWith(row.id));
  const [ worked ] = (await pod().select().from(taskResource) as TaskRow[]).filter(row => task?.endsWith(row.id));
  expect(worked.instruction).toContain('npm install jsdom');
  expect((worked.metadata as Record<string, unknown>).parentTaskId).toBe(id);
  expect(gitIn(source, 'for-each-ref', '--format=%(refname)', 'refs/heads/xpod/owner-says-no')).toBe('');
}, 90_000);

it('waits when unsure, and decides once the owner hands it over', async () => {
  opinion = { confidence: 'low' };
  const before = await known();
  const id = await dispatch('Handed over', ASKS);
  const asking = await inPhase(before, 'asking');
  expect(asking.leaseExpiresAt).toBeFalsy();
  await pod().updateById(approvalResource, asking.id, { assignedTo: assistant() });
  await finished(id);
  expect((await approvals()).find(row => row.id === asking.id)?.state).toMatchObject({ phase: 'decided', how: 'handed-over' });
  expect(effectOf('handed-over')).toBe(true);
}, 90_000);

it('asks again about a kind the owner took back', async () => {
  opinion = {};
  await pod().insert(grantResource).values({
    id: 'taken-back-install', target: assistant(), action: decisionKindIri('install'), effect: 'deny',
    decisionBy: fixture.owner.webId, decisionRole: 'human',
  });
  const before = await known();
  const id = await dispatch('Taken back', ASKS);
  const asking = await inPhase(before, 'asking');
  expect(asking.state).toMatchObject({ takenBack: true });
  await pod().updateById(approvalResource, asking.id, {
    status: 'approved', decisionBy: fixture.owner.webId, decisionRole: 'human', resolvedAt: new Date(),
  });
  await finished(id);
  expect(effectOf('taken-back')).toBe(true);
}, 90_000);
