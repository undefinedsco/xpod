import { createOpenAI } from '@ai-sdk/openai';
import { embedMany, embed as embedSingle } from 'ai';
import { getLoggerFor } from 'global-logger-factory';
import { ProviderHttpTransport } from '../../api/service/provider-http-transport';
import { EmbeddingService, type EmbeddingBatchRequest } from './EmbeddingService';
import { EmbeddingModelPolicy } from './EmbeddingModelPolicy';
import type { ProviderRegistry } from './ProviderRegistry';
import type { AiCredential } from './types';

export interface EmbeddingServiceImplOptions {
  transport?: ProviderHttpTransport;
  /**
   * Deployment embedding policy. Every embedding call goes through this service,
   * so this is the hard boundary: Cloud never reaches a provider with an
   * embedding model — or an endpoint — its gateway catalog does not provide,
   * regardless of what the user's Pod contains.
   */
  policy?: EmbeddingModelPolicy;
}

export class EmbeddingServiceImpl extends EmbeddingService {
  protected readonly logger = getLoggerFor(this);
  private providerRegistry: ProviderRegistry;
  private readonly policy: EmbeddingModelPolicy;
  private readonly transport: ProviderHttpTransport;

  constructor(providerRegistry: ProviderRegistry, options: EmbeddingServiceImplOptions = {}) {
    super();
    this.providerRegistry = providerRegistry;
    this.policy = options.policy ?? EmbeddingModelPolicy.allowAll();
    this.transport = options.transport ?? new ProviderHttpTransport();
  }

  public override async embed(
    text: string, credential: AiCredential, modelId: string, abortSignal?: AbortSignal,
  ): Promise<number[]> {
    abortSignal?.throwIfAborted();
    this.policy.assertAllowed({ provider: credential.provider, model: modelId });
    const model = await this.createEmbeddingModel(credential, modelId);
    const result = await embedSingle({ model, value: text, ...(abortSignal ? { abortSignal } : {}) });
    return result.embedding;
  }

  public override async embedBatch(
    texts: string[], credential: AiCredential, modelId: string, request?: EmbeddingBatchRequest,
  ): Promise<number[][]> {
    request?.abortSignal?.throwIfAborted();
    if (texts.length === 0) return [];

    this.policy.assertAllowed({ provider: credential.provider, model: modelId });
    const model = await this.createEmbeddingModel(credential, modelId);
    const modelInfo = await this.providerRegistry.getEmbeddingModel(credential.provider, modelId);
    const maxBatchSize = modelInfo?.maxBatchSize;
    if (!maxBatchSize || texts.length <= maxBatchSize) {
      request?.abortSignal?.throwIfAborted();
      const result = await embedMany({ model, values: texts, ...request });
      return result.embeddings;
    }

    const embeddings: number[][] = [];
    for (let offset = 0; offset < texts.length; offset += maxBatchSize) {
      request?.abortSignal?.throwIfAborted();
      const batch = texts.slice(offset, offset + maxBatchSize);
      const result = await embedMany({ model, values: batch, ...request });
      embeddings.push(...result.embeddings);
    }
    return embeddings;
  }

  private async createEmbeddingModel(credential: AiCredential, modelName: string) {
    const provider = await this.providerRegistry.getProvider(credential.provider);
    const endpoint = this.policy.resolveEndpoint({
      provider: credential.provider,
      baseUrl: credential.baseUrl || provider?.baseUrl,
      proxyUrl: credential.proxyUrl || provider?.proxyUrl,
    });
    const baseUrl = endpoint.baseUrl;
    if (!baseUrl) {
      throw new Error(`No baseUrl found for provider: ${credential.provider}`);
    }
    if (endpoint.source === 'catalog' && credential.baseUrl && credential.baseUrl !== baseUrl) {
      this.logger.info(
        `Ignoring Pod-provided embedding endpoint for ${credential.provider}; this deployment provides ${baseUrl}`,
      );
    }

    const client = createOpenAI({
      apiKey: credential.apiKey,
      baseURL: baseUrl,
      fetch: (input, init) => {
        if (typeof input !== 'string' && !(input instanceof URL)) {
          throw new TypeError('Embedding transport requires an endpoint URL');
        }
        return this.transport.request({
          url: input.toString(),
          method: init?.method,
          headers: init?.headers,
          body: init?.body,
          signal: init?.signal ?? undefined,
          proxy: endpoint.proxyUrl,
          allowPrivateNetwork: endpoint.source === 'pod',
          redirect: 'error',
        });
      },
    });
    return client.embedding(modelName);
  }
}
