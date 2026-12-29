import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { expect, it } from 'vitest';
import { PodChatKitStore } from '../../src/api/chatkit/pod-store';
import { commitIndependentReview, currentReviewEvidence, isCurrentReview } from '../../src/api/runs/IndependentReview';
import { createRootCausalChain } from '../../src/api/runs/CausalChain';
import { supervisorInstance } from '../../src/api/runs/SuperAgentControl';
import type { SubmitReviewReportHostInput } from '../../src/api/runs/SuperAgentTools';
import { LocalRunDispatchStore } from '../../src/api/runs/LocalRunDispatchStore';
import { placedOnceWorkerInvocation, scheduledTaskOccurrenceIdentity } from '../../src/api/runs/ScheduledLocalRun';
import { generateRunResourceId, resolveDataResource } from '../../src/api/runs/store';
import { TASK_EXECUTION_DEVICE_METADATA, type TaskRecordData } from '../../src/api/tasks/store';
import { getSqliteRuntime, type SqliteDatabase } from '../../src/storage/SqliteRuntime';
import { XpodTestStack } from '../helpers/XpodTestStack';
import { loginWithClientCredentials, setupAccount } from './helpers/solidAccount';

const test = process.env.XPOD_RUN_INTEGRATION_TESTS === 'true' ? it : it.skip;

test('binds real Pod evidence to the version acknowledged by its original execution', async () => {
  const parent = path.resolve('.test-data/specification-on-pod');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(path.join(parent, 'fixture-'));
  const stack = new XpodTestStack();
  let session: Awaited<ReturnType<typeof loginWithClientCredentials>> | undefined;
  let database: SqliteDatabase | undefined;
  try {
    await stack.start('local', {
      runtimeRoot: root, transport: 'port', apiOpen: false, logLevel: 'warn',
      env: { XPOD_INNGEST_ENABLED: 'false', XPOD_RESERVED_PORTS: '3000' },
    }, plan => {
      if ([plan.gatewayPort, plan.cssPort, plan.apiPort].includes(3000)) throw new Error('Reserved test port');
      return {};
    });
    const account = await setupAccount(stack.baseUrl, 'specification');
    if (!account) throw new Error('Unable to create the isolated test account');
    session = await loginWithClientCredentials(account);
    const fetch = session.fetch;
    const store = new PodChatKitStore({});
    const context = await store.createTrustedContext({ webId: account.webId, podUrl: account.podUrl, fetch });
    const workspace = new URL('work/', account.podUrl).href;
    const specification = new URL('specification.md', workspace).href;
    const container = await fetch(workspace, {
      method: 'PUT', headers: { 'content-type': 'text/turtle', 'if-none-match': '*',
        link: '<http://www.w3.org/ns/ldp#BasicContainer>; rel="type"' }, body: '',
    });
    expect(container.ok).toBe(true);
    await container.arrayBuffer();
    const writeSpecification = async (body: string, etag?: string) => {
      const response = await fetch(specification, { method: 'PUT', body,
        headers: { 'content-type': 'text/markdown', ...(etag ? { 'if-match': etag } : { 'if-none-match': '*' }) } });
      expect(response.ok).toBe(true);
      await response.arrayBuffer();
    };
    const firstContent = '# Specification\nReturn the initial result.\n';
    const nextContent = '# Specification\nReturn the revised result with verification.\n';
    await writeSpecification(firstContent);
    const now = Math.floor(Date.now() / 1000);
    const controlScope = { taskId: 'index.ttl#supervisor', threadId: 'task/supervisor/index.ttl#thread' };
    const createReviewParticipant = async (key: string, role: 'superagent' | 'worker') => {
      const taskId = `index.ttl#${key}`;
      const thread = `task/${key}/index.ttl#thread`;
      const metadata = { agentRole: role, agentId: key, ...(role === 'worker' ? {
        parentTaskId: controlScope.taskId, parentThreadId: controlScope.threadId,
      } : {}) };
      await store.saveThread({ id: thread, parent: `task/${taskId}`, workspace,
        status: { type: 'active' }, created_at: now, updated_at: now }, context);
      await store.saveTask({ id: taskId, thread, workspace, prompt: 'Review the versioned result',
        runner: 'pi:pi', status: 'active', triggerKind: 'once', metadata, createdAt: now, updatedAt: now }, context);
      const runId = generateRunResourceId({ key: `run_${key}`, parentKind: 'task', parentKey: key, createdAt: now });
      await store.saveRun({ id: runId, task: taskId, thread, workspace, runner: 'pi:pi',
        status: 'queued', metadata, createdAt: now, updatedAt: now }, context);
      const started = await store.startClaimedRun({ runId, leaseOwner: key, now, acquireUntil: now + 120 }, context);
      if (!started) throw new Error('Review participant did not acquire its Run');
      if (role === 'worker') {
        expect(await store.finishOwnedRun({ ...started, status: 'completed', completedAt: now + 1,
          updatedAt: now + 1 }, key, context)).toBe(true);
      }
      return { runId, agentId: key };
    };
    const controller = await createReviewParticipant('supervisor', 'superagent');
    const reviewer = await createReviewParticipant('reviewer', 'worker');
    const ownership = await store.applySuperAgentControl({ ...controlScope,
      operation: { type: 'claim', instanceId: supervisorInstance(controller.runId) } }, context);
    expect(ownership.status).toBe('current');
    const from = ownership.current;
    if (!from) throw new Error('The controller did not acquire its review fence');
    const hash = (value: string) => createHash('sha256').update(value).digest('hex');
    const actorUri = (agent: string) => `urn:xpod:agent:${agent}`;
    const prepareDecision = async (target: { runId: string; taskId: string }): Promise<SubmitReviewReportHostInput> => {
      const current = await currentReviewEvidence(store, context, target.runId, target.taskId);
      const binding = { from, scope: { target: hash(target.runId), reviewer: hash(reviewer.runId) },
        evidenceDigest: current.snapshot.digest };
      expect((await store.applySuperAgentControl({ ...controlScope,
        operation: { type: 'grant-reviewer', ...binding } }, context)).status).toBe('current');
      expect((await store.applySuperAgentControl({ ...controlScope, operation: { type: 'record-opinion',
        ...binding, opinion: 'approved', summary: 'Independently verified the acknowledged specification' } }, context)).status)
        .toBe('current');
      return { ...target, callerRunId: controller.runId, reviewerRunId: reviewer.runId,
        reviewerAgentId: controller.agentId, verdict: 'approved', reportOutcome: 'accepted',
        summary: `Verified specification revision ${current.version!.specRevision}`,
        evidenceIds: current.snapshot.evidenceIds, findings: ['Result matches the acknowledged document'],
        causalChain: createRootCausalChain({ rootTriggerId: target.runId, agentId: controller.agentId }) };
    };
    const commit = (decision: SubmitReviewReportHostInput) => commitIndependentReview(store, context, decision, actorUri);
    // A new Store/context prevents a cached report from standing in for Pod persistence.
    const reader = new PodChatKitStore({});
    const readContext = await reader.createTrustedContext({ webId: account.webId, podUrl: account.podUrl, fetch });
    const readReport = async (id: string) => {
      const report = await reader.getReport(readContext, id);
      if (!report) throw new Error('Published review was not found in the Pod');
      return report;
    };
    const readReportDocument = async (id: string) => {
      const response = await fetch(resolveDataResource(account.podUrl, id).split('#')[0], {
        headers: { accept: 'text/turtle' }, cache: 'no-store',
      });
      expect(response.status).toBe(200);
      const etag = response.headers.get('etag');
      expect(etag).toMatch(/^"[^"\r\n]+"$/);
      return { etag, body: await response.text() };
    };
    const scope = { webId: account.webId, podIri: account.podUrl, deviceId: 'fixture-executor' };
    database = getSqliteRuntime().openDatabase(path.join(root, 'dispatch.sqlite'));
    const dispatch = new LocalRunDispatchStore(database, scope);
    const createWorker = async (key: string) => {
      const taskId = `index.ttl#${key}`;
      const thread = `task/${key}/index.ttl#thread`;
      await store.saveThread({ id: thread, parent: `task/${taskId}`, workspace,
        status: { type: 'active' }, created_at: now, updated_at: now }, context);
      const task: TaskRecordData = {
        id: taskId, thread, workspace, specification, prompt: 'Follow the selected specification',
        runner: 'pi:pi', status: 'active', triggerKind: 'once', createdAt: now, updatedAt: now,
        authBinding: { id: 'fixture-grant', kind: 'solid-client-credentials', status: 'active',
          webId: account.webId, clientId: account.clientId, createdAt: now },
        metadata: { agentRole: 'worker', parentTaskId: controlScope.taskId,
          parentThreadId: controlScope.threadId, [TASK_EXECUTION_DEVICE_METADATA]: scope.deviceId },
      };
      await store.saveTask(task, context);
      const occurrence = placedOnceWorkerInvocation(task)!;
      const identity = scheduledTaskOccurrenceIdentity({ taskId, schedule: 'manual',
        invocationId: occurrence.id, scheduledFor: occurrence.at });
      const receipt = dispatch.accept({ ...identity, targetDeviceId: scope.deviceId, body: task.prompt,
        projection: { thread: resolveDataResource(account.podUrl, thread),
          task: resolveDataResource(account.podUrl, `task/${taskId}`), workspace,
          runner: task.runner, createdAt: now, specification },
      }, scope);
      await store.initializeAcceptedRun(dispatch, identity.runId, scope, context);
      const binding = { ...scope, attemptId: receipt.attemptId };
      await store.projectRunStatus({ runId: identity.runId, version: 1, status: 'running',
        startedAt: now, updatedAt: now }, binding, context);
      const input = { runId: identity.runId, taskId, specification, deviceId: scope.deviceId, attemptId: receipt.attemptId };
      const observed = await store.syncWorkerSpecification(context, input);
      expect(observed).toMatchObject({ acknowledged: false, content: firstContent,
        version: { specification, specRevision: 1 } });
      expect(observed.version.specEtag).toMatch(/^"[^"\r\n]+"$/);
      expect((await store.syncWorkerSpecification(context, { ...input, expected: observed.version })).acknowledged).toBe(true);
      const complete = () => store.projectRunStatus({ runId: identity.runId, version: 2, status: 'completed',
        startedAt: now, completedAt: now + 1, updatedAt: now + 1 }, binding, context);
      const review = () => currentReviewEvidence(store, context, identity.runId, taskId);
      return { input, version: observed.version, complete, review };
    };

    // Completed executions cannot acknowledge again; keep a separate original
    // execution live to exercise correction without reopening the old result.
    const completed = await createWorker('spec-completed');
    const live = await createWorker('spec-live');
    await completed.complete();
    const originalReview = await completed.review();
    expect(originalReview.version).toEqual(completed.version);
    expect(originalReview.records).toHaveLength(1);
    expect(originalReview.records[0]).toMatchObject(completed.version);
    const originalDecision = await prepareDecision(completed.input);
    const originalSubmission = await commit(originalDecision);
    expect(await commit(originalDecision)).toEqual(originalSubmission);
    const originalReport = await readReport(originalSubmission.reportId);
    expect(originalReport).toMatchObject({ ...completed.version, run: completed.input.runId,
      reviewerRun: reviewer.runId, actor: actorUri(controller.agentId), reviewer: actorUri(reviewer.agentId) });
    expect(await isCurrentReview(reader, readContext, originalReport)).toBe(true);
    expect((await reader.listReports(readContext, { runId: completed.input.runId })).map(row => row.id))
      .toEqual([originalReport.id]);
    const originalDocument = await readReportDocument(originalReport.id);
    await writeSpecification(nextContent, live.version.specEtag);

    await expect(store.syncWorkerSpecification(context, { ...live.input, expected: live.version }))
      .rejects.toThrow('Read and acknowledge');
    const observed = await store.syncWorkerSpecification(context, live.input);
    expect(observed).toMatchObject({ acknowledged: false, content: nextContent,
      version: { specification, specRevision: 2, acknowledgedSpecRevision: 1,
        acknowledgedSpecEtag: live.version.specEtag } });
    expect(observed.version.specEtag).not.toBe(live.version.specEtag);
    await expect(completed.review()).rejects.toThrow('specification acknowledged by the original execution');
    expect(await store.listEvidence(context, { runId: completed.input.runId })).toEqual(originalReview.records);
    expect(await isCurrentReview(reader, readContext, await readReport(originalReport.id))).toBe(false);
    await expect(commit(originalDecision)).rejects.toMatchObject({ code: 'REVIEW_CONFLICT' });
    expect(await readReport(originalReport.id)).toEqual(originalReport);
    expect(await readReportDocument(originalReport.id)).toEqual(originalDocument);
    expect((await reader.listReports(readContext, { runId: completed.input.runId })).map(row => row.id))
      .toEqual([originalReport.id]);
    await expect(store.syncWorkerSpecification(context, { ...completed.input, expected: completed.version }))
      .rejects.toThrow('stopped execution');

    const before = await store.loadCommittedRun(live.input.runId, context);
    for (const other of [{ deviceId: 'other-device' }, { attemptId: 'other-attempt' }]) {
      await expect(store.syncWorkerSpecification(context, { ...live.input, ...other, expected: observed.version }))
        .rejects.toThrow('accepted Run attempt');
      expect(await store.loadCommittedRun(live.input.runId, context)).toEqual(before);
    }
    await expect(store.syncWorkerSpecification(context, { ...live.input, purpose: 'review', expected: observed.version }))
      .rejects.toThrow('reviewer cannot acknowledge');
    const acknowledged = await store.syncWorkerSpecification(context, { ...live.input, expected: observed.version });
    expect(acknowledged.acknowledged).toBe(true);
    expect(await store.loadCommittedRun(live.input.runId, context)).toMatchObject({
      specEtag: observed.version.specEtag, specRevision: 2,
      acknowledgedSpecEtag: observed.version.specEtag, acknowledgedSpecRevision: 2,
    });
    await live.complete();
    const revisedReview = await live.review();
    expect(revisedReview.version).toEqual({ specification, specEtag: observed.version.specEtag, specRevision: 2 });
    expect(revisedReview.records).toHaveLength(1);
    expect(revisedReview.records[0]).toMatchObject(revisedReview.version!);
    expect((await store.loadCommittedRun(completed.input.runId, context)).status).toBe('completed');
    await expect(completed.review()).rejects.toThrow('specification acknowledged by the original execution');
    const revisedDecision = await prepareDecision(live.input);
    const revisedSubmission = await commit(revisedDecision);
    expect(await commit(revisedDecision)).toEqual(revisedSubmission);
    expect(revisedSubmission.reportId).not.toBe(originalReport.id);
    const revisedReport = await readReport(revisedSubmission.reportId);
    expect(revisedReport).toMatchObject({ ...revisedReview.version, run: live.input.runId,
      reviewerRun: reviewer.runId, evidence: revisedReview.snapshot.evidenceIds });
    expect(await isCurrentReview(reader, readContext, revisedReport)).toBe(true);
    expect((await reader.listReports(readContext, { runId: live.input.runId })).map(row => row.id))
      .toEqual([revisedReport.id]);
    const revisedDocument = await readReportDocument(revisedReport.id);
    // A delayed submission for v1 cannot overwrite either the historical or new report.
    await expect(commit(originalDecision)).rejects.toMatchObject({ code: 'REVIEW_CONFLICT' });
    expect(await readReport(originalReport.id)).toEqual(originalReport);
    expect(await readReportDocument(originalReport.id)).toEqual(originalDocument);
    expect(await readReport(revisedReport.id)).toEqual(revisedReport);
    expect(await readReportDocument(revisedReport.id)).toEqual(revisedDocument);
    expect(await isCurrentReview(reader, readContext, await readReport(originalReport.id))).toBe(false);
    expect(await isCurrentReview(reader, readContext, await readReport(revisedReport.id))).toBe(true);
    expect((await reader.listReports(readContext)).map(row => row.id).sort())
      .toEqual([originalReport.id, revisedReport.id].sort());
  } finally {
    try { database?.close(); } finally {
      try { await session?.logout(); } finally {
        try { await stack.stop(); } finally { await rm(root, { recursive: true, force: true }); }
      }
    }
  }
}, 90_000);
