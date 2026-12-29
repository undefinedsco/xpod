import { describe, expect, it } from 'vitest';
import { acpHandshakeBudget } from '../../../src/api/chatkit/runtime/AcpHandshake';
import { confirmAcpModel, type AcpModelState } from '../../../src/api/chatkit/runtime/AcpModelConfirmation';
import type { AcpRunner } from '../../../src/api/chatkit/runtime/AcpRunner';

const target = 'requested-model';
const session = 'selected-session';
function selection(currentValue: string, id = 'backend-model-picker'): AcpModelState {
  return { configOptions: [{ type: 'select', category: 'model', id, currentValue,
    options: [{ options: [{ value: 'default-model' }, { value: target }] }] }] };
}

function check(state: AcpModelState, reply?: unknown, modeChanged = false) {
  const calls: unknown[] = [];
  const runner = { request: async (method: string, params: unknown) => {
    calls.push({ method, params });
    if (reply instanceof Error) throw reply;
    return reply;
  } } as unknown as AcpRunner;
  return { calls, result: confirmAcpModel(runner, session, state, target, modeChanged, undefined, acpHandshakeBudget()) };
}

describe('managed ACP session model confirmation', () => {
  it.each([selection(target), { models: { currentModelId: target } }])('accepts an observed current model', async state => {
    const { calls, result } = check(state);
    await result;
    expect(calls).toEqual([]);
  });

  it('switches using the discovered selector and verifies the returned state', async () => {
    const { calls, result } = check(selection('default-model'), selection(target));
    await result;
    expect(calls).toEqual([{ method: 'session/set_config_option',
      params: { sessionId: session, configId: 'backend-model-picker', value: target } }]);
  });

  it.each([{}, { modelId: target }, { configId: 'backend-model-picker', value: target },
    selection('default-model'), selection(target, 'other-picker'),
    { ...selection(target), sessionId: 'previous-session' }, new Error('unsupported')])(
    'refuses unconfirmed switch results', async reply => {
      await expect(check(selection('default-model'), reply).result).rejects.toThrow();
    });

  it('refuses to infer a model from a list of choices', async () => {
    await expect(check({ models: { availableModels: [{ modelId: target }] } }).result).rejects.toThrow();
  });

  it.each([42, {}, '  ', ''])('rejects invalid selector IDs before using them', async id => {
    const state = selection(target);
    const { calls, result } = check({ configOptions: [{ ...state.configOptions![0], id }] } as AcpModelState);
    await expect(result).rejects.toThrow();
    expect(calls).toEqual([]);
  });

  it.each([{ inventory: [{ modelId: 'other' }] }, { inventory: [] }, { inventory: 'invalid' },
    { inventory: [null] }, { inventory: [{ modelId: 42 }] }])(
    'rejects malformed or contradictory legacy inventories at setup and after switching', async ({ inventory }) => {
      const models = { currentModelId: target, availableModels: inventory } as AcpModelState['models'];
      await expect(check({ models }).result).rejects.toThrow();
      await expect(check(selection('default-model'), { ...selection(target), models }).result).rejects.toThrow();
    });

  it('accepts an explicitly listed legacy current model', async () => {
    await check({ models: { currentModelId: target, availableModels: [{ modelId: target }] } }).result;
  });

  it('rejects stale setup state after changing mode', async () => {
    await expect(check({ models: { currentModelId: target } }, undefined, true).result).rejects.toThrow();
    const { calls, result } = check(selection(target), selection(target), true);
    await result;
    expect(calls).toHaveLength(1);
  });

  it('rejects duplicate model selectors even when both report the target', async () => {
    const { configOptions = [] } = selection(target);
    await expect(check({ configOptions: [...configOptions, ...configOptions] }).result).rejects.toThrow();
  });
});
