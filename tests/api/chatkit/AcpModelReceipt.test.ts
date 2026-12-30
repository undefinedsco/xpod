import { expect, it } from 'vitest';
import { confirmAcpModel } from '../../../src/api/chatkit/runtime/AcpModelConfirmation';
import { acpHandshakeBudget } from '../../../src/api/chatkit/runtime/AcpHandshake';
import type { AcpRunner } from '../../../src/api/chatkit/runtime/AcpRunner';
it('returns current session observation', async () => {
  const runner = { request: async () => undefined } as unknown as AcpRunner;
  const receipt = await confirmAcpModel(runner, 'native-1', { models: { currentModelId: 'model-1' } }, 'model-1', false, undefined, acpHandshakeBudget());
  expect(receipt).toMatchObject({ requestedModel: 'model-1', reportedModel: 'model-1', nativeSessionId: 'native-1', confirmationMethod: 'session-state', adapter: 'acp-exact-model' });
});
