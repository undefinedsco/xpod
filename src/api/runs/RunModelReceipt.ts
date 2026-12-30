/** Executor protocol observation, never independent evidence of provider computation. */
export interface AcpModelObservation {
  requestedModel: string;
  reportedModel: string;
  nativeSessionId: string;
  confirmationMethod: 'session-state' | 'set-config-option';
  adapter: 'acp-exact-model' | 'reviewed-codex-composite';
  confirmedAt: number;
}

export interface RunModelReceipt extends AcpModelObservation {
  schemaVersion: 1;
  lifecycle: 'turn-completed';
  runId: string;
  attemptId: string;
  webId: string;
  podIri: string;
  deviceId: string;
  workspace: string;
  executor: string;
  taskId?: string;
}

const fields = ['schemaVersion', 'requestedModel', 'reportedModel', 'nativeSessionId', 'confirmationMethod',
  'adapter', 'confirmedAt', 'lifecycle', 'runId', 'attemptId', 'webId', 'podIri', 'deviceId', 'workspace', 'executor', 'taskId'];
function label(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 2048 &&
    value.trim() === value && !/[\u0000-\u001f\u007f]/u.test(value);
}

/** Reject unknown fields so raw protocol replies and credentials cannot leak into this bounded record. */
export function validateRunModelReceipt(value: unknown): RunModelReceipt {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid Run model receipt');
  const r = value as RunModelReceipt;
  if (Object.keys(r).some(key => !fields.includes(key)) || r.schemaVersion !== 1 ||
      r.lifecycle !== 'turn-completed' || (r.adapter === 'reviewed-codex-composite' && r.executor !== 'codex') || !Number.isFinite(r.confirmedAt) || r.confirmedAt < 0 ||
      !['session-state', 'set-config-option'].includes(r.confirmationMethod) ||
      !['acp-exact-model', 'reviewed-codex-composite'].includes(r.adapter) ||
      ![r.requestedModel, r.reportedModel, r.nativeSessionId, r.runId, r.attemptId, r.webId, r.podIri,
        r.deviceId, r.workspace, r.executor].every(label) || (r.taskId !== undefined && !label(r.taskId))) {
    throw new Error('Invalid Run model receipt');
  }
  const confirmed = r.adapter === 'acp-exact-model' ? r.reportedModel === r.requestedModel
    : new RegExp('^' + r.requestedModel.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&') + '\\[[^\\[\\]\\s]+\\]$', 'u').test(r.reportedModel);
  if (!confirmed) throw new Error('Run model receipt does not confirm the requested model');
  return { schemaVersion: 1, requestedModel: r.requestedModel, reportedModel: r.reportedModel,
    nativeSessionId: r.nativeSessionId, confirmationMethod: r.confirmationMethod, adapter: r.adapter,
    confirmedAt: r.confirmedAt, lifecycle: 'turn-completed', runId: r.runId, attemptId: r.attemptId,
    webId: r.webId, podIri: r.podIri, deviceId: r.deviceId, workspace: r.workspace, executor: r.executor,
    ...(r.taskId === undefined ? {} : { taskId: r.taskId }) };
}
