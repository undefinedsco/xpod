import type { AcpModelObservation } from '../../runs/RunModelReceipt';
import { acpHandshakeRequest, type AcpHandshakeBudget } from './AcpHandshake';
import type { AcpRunner } from './AcpRunner';

interface ConfigChoice {
  value?: string;
  options?: Array<{ value?: string }>;
}

interface ModelSelector {
  id?: string;
  category?: string;
  type?: string;
  currentValue?: string;
  options?: ConfigChoice[];
}

export interface AcpModelState {
  sessionId?: string;
  configOptions?: ModelSelector[];
  models?: {
    currentModelId?: string;
    availableModels?: Array<{ modelId?: string; name?: string }>;
  };
}

function modelSelector(state: AcpModelState, reviewedCodex = false): ModelSelector | undefined {
  if (state.configOptions === undefined) return undefined;
  if (!Array.isArray(state.configOptions)) throw new Error('Invalid ACP configuration state');
  const models = state.configOptions.filter(option => option?.category === 'model' || (reviewedCodex && option?.id === 'model'));
  if (models.length === 0) return undefined;
  const [option] = models;
  if (models.length !== 1 || typeof option?.id !== 'string' || !option.id.trim() || option.type !== 'select' ||
    state.configOptions.filter(entry => entry?.id === option.id).length !== 1) {
    throw new Error('Ambiguous or invalid ACP model selector');
  }
  return option;
}

function offers(option: ModelSelector, model: string): boolean {
  return Array.isArray(option.options) && option.options.some(entry =>
    entry?.value === model || (Array.isArray(entry?.options) && entry.options.some(item => item?.value === model)));
}

function legacyCurrentModel(state: AcpModelState): string | undefined {
  const models = state.models;
  if (models === undefined) return undefined;
  if (!models || typeof models !== 'object' || Array.isArray(models)) {
    throw new Error('Invalid ACP legacy model state');
  }
  const { currentModelId, availableModels } = models;
  if (currentModelId !== undefined && (typeof currentModelId !== 'string' || !currentModelId.trim())) {
    throw new Error('Invalid ACP current model ID');
  }
  if (availableModels !== undefined && (!Array.isArray(availableModels) ||
    !availableModels.every(entry => typeof entry?.modelId === 'string' && entry.modelId.trim()) ||
    (currentModelId !== undefined && !availableModels.some(entry => entry.modelId === currentModelId)))) {
    throw new Error('Invalid or contradictory ACP model inventory');
  }
  return currentModelId;
}

/** This encoding belongs only to the pinned Codex adapter, not to ACP model IDs. */
function confirmsCodexComposite(state: AcpModelState, model: string): boolean {
  const selector = modelSelector(state, true);
  const legacy = legacyCurrentModel(state);
  const parts = typeof legacy === 'string' ? /^([^\[\]\s]+)\[([^\[\]\s]+)\]$/u.exec(legacy) : null;
  const efforts = state.configOptions?.filter(option => option?.id === 'reasoning_effort');
  const effort = efforts?.[0];
  const inventory = state.models?.availableModels;
  return Boolean(parts && parts[1] === model && selector?.id === 'model' &&
    selector.currentValue === model && exactChoices(selector, model) &&
    efforts?.length === 1 && effort?.type === 'select' && effort.currentValue === parts[2] &&
    exactChoices(effort, parts[2]) && Array.isArray(inventory) &&
    new Set(inventory.map(entry => entry.modelId)).size === inventory.length);
}

function exactChoices(selector: ModelSelector, current: string): boolean {
  if (!Array.isArray(selector.options)) return false;
  const values: string[] = [];
  for (const entry of selector.options) {
    if (!entry || (entry.value !== undefined && entry.options !== undefined)) return false;
    const choices = entry.options === undefined ? [entry] : entry.options;
    if (!Array.isArray(choices) || choices.length === 0) return false;
    for (const choice of choices) {
      if (typeof choice?.value !== 'string' || !choice.value || choice.value.trim() !== choice.value) return false;
      values.push(choice.value);
    }
  }
  return values.includes(current) && new Set(values).size === values.length;
}

/** Confirm the model selected by this ACP session before submitting managed work. */
export async function confirmAcpModel(runner: AcpRunner, sessionId: string, state: AcpModelState,
  model: string, modeChanged: boolean, signal: AbortSignal | undefined, budget: AcpHandshakeBudget, reviewedCodex = false): Promise<AcpModelObservation> {
  if (state.sessionId !== undefined && state.sessionId !== sessionId) {
    throw new Error('ACP returned model state for a different session');
  }
  const observation = (actual: AcpModelState, method: AcpModelObservation['confirmationMethod']): AcpModelObservation => ({
    requestedModel: model, reportedModel: legacyCurrentModel(actual) ?? modelSelector(actual, reviewedCodex)!.currentValue!,
    nativeSessionId: sessionId, confirmationMethod: method,
    adapter: reviewedCodex && confirmsCodexComposite(actual, model) ? 'reviewed-codex-composite' : 'acp-exact-model',
    confirmedAt: Date.now() / 1_000,
  });
  const selector = modelSelector(state, reviewedCodex);
  const legacy = legacyCurrentModel(state);
  // A composite snapshot must remain complete after mode/model changes. Never
  // splice its old inventory into a later selector-only acknowledgement.
  const composite = reviewedCodex && legacy !== model;
  if (composite && !modeChanged && confirmsCodexComposite(state, model)) return observation(state, 'session-state');
  if (!composite && !selector && !modeChanged && legacy === model) return observation(state, 'session-state');
  if (selector && offers(selector, model)) {
    if (!composite && !modeChanged && selector.currentValue === model && (legacy === undefined || legacy === model)) return observation(state, 'session-state');
    const updated = await acpHandshakeRequest<AcpModelState>(runner, 'session/set_config_option', {
      sessionId, configId: selector.id, value: model,
    }, signal, budget);
    const actual = modelSelector(updated ?? {}, reviewedCodex);
    const updatedLegacy = legacyCurrentModel(updated ?? {});
    if ((updated?.sessionId === undefined || updated.sessionId === sessionId) &&
      actual && actual.id === selector.id && actual.currentValue === model && offers(actual, model) &&
      ((composite || (reviewedCodex && updatedLegacy !== model))
        ? confirmsCodexComposite(updated, model)
        : (updatedLegacy === undefined || updatedLegacy === model))) return observation(updated, 'set-config-option');
  }
  throw new Error('ACP session did not confirm the required model');
}
