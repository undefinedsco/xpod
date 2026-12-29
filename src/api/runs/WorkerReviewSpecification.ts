import { isSpecificationAcknowledged, readRunSpecification, sameSpecificationVersion,
  type RunSpecification, type SpecificationVersion } from '@undefineds.co/models';
import type { EvidenceRecordData, StoreContext } from '../chatkit/store';
import { taskExecutionDevice, type TaskRecordData } from '../tasks/store';
import type { SuperAgentHostStore } from './SuperAgentHost';
import type { RunRecordData } from './store';

/** Only the execution's own acknowledgement can label its evidence, even if a newer version is already visible. */
export function executionEvidenceVersion(version: RunSpecification | undefined): SpecificationVersion | undefined {
  if (!version || !version.acknowledgedSpecEtag || !version.acknowledgedSpecRevision) return undefined;
  return {
    specification: version.specification,
    specEtag: version.acknowledgedSpecEtag,
    specRevision: version.acknowledgedSpecRevision,
  };
}

/** An observer never sends "expected". Only the original live execution is allowed to acknowledge. */
export async function reviewSpecification<C extends StoreContext>(
  store: SuperAgentHostStore<C>, context: C, task: TaskRecordData, run: RunRecordData, records: EvidenceRecordData[],
): Promise<SpecificationVersion | undefined> {
  const prior = readRunSpecification(run);
  if (task.specification === undefined && !prior) {
    if (records.some(row => readRunSpecification(row))) throw new Error('Evidence has no matching Task specification');
    return undefined;
  }
  const { executionAttemptId: attemptId, executionDeviceId: deviceId } = run;
  if (!prior || task.specification !== prior.specification || !attemptId || !deviceId ||
      taskExecutionDevice(task) !== deviceId || run.runner !== 'pi:pi' || run.deliveryState !== 'accepted' ||
      !store.syncWorkerSpecification || !store.loadCommittedRun || !store.loadCommittedTask) {
    throw new Error('Cannot verify the original specification assignment');
  }
  const observed = await store.syncWorkerSpecification(context, {
    runId: run.id, taskId: task.id, deviceId, attemptId, specification: prior.specification, purpose: 'review',
  });
  const [fresh, source] = await Promise.all([
    store.loadCommittedRun(run.id, context), store.loadCommittedTask(task.id, context),
  ]);
  const confirmed = readRunSpecification(fresh);
  const version = readRunSpecification(observed.version);
  if (source.id !== task.id || source.specification !== prior.specification || taskExecutionDevice(source) !== deviceId ||
      fresh.id !== run.id || fresh.task !== task.id || fresh.thread !== run.thread || fresh.status !== run.status ||
      fresh.executionAttemptId !== attemptId || fresh.executionDeviceId !== deviceId ||
      fresh.deliveryState !== 'accepted' || fresh.runner !== run.runner || !observed.acknowledged ||
      ![prior, version, confirmed].every(value => sameSpecificationVersion(prior, value) && isSpecificationAcknowledged(value)) ||
      !records.every(row => sameSpecificationVersion(prior, readRunSpecification(row)))) {
    throw new Error('Delivery requires revalidation against the current specification');
  }
  return executionEvidenceVersion(prior);
}
