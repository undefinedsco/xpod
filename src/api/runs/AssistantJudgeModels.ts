import { agentResource, normalizeAIConfigModelId } from '@undefineds.co/models';
import { JudgeModelError, type JudgeModels, type JudgeProblem } from './ApprovalJudge';
import type { AgentWorkerLogin } from './AgentWorkerPodAccess';

const ANSWER_TOKENS = 2_000;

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

/**
 * The models the owner already connected, asked through the Pod's own Gateway
 * with this device's login. Nothing is configured on the device: the assistant's
 * model comes first and every other chat model of the owner is a spare.
 */
export function createAssistantJudgeModels({ login, assistantModel, fetch: transport = globalThis.fetch }: AssistantJudgeModelsOptions): JudgeModels {
  const call = async (path: string, init: RequestInit): Promise<unknown> => {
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
  return {
    async list(signal) {
      const [ chosen, listed ] = await Promise.all([
        assistantModel(signal).catch(() => undefined),
        call('models', { signal }) as Promise<{ data?: Array<{ id?: unknown }> }>,
      ]);
      const ids = (listed.data ?? []).flatMap(({ id }) => typeof id === 'string' && id ? [ id ] : []);
      const own = chosen && ids.find(id => id === chosen);
      const ordered = [ ...new Set([ ...(own ? [ own ] : []), ...ids ]) ];
      if (ordered.length === 0) throw new JudgeModelError('unreachable');
      return ordered;
    },
    async ask(model, messages, signal) {
      const body = await call('chat/completions', {
        method: 'POST', signal, body: JSON.stringify({ model, messages, stream: false, temperature: 0, max_tokens: ANSWER_TOKENS }),
      }) as { choices?: Array<{ message?: { content?: unknown } }> };
      const content = body.choices?.[0]?.message?.content;
      if (typeof content !== 'string') throw new JudgeModelError('unusable-answer');
      return content;
    },
  };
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
