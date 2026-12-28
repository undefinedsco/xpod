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

function composite(): AcpModelState {
  return { sessionId: session, models: { currentModelId: `${target}[medium]`,
    availableModels: [{ modelId: `${target}[medium]` }] }, configOptions: [
    { id: 'model', category: 'model', type: 'select', currentValue: target, options: [{ value: target }] },
    { id: 'reasoning_effort', category: 'thought_level', type: 'select', currentValue: 'medium', options: [{ value: 'medium' }] },
  ] };
}

it('confirms the reviewed Codex composite ID against both selectors and the inventory', async () => {
  const runner = { request: async () => undefined } as unknown as AcpRunner;
  await confirmAcpModel(runner, session, composite(), target, false, undefined, acpHandshakeBudget(), true);
});

function reviewedCheck(state: AcpModelState, reply?: AcpModelState, modeChanged = false, reviewed = true) {
  const calls: unknown[] = [];
  const runner = { request: async (method: string, params: unknown) => { calls.push({ method, params }); return reply; } } as unknown as AcpRunner;
  return { calls, result: confirmAcpModel(runner, session, state, target, modeChanged, undefined, acpHandshakeBudget(), reviewed) };
}

describe('reviewed Codex composite confirmation', () => {
  it('retains exact model rules without trusted launch evidence', async () => {
    await expect(reviewedCheck(composite(), composite(), false, false).result).rejects.toThrow();
  });
  it('accepts provider-defined effort only from its exact choices', async () => {
    const state = composite();
    state.models = { currentModelId: `${target}[custom-effort]`, availableModels: [{ modelId: `${target}[custom-effort]` }] };
    state.configOptions![1].currentValue = 'custom-effort';
    state.configOptions![1].options = [{ value: 'custom-effort' }];
    await reviewedCheck(state).result;
  });
  it('uses exact model id without requiring a UI category hint', async () => {
    const state = composite();
    delete state.configOptions![0].category;
    await reviewedCheck(state).result;
  });
  const cases: Array<[string, (state: AcpModelState) => void]> = [
    ['missing effort', s => { s.configOptions!.pop(); }],
    ['duplicate effort', s => { s.configOptions!.push(s.configOptions![1]); }],
    ['duplicate model', s => { s.configOptions!.push(s.configOptions![0]); }],
    ['conflicting model category', s => { s.configOptions!.push({ ...s.configOptions![0], id: 'other' }); }],
    ['wrong model id', s => { s.configOptions![0].id = 'model-alias'; }],
    ['wrong model current value', s => { s.configOptions![0].currentValue = 'fallback'; }],
    ['duplicate model choice', s => { s.configOptions![0].options!.push({ value: target }); }],
    ['ambiguous model choice', s => { s.configOptions![0].options = [{ value: target, options: [{ value: target }] }]; }],
    ['missing model choice', s => { s.configOptions![0].options = []; }],
    ['wrong effort type', s => { s.configOptions![1].type = 'text'; }],
    ['wrong effort value', s => { s.configOptions![1].currentValue = 'high'; }],
    ['unknown effort', s => { s.configOptions![1].options = [{ value: 'high' }]; }],
    ['duplicate effort choice', s => { s.configOptions![1].options!.push({ value: 'medium' }); }],
    ['missing inventory', s => { delete s.models!.availableModels; }],
    ['duplicate inventory', s => { s.models!.availableModels!.push(s.models!.availableModels![0]); }],
    ['missing legacy state', s => { delete s.models; }],
    ['foreign session', s => { s.sessionId = 'other-session'; }],
  ];
  it.each(cases)('rejects %s in initial and updated snapshots', async (_name, change) => {
    const state = composite(); change(state);
    await expect(reviewedCheck(state).result).rejects.toThrow();
    await expect(reviewedCheck(composite(), state, true).result).rejects.toThrow();
  });
  it.each([`${target}[medium][high]`, `${target}[]`, `${target}[medium]suffix`, `${target} [medium]`, `alias-${target}[medium]`])(
    'does not normalize ambiguous or different legacy ID %s', async id => {
      const state = composite();
      state.models = { currentModelId: id, availableModels: [{ modelId: id }] };
      await expect(reviewedCheck(state).result).rejects.toThrow();
    });
  it('requires a fresh complete same-session response after a mode change', async () => {
    const { result, calls } = reviewedCheck(composite(), composite(), true);
    await result;
    expect(calls).toEqual([{ method: 'session/set_config_option', params: { sessionId: session, configId: 'model', value: target } }]);
    await expect(reviewedCheck(composite(), { configOptions: composite().configOptions }, true).result).rejects.toThrow();
    await expect(reviewedCheck(composite(), { models: composite().models }, true).result).rejects.toThrow();
  });
});

// Reviewed 2.17.0 setSessionConfigOption returns only configOptions. It cannot
// supply the fresh legacy inventory required by the composite trust contract.
it('keeps the real adapter selector-only model-switch reply unconfirmed', async () => {
  const initial = composite();
  initial.models = { currentModelId: 'fallback[medium]', availableModels: [{ modelId: 'fallback[medium]' }] };
  initial.configOptions![0].currentValue = 'fallback';
  initial.configOptions![0].options!.push({ value: 'fallback' });
  await expect(reviewedCheck(initial, { configOptions: composite().configOptions }).result).rejects.toThrow();
});
