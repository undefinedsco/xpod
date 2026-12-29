import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { ReportRecordData, StoreContext } from '../../../src/api/chatkit/store';
import { currentReviewEvidence, isCurrentReview } from '../../../src/api/runs/IndependentReview';
import { applySupervisorControl, type SupervisorControlInput } from '../../../src/api/runs/SuperAgentControl';
import type { SuperAgentHostStore } from '../../../src/api/runs/SuperAgentHost';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const now = new Date('2026-12-01T00:00:00.000Z');

async function verifiedReport() {
  const context = { userId: 'example-owner' };
  const run = {
    id: 'task/target/2026/12/01/runs.ttl#run_example', task: 'index.ttl#target', status: 'completed',
    thread: 'task/target/index.ttl#thread_example', workspace: 'https://storage.example/work/',
    runner: 'pi:pi', createdAt: now.getTime() / 1000, updatedAt: now.getTime() / 1000,
  };
  const reviewerRun = 'task/verification/2026/12/01/runs.ttl#run_reviewer';
  const task = { id: run.task, metadata: { agentRole: 'worker',
    parentTaskId: 'index.ttl#parent', parentThreadId: 'task/parent/index.ttl#thread_parent' } };
  const evidence = { id: 'evidence/2026/12/01.ttl#ev_verified',
    evidenceKind: 'test', about: run.task, task: run.task, run: run.id, thread: run.thread,
    summary: 'Checks passed', createdAt: now };
  let state: string | undefined;
  const apply = ({ operation }: Pick<SupervisorControlInput, 'operation'>) => {
    const { result, next } = applySupervisorControl(state, operation, now);
    if (next) state = JSON.stringify(next);
    return result;
  };
  const store = {
    loadCommittedTask: async () => task, loadCommittedRun: async () => run,
    listEvidence: async () => [evidence], getPodBaseUrl: async () => 'https://storage.example/',
    applySuperAgentControl: async (input: SupervisorControlInput) => apply(input),
  } as unknown as SuperAgentHostStore<StoreContext>;
  const { snapshot } = await currentReviewEvidence(store, context, run.id, task.id);
  const reportId = 'reports/2026/12/01.ttl#report_test';
  const summary = 'Ready to merge';
  const findings = ['No regressions'];
  const actor = 'urn:xpod:agent:owner';
  const reviewer = 'urn:xpod:agent:verifier';
  const decisionDigest = hash(JSON.stringify([
    'review-decision-v2', task.id, run.id, reviewerRun, snapshot.digest, actor, reviewer, 'approved', summary, findings, null,
  ]));
  const scope = { target: hash(run.id), reviewer: hash(reviewerRun) };
  const from = apply({ operation: { type: 'claim', instanceId: 'primary' } }).current!;
  const binding = { from, scope, evidenceDigest: snapshot.digest };
  apply({ operation: { type: 'grant-reviewer', ...binding } });
  apply({ operation: { type: 'record-opinion', ...binding, opinion: 'approved', summary: 'Verified' } });
  const proof = apply({ operation: { type: 'commit-review', ...binding, reportId, decisionDigest } });
  expect(proof).toMatchObject({ status: 'current', review: { decisionDigest } });
  const report: ReportRecordData = {
    id: reportId, actor, reviewer, reportKind: 'review', status: 'published', outcome: 'accepted', about: task.id,
    task: task.id, run: run.id, thread: run.thread, reviewerRun, evidence: [evidence.id],
    evidenceDigest: snapshot.digest, summary, createdAt: now, publishedAt: now, updatedAt: now,
    metadata: { verdict: 'approved', findings, opinion: 'approved', opinionSummary: 'Verified', decisionDigest },
  };
  return { store, context, report, apply, from, evidence };
}

describe('validity of a persisted independent review', () => {
  it('requires current source evidence and the original storage binding after handoff', async () => {
    const { store, context, report, apply, from, evidence } = await verifiedReport();
    expect(await isCurrentReview(store, context, report)).toBe(true);
    expect(apply({ operation: { type: 'handoff', from, operationId: 'move', to: 'secondary' } }).status)
      .toEqual('handed-off');
    expect(await isCurrentReview(store, context, report)).toBe(true);
    expect(await isCurrentReview(store, { ...context,
      auth: { authorizedPodUrl: 'https://other.example/' } }, report)).toBe(false);
    evidence.summary = 'New test failure';
    expect(await isCurrentReview(store, context, report)).toBe(false);
  });

  it('rejects changes to the decision even when the original stored digest was copied', async () => {
    const { store, context, report } = await verifiedReport();
    for (const change of [
      { actor: 'urn:xpod:agent:other' }, { reviewer: 'urn:xpod:agent:other' },
      { reportKind: 'status' }, { status: 'draft' }, { outcome: 'rejected' }, { summary: 'Other words' },
      { thread: 'task/other/index.ttl#thread_example' }, { about: 'index.ttl#other' },
      { publishedAt: new Date(now.getTime() + 1_000) },
      ...[{ verdict: 'rejected' }, { opinion: 'rejected' }, { opinionSummary: 'Different' },
        { findings: ['Changed'] }, { nextAction: 'Ship' }, { decisionDigest: undefined }]
        .map(fields => ({ metadata: { ...report.metadata, ...fields } })),
    ]) expect(await isCurrentReview(store, context, { ...report, ...change }), JSON.stringify(change)).toBe(false);
  });
});
