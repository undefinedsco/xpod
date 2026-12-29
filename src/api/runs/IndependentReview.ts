import { createHash } from 'node:crypto';
import { ReportKind, ReportStatus } from '../chatkit/schema';
import { reviewReportId, type ReportRecordData, type StoreContext } from '../chatkit/store';
import { type TaskRecordData } from '../tasks/store';
import { computeReviewEvidenceSnapshot, type ReviewEvidenceReferenceKind } from './ReviewEvidenceSnapshot';
import { supervisorInstance } from './SuperAgentControl';
import type { SuperAgentHostStore } from './SuperAgentHost';
import {
  mapReviewVerdictToReportOutcome, SuperAgentOrchestrationError,
  type SubmitReviewReportHostInput, type SubmitReviewReportResult,
} from './SuperAgentTools';
import { RunStatus } from './schema';
import { readRunSpecification, sameSpecificationVersion } from '@undefineds.co/models';
import { reviewSpecification } from './WorkerReviewSpecification';
import { resolveBoundPodBaseUrl, type RunRecordData } from './store';

function conflict(message: string): never {
  throw new SuperAgentOrchestrationError('REVIEW_CONFLICT', message);
}

function hash(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** Hash the decision fields themselves. A digest copied from the ledger cannot authenticate a changed Report. */
function decisionFingerprint(
  taskId: string, runId: string, reviewerRunId: string, evidenceDigest: string,
  actor: string, reviewer: string, verdict: string, summary: string, findings: string[], nextAction?: string,
): string {
  return hash(JSON.stringify([
    'review-decision-v2', taskId, runId, reviewerRunId, evidenceDigest,
    actor, reviewer, verdict, summary, findings, nextAction,
  ]));
}

/** Internal Run bindings and signed invocation scopes must agree on the same storage root. */
async function reviewRoot<C extends StoreContext>(store: SuperAgentHostStore<C>, context: C) {
  const bound = await resolveBoundPodBaseUrl(store, context);
  const auth = context.auth as { authorizedPodUrl?: string } | undefined;
  const authorized = auth?.authorizedPodUrl?.replace(/\/+$/u, '');
  if (authorized && bound && bound !== authorized) conflict('Review Pod storage binding changed');
  return bound ?? authorized;
}

function reference(root: string | undefined, kind: ReviewEvidenceReferenceKind, value: string): string {
  const relative = kind === 'task' ? 'task/' : '';
  if (/^[a-z][a-z0-9+.-]*:/iu.test(value)) {
    const prefix = root && `${root.replace(/\/$/u, '')}/.data/${relative}`;
    if (!prefix || !value.startsWith(prefix)) conflict('Review reference is outside the authorized Pod');
    value = value.slice(prefix.length);
  }
  if (kind === 'task' && value.startsWith('task/')) value = value.slice(5);
  if (!value || value.trim() !== value || value.startsWith('/') || value.includes('\\') ||
      /(?:^|\/)\.{1,2}(?:\/|$)|%(?:2e|2f|5c|25)/iu.test(value)) conflict('Invalid review reference');
  return value;
}

function parentScope(root: string | undefined, task: TaskRecordData) {
  if (typeof task.metadata?.parentTaskId !== 'string' || typeof task.metadata.parentThreadId !== 'string' ||
      task.metadata.agentRole !== 'worker') conflict('Review requires an exact Worker parent');
  return {
    taskId: reference(root, 'task', task.metadata.parentTaskId),
    threadId: reference(root, 'thread', task.metadata.parentThreadId),
  };
}

async function exactRun<C extends StoreContext>(store: SuperAgentHostStore<C>, context: C, root: string | undefined, id: string) {
  const run = await store.loadCommittedRun?.(id, context);
  if (!run || run.id !== id || !run.task) conflict('Review requires a committed Task Run');
  const taskId = reference(root, 'task', run.task);
  const task = await store.loadCommittedTask?.(taskId, context);
  const owner = (context.auth as { webId?: string } | undefined)?.webId ?? context.userId;
  if (!task || task.id !== taskId || (owner && task.authBinding?.webId && owner !== task.authBinding.webId)) {
    conflict('Review Task ownership is no longer current');
  }
  return { run, task };
}

/** Read one coherent set of Evidence rows per check. Re-read before committing or using a decision. */
export async function currentReviewEvidence<C extends StoreContext>(
  store: SuperAgentHostStore<C>, context: C, runId: string, taskId: string,
) {
  const root = await reviewRoot(store, context);
  const { run, task } = await exactRun(store, context, root, reference(root, 'run', runId));
  if (task.id !== reference(root, 'task', taskId)) {
    throw new SuperAgentOrchestrationError('TASK_NOT_FOUND', 'Task not found within the target Run scope');
  }
  if (!store.listEvidence) conflict('The store cannot enumerate review evidence');
  const records = await store.listEvidence(context, { runId: run.id });
  const rows = new Map(records.map(row => [reference(root, 'evidence', row.id), row]));
  if (rows.size !== records.length) conflict('Ambiguous evidence identity');
  let snapshot: Awaited<ReturnType<typeof computeReviewEvidenceSnapshot>>;
  try {
    snapshot = await computeReviewEvidenceSnapshot({
      taskId: task.id, runId: run.id, evidenceIds: [...rows.keys()],
    }, {
      loadRun: async () => run,
      getEvidence: async id => rows.get(id) ?? null,
      normalizeReference: (kind, id) => reference(root, kind, id),
      ...(store.readReviewSource && { readSource: (row) => store.readReviewSource!(context, run, row) }),
    });
  } catch {
    conflict('A terminal Run and complete, verifiable evidence are required for review');
  }
  try {
    const version = await reviewSpecification(store, context, task, run, records);
    return { run, task, snapshot, records, version };
  } catch {
    conflict('Review requires evidence matching the specification acknowledged by the original execution');
  }
}

function sameEvidence(root: string | undefined, ids: string[], expected: string[]): boolean {
  if (!Array.isArray(ids) || !ids.length) return false;
  const supplied = [...new Set(ids.map(id => reference(root, 'evidence', id)))].sort();
  return supplied.length === expected.length && supplied.every((id, index) => id === expected[index]);
}

function role(run: RunRecordData, task: TaskRecordData) {
  return run.metadata?.agentRole ?? (run.deliveryState === 'accepted' ? task.metadata?.agentRole : undefined);
}

export async function commitIndependentReview<C extends StoreContext>(
  store: SuperAgentHostStore<C>, context: C, input: SubmitReviewReportHostInput, actorUri: (agent: string) => string,
): Promise<SubmitReviewReportResult> {
  if (!input.callerRunId || !store.applySuperAgentControl || !store.createReviewReportIfAbsent) {
    conflict('Final review needs a signed controller with conditional report storage');
  }
  const root = await reviewRoot(store, context);
  const controller = await exactRun(store, context, root, input.callerRunId);
  const scope = { taskId: controller.task.id, threadId: reference(root, 'thread', controller.run.thread) };
  const who = controller.run.metadata?.agentId ?? controller.task.metadata?.agentId;
  if (controller.run.status !== RunStatus.RUNNING || controller.run.cancelRequestedAt ||
      role(controller.run, controller.task) !== 'superagent' || who !== input.reviewerAgentId) {
    conflict('Only the active SuperAgent Run can submit a final review');
  }
  const ownership = await store.applySuperAgentControl({ ...scope, operation: { type: 'read' } }, context);
  const from = ownership.current;
  if (ownership.status !== 'current' || !from || from.instanceId !== supervisorInstance(controller.run.id)) {
    conflict('Only the current controller may submit a final review');
  }
  if (!input.runId || !input.reviewerRunId || !input.summary.trim() ||
      mapReviewVerdictToReportOutcome(input.verdict) !== input.reportOutcome) {
    conflict('Review requires the target and reviewer Runs, a summary and a consistent verdict');
  }
  const target = await currentReviewEvidence(store, context, input.runId, input.taskId);
  const { snapshot, run, task } = target;
  const reviewer = await exactRun(store, context, root, reference(root, 'run', input.reviewerRunId));
  if (reviewer.run.id === run.id || reviewer.run.id === controller.run.id || run.id === controller.run.id ||
      reviewer.task.id === task.id || !sameEvidence(root, input.evidenceIds, snapshot.evidenceIds)) {
    conflict('Provide an independent reviewer and the exact current target evidence');
  }
  for (const child of [target, reviewer]) {
    const parent = parentScope(root, child.task);
    if (parent.taskId !== scope.taskId || parent.threadId !== scope.threadId ||
        (child.run.metadata?.agentRole !== undefined && child.run.metadata.agentRole !== 'worker')) {
      conflict('Review participants must belong to the current SuperAgent');
    }
  }
  const binding = { reviewer: hash(reviewer.run.id), target: hash(run.id) };
  const reviewerName = reviewer.run.metadata?.agentId ?? reviewer.task.metadata?.agentId;
  if (typeof reviewerName !== 'string' || !reviewerName.trim()) conflict('The independent reviewer is no longer identifiable');
  const actor = actorUri(input.reviewerAgentId);
  const reviewedBy = actorUri(reviewerName);
  const decisionDigest = decisionFingerprint(task.id, run.id, reviewer.run.id, snapshot.digest, actor, reviewedBy,
    input.verdict, input.summary, input.findings, input.nextAction);
  const reportId = reviewReportId(task.id, run.createdAt, snapshot.digest);
  // This CAS is the decision point. A failed projection is recoverable with
  // the same decision digest, report id and server timestamp.
  const committed = await store.applySuperAgentControl({
    ...scope, operation: {
      type: 'commit-review', from, scope: binding, evidenceDigest: snapshot.digest, decisionDigest, reportId,
    },
  }, context);
  if (committed.status !== 'current' || !committed.review?.decidedAt ||
      committed.review.decisionDigest !== decisionDigest || committed.review.reportId !== reportId) {
    conflict('The independent opinion is missing, expired, or conflicts with this decision');
  }
  const receipt = committed.review;
  const observed = await currentReviewEvidence(store, context, run.id, task.id);
  if (observed.snapshot.digest !== snapshot.digest) conflict('The evidence changed during review');
  const saved = await store.createReviewReportIfAbsent(context, {
    id: reportId, reportKind: ReportKind.REVIEW, status: ReportStatus.PUBLISHED, outcome: input.reportOutcome,
    about: task.id, task: task.id, run: run.id, thread: run.thread, ...observed.version,
    reviewerRun: reviewer.run.id, evidenceDigest: snapshot.digest, evidence: snapshot.evidenceIds,
    summary: input.summary, actor, reviewer: reviewedBy,
    publishedAt: receipt.decidedAt, createdAt: receipt.decidedAt, updatedAt: receipt.decidedAt,
    metadata: {
      verdict: input.verdict, findings: input.findings, opinion: receipt.opinion, opinionSummary: receipt.summary,
      decisionDigest, ...(input.nextAction ? { nextAction: input.nextAction } : {}),
    },
  });
  return {
    reportId: saved.id, taskId: task.id, runId: run.id, verdict: input.verdict, reportOutcome: input.reportOutcome,
    summary: saved.summary, evidenceIds: saved.evidence, findings: input.findings,
    ...(input.nextAction ? { nextAction: input.nextAction } : {}), createdAt: saved.createdAt.toISOString(),
  };
}

/** Historical rows remain readable. They count as a current review only while their proof still matches. */
export async function isCurrentReview<C extends StoreContext>(
  store: SuperAgentHostStore<C>, context: C, report: ReportRecordData,
): Promise<boolean> {
  if (report.reportKind !== ReportKind.REVIEW || report.status !== ReportStatus.PUBLISHED ||
      !report.run || !report.task || !report.thread || !report.actor || !report.reviewer ||
      !report.evidenceDigest || !report.reviewerRun || !report.publishedAt || !store.applySuperAgentControl) return false;
  const { verdict, findings, nextAction } = report.metadata ?? {};
  if ((verdict !== 'approved' && verdict !== 'rejected' && verdict !== 'change_requested') ||
      report.outcome !== mapReviewVerdictToReportOutcome(verdict) ||
      !Array.isArray(findings) || !findings.every(item => typeof item === 'string') ||
      (nextAction !== undefined && typeof nextAction !== 'string')) return false;
  try {
    const root = await reviewRoot(store, context);
    const { run, task, snapshot, version } = await currentReviewEvidence(store, context, report.run, report.task);
    const reportedVersion = readRunSpecification(report);
    if (version ? !sameSpecificationVersion(version, reportedVersion) : reportedVersion) return false;
    if (report.evidenceDigest !== snapshot.digest || !sameEvidence(root, report.evidence, snapshot.evidenceIds)) return false;
    if (reference(root, 'task', report.about) !== task.id ||
        reference(root, 'thread', report.thread) !== reference(root, 'thread', run.thread)) return false;
    const reviewerId = reference(root, 'run', report.reviewerRun);
    const digest = decisionFingerprint(task.id, run.id, reviewerId, snapshot.digest,
      report.actor, report.reviewer, verdict, report.summary, findings, nextAction);
    if (digest !== report.metadata?.decisionDigest) return false;
    const parent = parentScope(root, task);
    const { current } = await store.applySuperAgentControl({ ...parent, operation: { type: 'read' } }, context);
    if (!current) return false;
    const proof = await store.applySuperAgentControl({
      ...parent, operation: {
        type: 'inspect-review', from: current, evidenceDigest: snapshot.digest,
        scope: { target: hash(run.id), reviewer: hash(reviewerId) },
      },
    }, context);
    return proof.status === 'current' && proof.review?.reportId === report.id &&
      proof.review.decisionDigest === digest && proof.review.decidedAt === report.publishedAt.toISOString() &&
      proof.review.opinion === report.metadata.opinion && proof.review.summary === report.metadata.opinionSummary;
  } catch {
    // Missing authority, source or proof cannot validate a historical decision.
    return false;
  }
}
