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

function modelSelector(state: AcpModelState): ModelSelector | undefined {
  if (state.configOptions === undefined) return undefined;
  if (!Array.isArray(state.configOptions)) throw new Error('Invalid ACP configuration state');
  const models = state.configOptions.filter(option => option?.category === 'model');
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

/** Confirm the model selected by this ACP session before submitting managed work. */
export async function confirmAcpModel(runner: AcpRunner, sessionId: string, state: AcpModelState,
  model: string, modeChanged: boolean, signal: AbortSignal | undefined, budget: AcpHandshakeBudget): Promise<void> {
  if (state.sessionId !== undefined && state.sessionId !== sessionId) {
    throw new Error('ACP returned model state for a different session');
  }
  const selector = modelSelector(state);
  const legacy = legacyCurrentModel(state);
  if (!selector && !modeChanged && legacy === model) return;
  if (selector && offers(selector, model)) {
    if (!modeChanged && selector.currentValue === model && (legacy === undefined || legacy === model)) return;
    const updated = await acpHandshakeRequest<AcpModelState>(runner, 'session/set_config_option', {
      sessionId, configId: selector.id, value: model,
    }, signal, budget);
    const actual = modelSelector(updated ?? {});
    const updatedLegacy = legacyCurrentModel(updated ?? {});
    if ((updated?.sessionId === undefined || updated.sessionId === sessionId) &&
      actual && actual.id === selector.id && actual.currentValue === model && offers(actual, model) &&
      (updatedLegacy === undefined || updatedLegacy === model)) return;
  }
  throw new Error('ACP session did not confirm the required model');
}
