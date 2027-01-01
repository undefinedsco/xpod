import { agentResource, normalizeAIConfigModelId } from '@undefineds.co/models';
import {
  JudgeModelError,
  type DecisionJudgeModels,
  type JudgeCandidate,
  type JudgeDecisionResponse,
  type JudgeMessage,
  type JudgeModels,
  type JudgeProblem,
} from './ApprovalJudge';
import type { GatewayProtocol } from '../ai-gateway/types';
import type { AgentWorkerLogin } from './AgentWorkerPodAccess';

const ANSWER_TOKENS = 2_000;
const BUILTIN_DECISION_MODEL_ID = 'linx-decision';
const BUILTIN_AUDIO_MODEL_IDS: ReadonlySet<string> = new Set(['linx-stt', 'linx-tts']);
const ASSISTANT_CHAT_PROTOCOLS: ReadonlySet<string> = new Set<GatewayProtocol>([
  'responses',
  'anthropic',
  'chatCompletions',
]);

/** The agent resource of the owner's assistant (LinX). Its name and model are the owner's to change. */
export function assistantAgentIri(podIri: string): string {
  return new URL('agents/__secretary__/', podIri).href;
}

export interface AssistantJudgeModelsOptions {
  login: Pick<AgentWorkerLogin, 'podIri' | 'readCredential'>;
  /** The model the owner chose for the assistant, read again for every request. */
  assistantModel(signal: AbortSignal): Promise<string | undefined>;
  fetch?: typeof fetch;
}

export interface DecisionJudgeModelsOptions extends AssistantJudgeModelsOptions {
  /** The explicit decision model the owner chose in Pod AI config (`decisionModel`), read again for every request. */
  decisionModel?(signal: AbortSignal): Promise<string | undefined>;
}

interface ListedGatewayModel {
  id: string;
  owned_by?: string;
  xpod_route_id?: string;
  protocols?: string[];
  capabilities?: { decision?: boolean };
  custom_capabilities?: string[];
}

function createGatewayCaller(login: Pick<AgentWorkerLogin, 'podIri' | 'readCredential'>, transport: typeof fetch) {
  return async (path: string, init: RequestInit): Promise<unknown> => {
    // Read for every call: a new login applies at once and the secret is never kept.
    const credential = login.readCredential();
    if (!credential) throw new JudgeModelError('sign-in');
    let response: Response;
    try {
      response = await transport(new URL(`/v1/${path}`, login.podIri).href, {
        ...init, redirect: 'error',
        headers: {
          'content-type': 'application/json', accept: 'application/json', 'x-xpod-pod-url': login.podIri,
          authorization: `Bearer sk-${Buffer.from(`${credential.clientId}:${credential.clientSecret}`).toString('base64')}`,
        },
      });
      if (response.ok) return await response.json();
    } catch {
      throw new JudgeModelError('unreachable');
    }
    await response.body?.cancel().catch(() => undefined);
    throw new JudgeModelError(problemOfStatus(response.status));
  };
}

function createChatAsk(call: (path: string, init: RequestInit) => Promise<unknown>) {
  return async (model: string, messages: readonly JudgeMessage[], signal: AbortSignal): Promise<string> => {
    const body = await call('chat/completions', {
      method: 'POST', signal, body: JSON.stringify({ model, messages, stream: false, temperature: 0, max_tokens: ANSWER_TOKENS }),
    }) as { choices?: Array<{ message?: { content?: unknown } }> };
    const content = body.choices?.[0]?.message?.content;
    if (typeof content !== 'string') throw new JudgeModelError('unusable-answer');
    return content;
  };
}

/**
 * The chat models the owner already connected, asked through the Pod's own Gateway
 * with this device's login. The assistant's model comes first and every other
 * chat-capable model of the owner is a spare. Decision-only models (including
 * `linx-decision`) are excluded so callers like `GroupAssistant` only ever see chat models.
 */
export function createAssistantJudgeModels({
  login,
  assistantModel,
  fetch: transport = globalThis.fetch,
}: AssistantJudgeModelsOptions): JudgeModels {
  const call = createGatewayCaller(login, transport);
  return {
    async list(signal) {
      const [ chosen, listed ] = await Promise.all([
        assistantModel(signal).catch(() => undefined),
        call('models', { signal }) as Promise<{ data?: Array<Record<string, unknown>> }>,
      ]);
      const ids = parseListedModels(listed.data).filter(isChatCapableForAssistant).map(({ id }) => id);
      const own = chosen && ids.find(id => id === chosen);
      const ordered = [ ...new Set([ ...(own ? [ own ] : []), ...ids ]) ];
      if (ordered.length === 0) throw new JudgeModelError('unreachable');
      return ordered;
    },
    ask: createChatAsk(call),
  };
}

/**
 * Resolves judge candidates through the Pod's own Gateway with this device's login.
 *
 * Strict priority order:
 * 1. Owner's explicit BYOK `decisionModel` (via `POST /v1/decisions`)
 * 2. Platform free default `linx-decision` (via `POST /v1/decisions`)
 * 3. Any other connected BYOK model advertising `decisions` protocol (via `POST /v1/decisions`)
 * 4. ONLY when zero real decision models exist AND the owner explicitly selected an
 *    assistant model -> fall back to `/v1/chat/completions` (`substitute: true`).
 *
 * Never substitutes an arbitrary or Flash generative model.
 */
export function createDecisionJudgeModels({
  login,
  decisionModel,
  assistantModel,
  fetch: transport = globalThis.fetch,
}: DecisionJudgeModelsOptions): DecisionJudgeModels {
  const call = createGatewayCaller(login, transport);
  return {
    async list(signal) {
      const [ chosenDecision, chosenAssistant, listed ] = await Promise.all([
        decisionModel ? decisionModel(signal).catch(() => undefined) : Promise.resolve(undefined),
        assistantModel(signal).catch(() => undefined),
        call('models', { signal }) as Promise<{ data?: Array<Record<string, unknown>> }>,
      ]);
      const models = parseListedModels(listed.data);
      const candidates: JudgeCandidate[] = [];
      const seen = new Set<string>();
      const push = (wireId: string, kind: JudgeCandidate['kind']): void => {
        if (!wireId || seen.has(wireId)) return;
        seen.add(wireId);
        candidates.push({ model: wireId, kind });
      };

      const decisionModels = models.filter(isDecisionCapable);

      // 1. Owner's explicit BYOK decisionModel.
      if (chosenDecision) {
        const matched = findListedModel(decisionModels, chosenDecision);
        if (matched) {
          push(wireIdOf(matched), 'decision');
        }
      }

      // 2. Platform free default linx-decision.
      const builtinDecision = decisionModels.find(isBuiltinDecisionModel);
      if (builtinDecision) {
        push(wireIdOf(builtinDecision), 'decision');
      }

      // 3. Any other connected BYOK model advertising decisions protocol.
      for (const entry of decisionModels) {
        if (!isBuiltinDecisionModel(entry)) {
          push(wireIdOf(entry), 'decision');
        }
      }

      // 4. Only when zero real decision models exist AND owner explicitly selected an assistant model.
      if (candidates.length === 0 && chosenAssistant) {
        const matchedAssistant = findListedModel(models, chosenAssistant);
        if (matchedAssistant) {
          push(wireIdOf(matchedAssistant), 'chat');
        }
      }

      if (candidates.length === 0) throw new JudgeModelError('unreachable');
      return candidates;
    },
    async decide(model, input, signal) {
      const body = await call('decisions', {
        method: 'POST',
        signal,
        body: JSON.stringify({ model, input: input.input, questions: input.questions }),
      }) as JudgeDecisionResponse;
      if (!body || !Array.isArray(body.answers) || body.answers.length === 0) {
        throw new JudgeModelError('unusable-answer');
      }
      return body;
    },
    ask: createChatAsk(call),
  };
}

function parseListedModels(raw: Array<Record<string, unknown>> | undefined): ListedGatewayModel[] {
  if (!Array.isArray(raw)) return [];
  const models: ListedGatewayModel[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : undefined;
    if (!id) continue;
    models.push({
      id,
      ...(typeof item.owned_by === 'string' ? { owned_by: item.owned_by } : {}),
      ...(typeof item.xpod_route_id === 'string' && item.xpod_route_id.trim()
        ? { xpod_route_id: item.xpod_route_id.trim() }
        : {}),
      ...(Array.isArray(item.protocols)
        ? { protocols: item.protocols.filter((value): value is string => typeof value === 'string') }
        : {}),
      ...(item.capabilities && typeof item.capabilities === 'object'
        ? { capabilities: item.capabilities as { decision?: boolean } }
        : {}),
      ...(Array.isArray(item.custom_capabilities)
        ? { custom_capabilities: item.custom_capabilities.filter((value): value is string => typeof value === 'string') }
        : {}),
    });
  }
  return models;
}

function isDecisionCapable(model: ListedGatewayModel): boolean {
  if (model.protocols?.includes('decisions')) return true;
  if (model.capabilities?.decision === true) return true;
  if (model.custom_capabilities?.some((cap) => cap.trim().toLowerCase() === 'decision')) return true;
  return false;
}

function isBuiltinDecisionModel(model: ListedGatewayModel): boolean {
  return model.owned_by === 'xpod-builtin'
    && (model.id === BUILTIN_DECISION_MODEL_ID || model.id === `xpod-builtin/${BUILTIN_DECISION_MODEL_ID}`);
}

function isBuiltinAudioModel(model: ListedGatewayModel): boolean {
  if (model.owned_by !== 'xpod-builtin') return false;
  const bare = model.id.startsWith('xpod-builtin/') ? model.id.slice('xpod-builtin/'.length) : model.id;
  return BUILTIN_AUDIO_MODEL_IDS.has(bare);
}

function isChatCapableForAssistant(model: ListedGatewayModel): boolean {
  if (isBuiltinDecisionModel(model) || isBuiltinAudioModel(model)) return false;
  if (Array.isArray(model.protocols) && model.protocols.length > 0) {
    return model.protocols.some((p) => ASSISTANT_CHAT_PROTOCOLS.has(p));
  }
  return true;
}

function findListedModel(models: readonly ListedGatewayModel[], target: string): ListedGatewayModel | undefined {
  const normalized = normalizeAIConfigModelId(target) || target.trim();
  return models.find((entry) =>
    entry.id === target
    || entry.id === normalized
    || entry.xpod_route_id === target
    || entry.xpod_route_id === normalized);
}

function wireIdOf(model: ListedGatewayModel): string {
  return model.xpod_route_id || model.id;
}

function problemOfStatus(status: number): JudgeProblem {
  if (status === 401 || status === 403) return 'sign-in';
  if (status === 402 || status === 429) return 'quota';
  return 'unreachable';
}

/** The model named by the assistant's agent row, as the Gateway lists it. */
export function assistantModelOf(row: Partial<Pick<typeof agentResource.$inferSelect, 'model'>> | null | undefined): string | undefined {
  return typeof row?.model === 'string' && row.model.trim() ? normalizeAIConfigModelId(row.model) || undefined : undefined;
}
