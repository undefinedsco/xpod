import { expect, it } from 'vitest';
import { validateRunProjection } from '../../src/api/runs/RunProjectionOutbox';
const runId = 'task/example/2026/11/25/runs.ttl#run_example';
const modelReceipt = { schemaVersion: 1, requestedModel: 'model-1', reportedModel: 'model-1', nativeSessionId: 'native-1', confirmationMethod: 'session-state', adapter: 'acp-exact-model', confirmedAt: 102, lifecycle: 'turn-completed', runId, attemptId: 'attempt-1', webId: 'https://id.example/alice#me', podIri: 'https://pod.example/alice/', deviceId: 'mini', workspace: 'https://pod.example/alice/workspaces/main', executor: 'agy-acp' };
const projection = { runId, version: 3, status: 'completed' as const, startedAt: 101, completedAt: 103, updatedAt: 103, modelReceipt };
it('preserves receipt in canonical snapshot', () => { expect(validateRunProjection(projection as never)).toEqual(projection); });
it.each([{ schemaVersion: 2 }, { reportedModel: 'other' }, { nativeSessionId: '' }, { rawReply: 'secret' }])('refuses invalid receipt %j', change => { expect(() => validateRunProjection({ ...projection, modelReceipt: { ...modelReceipt, ...change } } as never)).toThrow(); });
it('refuses confirmation on failed execution', () => { expect(() => validateRunProjection({ ...projection, status: 'failed' } as never)).toThrow(); });

it('refuses a Codex adapter claim for another executor', () => { expect(() => validateRunProjection({ ...projection, modelReceipt: { ...modelReceipt, adapter: 'reviewed-codex-composite', reportedModel: 'model-1[high]' } } as never)).toThrow(); });
