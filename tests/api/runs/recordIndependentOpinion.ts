import * as crypto from 'node:crypto';
import { expect } from 'vitest';
import type { PodChatKitStore } from '../../../src/api/chatkit/pod-store';
import type { StoreContext } from '../../../src/api/chatkit/store';
import type { SuperAgentHost } from '../../../src/api/runs/SuperAgentHost';
import { supervisorInstance } from '../../../src/api/runs/SuperAgentControl';

/** Model an independent review before the controller submits through the host or CLI. */
export async function recordIndependentOpinion(
  store: PodChatKitStore, host: SuperAgentHost<StoreContext>, context: StoreContext,
  controllerId: string, taskId: string, runId: string,
) {
  const evidence = await host.readReviewEvidence(taskId, runId, context);
  const parent = await store.loadTask(evidence.task.metadata!.parentTaskId as string, context);
  const reviewerTaskId = taskId + '_independent_reviewer';
  await store.saveTask({ ...evidence.task, id: reviewerTaskId,
    metadata: { parentTaskId: parent.id, parentThreadId: parent.thread,
      agentId: 'independent-reviewer', agentRole: 'worker' },
  }, context);
  const reviewerId = runId.replace(/#[^#]+$/, '#independent_reviewer');
  await store.saveRun({ ...evidence.run, id: reviewerId, task: reviewerTaskId,
    metadata: { agentRole: 'worker', agentId: 'independent-reviewer' },
  }, context);
  expect(new Set([runId, reviewerId, controllerId]).size).toBe(3);
  const ownerScope = { taskId: parent.id, threadId: parent.thread! };
  const claimed = await store.applySuperAgentControl({
    ...ownerScope, operation: { type: 'claim', instanceId: supervisorInstance(controllerId) },
  }, context);
  expect(claimed.status).toBe('current');
  const from = claimed.current!;
  const scope = {
    target: crypto.createHash('sha256').update(runId).digest('hex'),
    reviewer: crypto.createHash('sha256').update(reviewerId).digest('hex'),
  };
  const evidenceDigest = evidence.snapshot.digest;
  expect(await store.applySuperAgentControl({ ...ownerScope,
    operation: { type: 'grant-reviewer', from, scope, evidenceDigest },
  }, context)).toMatchObject({ status: 'current', review: { evidenceDigest } });
  const inspected = await host.readReviewEvidence(taskId, runId, context);
  expect(inspected.snapshot).toEqual(evidence.snapshot);
  expect(await store.applySuperAgentControl({ ...ownerScope,
    operation: { type: 'inspect-review', from, scope, evidenceDigest: inspected.snapshot.digest },
  }, context)).toMatchObject({ status: 'current' });
  expect(await store.applySuperAgentControl({ ...ownerScope,
    operation: { type: 'record-opinion', from, scope, evidenceDigest,
      opinion: 'approved', summary: 'Independent reviewer verified complete terminal Worker evidence.' },
  }, context)).toMatchObject({ status: 'current', review: { opinion: 'approved' } });
  return { reviewerId, evidenceDigest, evidence };
}
