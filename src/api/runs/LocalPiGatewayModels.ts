import { createHash } from 'node:crypto';
import type { Model, Models } from '@earendil-works/pi-ai';
import type { AIConnectionInvocationConfig } from '../../agents/types';
import { normalizeVerifiedPodRoot } from '../ai-gateway/pod/PodBaseUrlResolver';
import { LOCAL_EXECUTION_PROOF_HEADER } from '../ai-gateway/auth/LocalExecutionProof';
import { loadPiSubpath } from '../ai-gateway/providers/PiRuntimeSupport';

export const LOCAL_PI_GATEWAY_PROVIDER = 'xpod';

/**
 * The local harness catalog contains Gateway model IDs. Only the request
 * transport sees the current invocation credential, including after a restart.
 */
export async function createLocalPiGatewayModels(options: {
  canonicalBaseUrl: string;
  runtimeBaseUrl: string;
  podIri: string;
  modelIds: readonly string[];
  resolveInvocation(signal: AbortSignal, sessionId?: string): Promise<AIConnectionInvocationConfig | undefined>;
  fetch?: typeof fetch;
}): Promise<Models> {
  const canonicalBase = gatewayBase(options.canonicalBaseUrl);
  const runtimeBase = gatewayBase(options.runtimeBaseUrl);
  const podIri = normalizeVerifiedPodRoot(options.podIri);
  const endpoint = `${runtimeBase}/chat/completions`;
  const [modelsSdk, completions] = await Promise.all([
    loadPiSubpath('models'),
    loadPiSubpath('api/openai-completions'),
  ]);
  const { createModels, createProvider, hasApi } = modelsSdk as typeof import('@earendil-works/pi-ai/models');
  const sdk = completions as typeof import('@earendil-works/pi-ai/api/openai-completions');
  const transport = options.fetch ?? globalThis.fetch;
  const requestFetch = (sessionId?: string): typeof fetch => async (input, init) => {
    const request = new Request(input, init);
    if (request.url !== endpoint || request.method !== 'POST') {
      throw new Error('Invalid local Pi Gateway request');
    }
    request.signal.throwIfAborted();
    let invocation: AIConnectionInvocationConfig | undefined;
    try {
      invocation = await options.resolveInvocation(request.signal, sessionId);
    } catch {
      request.signal.throwIfAborted();
      throw new Error('Local Pi Gateway access is unavailable');
    }
    request.signal.throwIfAborted();
    if (!invocation?.apiKey || invocation.baseUrl.replace(/\/+$/u, '') !== canonicalBase) {
      throw new Error('Local Pi Gateway access is unavailable');
    }
    const headers = new Headers({
      authorization: `Bearer ${invocation.apiKey}`,
      'x-xpod-pod-url': podIri,
      'content-type': 'application/json',
      accept: 'text/event-stream',
    });
    if (sessionId) {
      headers.set('x-opencode-session', sessionId);
      if (invocation.localExecutionProof) {
        headers.set(LOCAL_EXECUTION_PROOF_HEADER, invocation.localExecutionProof);
      }
    }
    return transport(request, { headers, redirect: 'error' });
  };

  const catalog = [...new Set(options.modelIds)].map((id): Model<'openai-completions'> => ({
    id, name: id,
    api: 'openai-completions',
    provider: LOCAL_PI_GATEWAY_PROVIDER,
    baseUrl: runtimeBase,
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 8_192,
    compat: { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: false },
  }));
  const models = createModels();
  // Pi's API client needs a key-shaped value to build the request. The real
  // credential is supplied by the exact Gateway transport at dispatch time.
  const clientKey = 'xpod-local-gateway';
  const transportOptions = (nativeSession?: string) => ({
    fetch: requestFetch(nativeSession && createHash('sha256').update(nativeSession).digest('base64url')),
    maxRetries: 0, apiKey: clientKey,
  });
  models.setProvider(createProvider({
    id: LOCAL_PI_GATEWAY_PROVIDER,
    models: catalog,
    auth: { apiKey: { name: 'Xpod Gateway', async resolve() { return { auth: { apiKey: clientKey } }; } } },
    api: {
      stream(model, context, options) {
        if (!hasApi(model, 'openai-completions')) throw new Error('Unsupported Xpod Gateway model');
        return sdk.stream(model, context, { ...options, ...transportOptions(options?.sessionId) });
      },
      streamSimple(model, context, options) {
        if (!hasApi(model, 'openai-completions')) throw new Error('Unsupported Xpod Gateway model');
        return sdk.streamSimple(model, context, { ...options, ...transportOptions(options?.sessionId) });
      },
    },
  }));
  return models;
}

function gatewayBase(value: string): string {
  const normalized = value.replace(/\/+$/u, '');
  const parsed = new URL(normalized);
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password ||
      parsed.hash || parsed.search || parsed.href !== normalized) {
    throw new Error('Invalid local Pi Gateway base URL');
  }
  return normalized;
}
