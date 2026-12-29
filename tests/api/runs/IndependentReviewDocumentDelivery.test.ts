import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  acknowledgeSpecification, isSpecificationAcknowledged, observeSpecification, readRunSpecification,
} from '@undefineds.co/models';
import type { CreateReviewReportInput, ReportRecordData, StoreContext } from '../../../src/api/chatkit/store';
import { createRootCausalChain } from '../../../src/api/runs/CausalChain';
import {
  commitIndependentReview, currentReviewEvidence, isCurrentReview,
} from '../../../src/api/runs/IndependentReview';
import {
  applySupervisorControl, supervisorInstance, type SupervisorControlInput,
} from '../../../src/api/runs/SuperAgentControl';
import type { SuperAgentHostStore } from '../../../src/api/runs/SuperAgentHost';
import type { SubmitReviewReportHostInput } from '../../../src/api/runs/SuperAgentTools';
import type { WorkerSpecificationInput } from '../../../src/api/runs/WorkerSpecification';
import { TASK_EXECUTION_DEVICE_METADATA } from '../../../src/api/tasks/store';

const now = new Date('2026-12-01T00:00:00.000Z');
const workspace = 'https://storage.example/work/';
const document = { specification: workspace + 'brief.md', specEtag: '"v1"' };
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const actorUri = (agent: string) => `urn:xpod:agent:${agent}`;

function fixture(confirmed = true) {
  const context = { userId: 'fixture-owner' };
  const observed = observeSpecification(undefined, document);
  const initial = confirmed ? acknowledgeSpecification(observed, observed) : observed;
  const parent = { id: 'index.ttl#parent', thread: 'task/parent/index.ttl#thread_parent',
    metadata: { agentRole: 'superagent', agentId: 'controller' } };
  const childMetadata = { agentRole: 'worker', parentTaskId: parent.id, parentThreadId: parent.thread };
  const task = { id: 'index.ttl#worker', specification: document.specification, workspace,
    metadata: { ...childMetadata, agentId: 'worker', [TASK_EXECUTION_DEVICE_METADATA]: 'device-a' } };
  const reviewerTask = { id: 'index.ttl#reviewer', metadata: { ...childMetadata, agentId: 'reviewer' } };
  const baseRun = { workspace, runner: 'pi:pi', createdAt: now.getTime() / 1000, updatedAt: now.getTime() / 1000 };
  let run = { ...baseRun, id: 'task/worker/2026/12/01/runs.ttl#run_worker', task: task.id,
    thread: 'task/worker/index.ttl#thread_worker', status: 'completed', deliveryState: 'accepted',
    executionDeviceId: 'device-a', executionAttemptId: 'attempt-a', ...initial };
  const controller = { ...baseRun, id: 'task/parent/2026/12/01/runs.ttl#run_controller', task: parent.id,
    thread: parent.thread, status: 'running', metadata: parent.metadata };
  const reviewer = { ...baseRun, id: 'task/reviewer/2026/12/01/runs.ttl#run_reviewer', task: reviewerTask.id,
    thread: 'task/reviewer/index.ttl#thread_reviewer', status: 'completed', metadata: reviewerTask.metadata };
  let evidence = { id: 'evidence/2026/12/01.ttl#ev_verified', evidenceKind: 'test', about: task.id,
    task: task.id, run: run.id, thread: run.thread, summary: 'Delivery checks passed', createdAt: now, ...observed };
  const runs = [run];
  const evidences = [evidence];
  // Separate executions already active at A can observe A/B/A while the
  // completed delivery remains historical. Never reopen a terminal Run.
  const pending = [2, 3].map(index => ({
    ...structuredClone(run), id: `task/worker/2026/12/01/runs.ttl#run_worker_${index}`,
    status: 'running', executionAttemptId: `attempt-${index}`,
  }));
  runs.push(...pending);
  const receipts = new Map(runs.map(row => [row.id, {
    deviceId: row.executionDeviceId, attemptId: row.executionAttemptId,
  }]));
  let clock = new Date(now);
  const tick = () => { clock = new Date(clock.getTime() + 1000); return clock.getTime() / 1000; };
  const reports = new Map<string, ReportRecordData>();
  let controlState: string | undefined;
  let currentDocument = { ...document };
  const apply = (input: SupervisorControlInput) => {
    expect({ taskId: input.taskId, threadId: input.threadId }).toEqual({ taskId: parent.id, threadId: parent.thread });
    const { result, next } = applySupervisorControl(controlState, input.operation, clock);
    if (next) controlState = JSON.stringify(next);
    return result;
  };
  const sync = vi.fn(async (_context: StoreContext, input: WorkerSpecificationInput) => {
    const target = runs.find(row => row.id === input.runId);
    const receipt = receipts.get(input.runId);
    if (!target || input.taskId !== task.id || input.deviceId !== receipt?.deviceId
      || input.attemptId !== receipt?.attemptId) throw new Error('Wrong accepted execution receipt');
    if (input.expected && (input.purpose === 'review' || target.status !== 'running')) {
      throw new Error('Only the active original execution can acknowledge');
    }
    const previous = readRunSpecification(target);
    const observed = observeSpecification(previous, currentDocument);
    Object.assign(target, observed);
    if (input.expected) {
      if (input.expected.specEtag !== observed.specEtag || input.expected.specRevision !== observed.specRevision) {
        throw new Error('Read the current revision before acknowledging');
      }
      Object.assign(target, acknowledgeSpecification(observed, input.expected));
    }
    const version = readRunSpecification(target)!;
    return { version, acknowledged: isSpecificationAcknowledged(version), content: 'Authoritative document' };
  });
  const createReport = vi.fn(async (_context: StoreContext, input: CreateReviewReportInput) => {
    const existing = reports.get(input.id);
    if (existing) return structuredClone(existing);
    const record = { ...input, createdAt: new Date(input.createdAt!), updatedAt: new Date(input.updatedAt!),
      publishedAt: new Date(input.publishedAt!) } as ReportRecordData;
    reports.set(record.id, structuredClone(record));
    return structuredClone(record);
  });
  const store = {
    getPodBaseUrl: async () => 'https://storage.example/',
    loadCommittedTask: async (id: string) => structuredClone([parent, task, reviewerTask].find(row => row.id === id)),
    loadCommittedRun: async (id: string) => structuredClone([controller, ...runs, reviewer].find(row => row.id === id)),
    listEvidence: async (_context: StoreContext, filter: { runId: string }) =>
      evidences.filter(row => row.run === filter.runId).map(row => structuredClone(row)),
    syncWorkerSpecification: sync,
    applySuperAgentControl: async (input: SupervisorControlInput) => apply(input),
    createReviewReportIfAbsent: createReport,
  } as unknown as SuperAgentHostStore<StoreContext>;
  const scope = { taskId: parent.id, threadId: parent.thread };
  const from = apply({ ...scope, operation: { type: 'claim', instanceId: supervisorInstance(controller.id) } }).current!;
  const decision: SubmitReviewReportHostInput = {
    taskId: task.id, runId: run.id, reviewerRunId: reviewer.id, callerRunId: controller.id,
    reviewerAgentId: 'controller', verdict: 'approved', reportOutcome: 'accepted',
    summary: 'Delivery matches the acknowledged document', evidenceIds: [evidence.id], findings: ['Checks passed'],
    causalChain: createRootCausalChain({ rootTriggerId: 'document-delivery', agentId: 'controller' }),
  };
  const prepareOpinion = async () => {
    const { snapshot } = await currentReviewEvidence(store, context, run.id, task.id);
    const binding = { from, scope: { target: hash(run.id), reviewer: hash(reviewer.id) }, evidenceDigest: snapshot.digest };
    expect(apply({ ...scope, operation: { type: 'grant-reviewer', ...binding } }).status).toBe('current');
    expect(apply({ ...scope, operation: { type: 'record-opinion', ...binding,
      opinion: 'approved', summary: 'Independently checked against the confirmed revision' } }).status).toBe('current');
  };
  const assertObserverOnly = () => {
    expect(sync.mock.calls.length).toBeGreaterThan(0);
    for (const [, input] of sync.mock.calls) {
      if (input.purpose !== 'review') continue;
      const target = runs.find(row => row.id === input.runId)!;
      expect(input).toMatchObject({ purpose: 'review', taskId: task.id,
        deviceId: target.executionDeviceId, attemptId: target.executionAttemptId, specification: document.specification });
      expect(Object.hasOwn(input, 'expected')).toBe(false);
    }
  };
  return { store, context, get run() { return run; }, task, get evidence() { return evidence; }, reports, createReport, sync, prepareOpinion, assertObserverOnly,
    commit: () => commitIndependentReview(store, context, decision, actorUri),
    current: (report: ReportRecordData) => isCurrentReview(store, context, report),
    revise: (specEtag: string) => {
      tick();
      currentDocument = { ...document, specEtag };
      for (const active of pending.filter(row => row.status === 'running')) {
        Object.assign(active, observeSpecification(readRunSpecification(active), currentDocument));
      }
    },
    acknowledgeDelivery: async () => {
      const active = pending.find(row => row.status === 'running');
      if (!active) throw new Error('No active execution remains');
      const input = { taskId: task.id, runId: active.id, deviceId: active.executionDeviceId,
        attemptId: active.executionAttemptId, specification: document.specification,
        expected: readRunSpecification(active)! };
      await expect(sync(context, { ...input, attemptId: 'foreign-attempt' })).rejects.toThrow('Wrong accepted execution receipt');
      await expect(sync(context, { ...input, runId: run.id,
        attemptId: run.executionAttemptId })).rejects.toThrow('Only the active original execution can acknowledge');
      await sync(context, input);
      active.updatedAt = tick();
      active.status = 'completed';
      run = active;
      const version = readRunSpecification(run)!;
      evidence = { ...evidence, id: `evidence/2026/12/01.ttl#ev_verified_${version.specRevision}`,
        run: run.id, createdAt: new Date(clock), specification: version.specification,
        specEtag: version.specEtag, specRevision: version.specRevision };
      evidences.push(evidence);
      decision.runId = run.id;
      decision.evidenceIds = [evidence.id];
    },
  };
}

describe('versioned document delivery through independent review', () => {
  it('publishes the original confirmed version once and validates the persisted decision', async () => {
    const f = fixture();
    await f.prepareOpinion();
    const first = await f.commit();
    expect(await f.commit()).toEqual(first);
    expect(f.reports.size).toBe(1);
    const report = f.reports.get(first.reportId)!;
    expect(report).toMatchObject({ ...document, specRevision: 1, run: f.run.id,
      evidence: [f.evidence.id], actor: actorUri('controller'), reviewer: actorUri('reviewer'),
      metadata: { verdict: 'approved', opinion: 'approved' } });
    expect(await f.current(report)).toBe(true);
    expect(readRunSpecification(f.run)).toMatchObject({ acknowledgedSpecEtag: '"v1"', acknowledgedSpecRevision: 1 });
    f.assertObserverOnly();
  });

  it('requires original-execution confirmation and a fresh opinion after edits and content reversion', async () => {
    const f = fixture();
    await f.prepareOpinion();
    const first = await f.commit();
    const original = structuredClone(f.reports.get(first.reportId)!);
    for (const [etag, revision] of [['"v2"', 2], ['"v1"', 3]] as const) {
      f.revise(etag);
      for (const report of f.reports.values()) expect(await f.current(report)).toBe(false);
      await expect(f.commit()).rejects.toMatchObject({ code: 'REVIEW_CONFLICT' });
      expect(f.reports.size).toBe(revision - 1);
      expect(readRunSpecification(f.run)).toMatchObject({ specEtag: etag, specRevision: revision,
        acknowledgedSpecRevision: revision - 1 });
      expect(isSpecificationAcknowledged(readRunSpecification(f.run))).toBe(false);
      const priorEvidenceRow = f.evidence;
      const priorEvidence = structuredClone(priorEvidenceRow);
      await f.acknowledgeDelivery();
      expect(priorEvidenceRow).toEqual(priorEvidence);
      expect(f.evidence.createdAt.getTime()).toBeGreaterThan(priorEvidence.createdAt.getTime());
      expect(f.evidence.id).not.toBe(priorEvidence.id);
      expect(f.evidence.run).not.toBe(priorEvidence.run);
      // Acknowledgement alone cannot reuse the old independent opinion.
      await expect(f.commit()).rejects.toMatchObject({ code: 'REVIEW_CONFLICT' });
      await f.prepareOpinion();
      const accepted = await f.commit();
      expect(accepted.reportId).not.toBe(first.reportId);
      expect(f.reports.size).toBe(revision);
      expect(f.reports.get(accepted.reportId)).toMatchObject({ specEtag: etag, specRevision: revision });
      expect(await f.current(f.reports.get(accepted.reportId)!)).toBe(true);
      expect(await f.current(original)).toBe(false);
      expect(f.reports.get(first.reportId)).toEqual(original);
    }
    f.assertObserverOnly();
  });

  it.each(['device', 'attempt'] as const)('invalidates a delivered report when the accepted %s changes', async kind => {
    const f = fixture();
    await f.prepareOpinion();
    const first = await f.commit();
    const report = structuredClone(f.reports.get(first.reportId)!);
    f.sync.mockClear();
    if (kind === 'device') {
      f.run.executionDeviceId = 'device-b';
      f.task.metadata[TASK_EXECUTION_DEVICE_METADATA] = 'device-b';
    } else f.run.executionAttemptId = 'attempt-b';
    expect(await f.current(report)).toBe(false);
    await expect(f.commit()).rejects.toMatchObject({ code: 'REVIEW_CONFLICT' });
    expect(f.reports.size).toBe(1);
    expect(f.reports.get(first.reportId)).toEqual(report);
    expect(readRunSpecification(f.run)).toMatchObject({ acknowledgedSpecEtag: '"v1"', acknowledgedSpecRevision: 1 });
    f.assertObserverOnly();
  });

  it('cannot publish or acknowledge on behalf of an execution that only observed the document', async () => {
    const f = fixture(false);
    await expect(f.commit()).rejects.toMatchObject({ code: 'REVIEW_CONFLICT' });
    expect(f.createReport).not.toHaveBeenCalled();
    expect(f.reports.size).toBe(0);
    expect(readRunSpecification(f.run)).toEqual(observeSpecification(undefined, document));
    expect(isSpecificationAcknowledged(readRunSpecification(f.run))).toBe(false);
    f.assertObserverOnly();
  });
});
