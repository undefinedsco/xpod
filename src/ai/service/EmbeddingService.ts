import type { AiCredential } from './types';

export interface EmbeddingBatchRequest {
  abortSignal?: AbortSignal;
  maxRetries?: number;
  maxParallelCalls?: number;
}

/**
 * Embedding 服务抽象基类
 */
export abstract class EmbeddingService {
  public abstract embed(
    text: string, credential: AiCredential, modelId: string, abortSignal?: AbortSignal,
  ): Promise<number[]>;
  public abstract embedBatch(
    texts: string[], credential: AiCredential, modelId: string, request?: EmbeddingBatchRequest,
  ): Promise<number[][]>;
}
