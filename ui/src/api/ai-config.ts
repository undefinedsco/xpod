export type AiConfigModelAssignment =
  | 'chatModel'
  | 'ocrModel'
  | 'readerModel'
  | 'embeddingModel'
  | 'indexerModel'
  | 'rerankerModel'
  | 'decisionModel';

export interface AiConfigPolicy {
  schemaVersion: '1.0';
  models: Partial<Record<AiConfigModelAssignment, string>>;
  documentProcessing: {
    ocrEnabled: boolean;
    automaticOcr: boolean;
    imageRecognition: boolean;
    pdfRecognition: boolean;
    tableRecognition: boolean;
    processingMode: 'auto' | 'on-demand';
    ocrFallbackOrder: Array<'ocr' | 'reader' | 'plain-text'>;
    readerPolicy: 'auto' | 'always' | 'disabled';
    readerPriority: 'structure-first' | 'speed-first';
    maxFileSizeMb: number;
    maxPages: number;
    failureFallback: 'plain-text' | 'skip';
  };
  searchIndexing: {
    ftsEnabled: boolean;
    vectorEnabled: boolean;
    progressiveIndexingEnabled: boolean;
    textBackend: 'auto' | 'fts5' | 'postgres-fts';
    vectorBackend: 'auto' | 'vec' | 'pgvector';
  };
  lifecycle: { automaticIndexing: boolean; refreshAfterSourceUpdate: boolean; removeAfterSourceDeletion: boolean };
  updatedAt?: string;
}

export type AiConfigPolicyPatch = {
  models?: Partial<Record<AiConfigModelAssignment, string | null>>;
  documentProcessing?: Partial<AiConfigPolicy['documentProcessing']>;
  searchIndexing?: Partial<AiConfigPolicy['searchIndexing']>;
  lifecycle?: Partial<AiConfigPolicy['lifecycle']>;
};

export interface AiConfigCapabilities {
  /** Deployment policy, projected from the same authority that validates assignments. */
  embeddingModels?: { restricted: boolean; allowed: Array<{ provider: string; model: string }> };
  textBackends: Array<'fts5' | 'postgres-fts'>;
  vectorBackends: Array<'vec' | 'pgvector'>;
  rebuildSupported: boolean;
  rebuildTargets?: AiConfigRebuildTarget[];
}

export type AiConfigRebuildTarget = 'fts' | 'vector' | 'all';
export interface AiConfigRebuildJob { id: string; target: AiConfigRebuildTarget; status: 'queued' | 'running' | 'succeeded' | 'failed'; createdAt: string; startedAt?: string; completedAt?: string; progress?: number; error?: string; retryAt?: string }
export interface AiConfigLifecycleSnapshot { configurationVersion?: string; pending: number; recent: AiConfigRebuildJob[]; automaticPending?: Array<{ reason: string; count: number }> }

export interface AiConfigResponse {
  config: AiConfigPolicy;
  capabilities: AiConfigCapabilities;
  lifecycle: AiConfigLifecycleSnapshot;
}

export async function fetchAiConfig(authenticatedFetch: typeof fetch): Promise<AiConfigResponse> {
  return readResponse(authenticatedFetch(currentOriginApiUrl('/api/ai/config'), {
    method: 'GET',
    credentials: 'include',
    headers: { accept: 'application/json' },
  }));
}

export async function updateAiConfig(
  authenticatedFetch: typeof fetch,
  patch: AiConfigPolicyPatch,
): Promise<AiConfigResponse> {
  return readResponse(authenticatedFetch(currentOriginApiUrl('/api/ai/config'), {
    method: 'PATCH',
    credentials: 'include',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify(patch),
  }));
}

export async function scheduleAiConfigRebuild(authenticatedFetch: typeof fetch, target: AiConfigRebuildTarget): Promise<AiConfigRebuildJob> {
  const response = await authenticatedFetch(currentOriginApiUrl('/api/ai/config/rebuild'), { method: 'POST', credentials: 'include', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify({ target }) });
  const payload = await response.json().catch(() => undefined) as { job?: AiConfigRebuildJob; error?: string } | undefined;
  if (!response.ok || !payload?.job) throw new Error(payload?.error ?? 'Index rebuild request failed');
  return payload.job;
}

export async function testAiConfigModel(
  authenticatedFetch: typeof fetch,
  model: { id: string; capabilities: string[] },
): Promise<void> {
  const decision = model.capabilities.some((capability) => capability.toLowerCase() === 'decision');
  const embedding = !decision && model.capabilities.some((capability) => capability.toLowerCase() === 'embedding');
  const path = decision ? '/v1/decisions' : embedding ? '/v1/embeddings' : '/v1/chat/completions';
  const body = decision
    ? {
        model: model.id,
        input: 'xpod readiness probe',
        questions: [{ id: 'ready', type: 'noul', instructions: 'Is this readiness probe valid?' }],
      }
    : embedding
      ? { model: model.id, input: 'xpod readiness probe' }
      : { model: model.id, messages: [{ role: 'user', content: 'Reply OK.' }], max_tokens: 1, stream: false };
  const response = await authenticatedFetch(currentOriginApiUrl(path), {
    method: 'POST',
    credentials: 'include',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => undefined) as { error?: string | { message?: string } } | undefined;
    const message = typeof payload?.error === 'string' ? payload.error : payload?.error?.message;
    throw new Error(message ?? 'Model readiness probe failed');
  }
  const result = await response.json().catch(() => undefined) as {
    error?: unknown;
    choices?: Array<{ message?: { content?: unknown } } | null>;
    data?: Array<{ embedding?: unknown } | null>;
    answers?: Array<{ answer?: unknown; probability?: unknown } | null>;
  } | null | undefined;
  const valid = decision
    ? Array.isArray(result?.answers) && result.answers.some(item =>
      typeof item?.answer === 'boolean' && typeof item?.probability === 'number' && Number.isFinite(item.probability))
    : embedding
      ? Array.isArray(result?.data) && result.data.some(item =>
        Array.isArray(item?.embedding) && item.embedding.length > 0 && item.embedding.every(Number.isFinite))
      : Array.isArray(result?.choices) && result.choices.some(item => {
        const content = item?.message?.content;
        return typeof content === 'string' && content.trim().length > 0;
      });
  if (!valid || result?.error) {
    throw new Error(decision
      ? 'Model probe returned no valid decision answer'
      : embedding
        ? 'Model probe returned no valid embedding'
        : 'Model probe returned no chat content');
  }
}

function currentOriginApiUrl(path: string): string {
  if (typeof window === 'undefined') {
    throw new Error('AI Config API requires the current browser origin');
  }
  return new URL(path, window.location.origin).toString();
}

async function readResponse(responsePromise: Promise<Response>): Promise<AiConfigResponse> {
  const response = await responsePromise;
  const payload = await response.json().catch(() => undefined) as (AiConfigResponse & { error?: string }) | undefined;
  if (!response.ok || !payload?.config || !payload.capabilities) {
    throw new Error(payload?.error ?? 'AI Config request failed');
  }
  return payload;
}
