import { Parser } from 'n3';
import type { EmbeddingProviderFailureCategory } from '../../ai/service/EmbeddingProviderError';
import type { RdfVectorIndexingSkippedReason } from '../service/RdfSearchIndexingService';
import type { RdfTextSourceInput } from '../../storage/rdf/types';
import { retryAfterDelayMs } from '../../util/retry-after';

const LDP_CONTAINS = 'http://www.w3.org/ns/ldp#contains';
const RETRYABLE_POD_STATUS = new Set([ 408, 429, 500, 502, 503, 504 ]);
const RETRYABLE_POD_TRANSPORT_CODES = new Set([
  'BunFetchSocketClosed', 'ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'ETIMEDOUT',
  'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
]);

type Owner = { webId: string; podUrl: string };
export type PodSearchIndexRebuildPhase = 'fts' | 'vector';
export type IndexRebuildWaitReason =
  | 'embedding_connection_unavailable'
  | 'embedding_budget_unavailable'
  | 'automatic_vector_indexing_disabled'
  | 'source_owner_binding_unavailable'
  | 'source_task_authorization_unavailable'
  | 'source_temporarily_unavailable'
  | RdfVectorIndexingSkippedReason
  | EmbeddingProviderFailureCategory;

export class IndexRebuildDeferred extends Error {
  public constructor(
    public readonly reason: IndexRebuildWaitReason,
    public readonly checkpoint?: PodSearchIndexRebuildCheckpoint,
    public readonly retryAt?: number,
  ) {
    super(reason);
  }
}

export interface PodSearchIndexRebuildResult {
  scanned: number;
  indexed: number;
  skipped: number;
  failed: number;
}

export interface PodSearchIndexRebuildCheckpoint {
  /** Bounded discovery order. The first `scanned` resources are already processed. */
  resources: string[];
  result: PodSearchIndexRebuildResult;
}

export type PodSearchIndexRebuildStep = (
  id: string,
  run: () => Promise<PodSearchIndexRebuildCheckpoint>,
) => Promise<PodSearchIndexRebuildCheckpoint>;

export interface PodSearchIndexRebuilderOptions {
  trustedFetch: typeof fetch;
  indexTextSource?: (source: RdfTextSourceInput, text: string) => Promise<void>;
  indexVectorSource?: (source: RdfTextSourceInput, text: string) => Promise<void>;
  maxResources?: number;
  maxResourceBytes?: number;
  batchSize?: number;
}

export class PodSearchIndexRebuilder {
  private readonly maxResources: number;
  private readonly maxResourceBytes: number;
  private readonly batchSize: number;

  public constructor(private readonly options: PodSearchIndexRebuilderOptions) {
    this.maxResources = options.maxResources ?? 10_000;
    this.maxResourceBytes = options.maxResourceBytes ?? 16 * 1024 * 1024;
    this.batchSize = options.batchSize ?? 100;
    if (!Number.isSafeInteger(this.batchSize) || this.batchSize < 1) {
      throw new Error('Index rebuild batch size must be a positive integer');
    }
  }

  public async rebuildText(
    owner: Owner, step?: PodSearchIndexRebuildStep, resume?: PodSearchIndexRebuildCheckpoint,
  ): Promise<PodSearchIndexRebuildResult> {
    if (!this.options.indexTextSource) throw new Error('text_rebuild_unavailable');
    return this.rebuild(owner, 'fts', this.options.indexTextSource, step, resume);
  }

  public async rebuildVector(
    owner: Owner, step?: PodSearchIndexRebuildStep, resume?: PodSearchIndexRebuildCheckpoint,
  ): Promise<PodSearchIndexRebuildResult> {
    if (!this.options.indexVectorSource) throw new Error('vector_rebuild_unavailable');
    return this.rebuild(owner, 'vector', this.options.indexVectorSource, step, resume);
  }

  private async rebuild(
    owner: Owner,
    target: PodSearchIndexRebuildPhase,
    indexSource: (source: RdfTextSourceInput, text: string) => Promise<void>,
    step?: PodSearchIndexRebuildStep,
    resume?: PodSearchIndexRebuildCheckpoint,
  ): Promise<PodSearchIndexRebuildResult> {
    const root = normalizePodUrl(owner.podUrl);
    let checkpoint: PodSearchIndexRebuildCheckpoint = resume ?? {
      resources: [root], result: { scanned: 0, indexed: 0, skipped: 0, failed: 0 },
    };
    while (checkpoint.result.scanned < Math.min(checkpoint.resources.length, this.maxResources)) {
      const current = checkpoint;
      const run = () => this.scanBatch(root, current, indexSource);
      checkpoint = step ? await step(`index-${target}-${current.result.scanned}`, run) : await run();
      if (checkpoint.result.scanned <= current.result.scanned) {
        throw new Error('Index rebuild checkpoint did not advance');
      }
    }
    return checkpoint.result;
  }

  private async scanBatch(
    root: string,
    checkpoint: PodSearchIndexRebuildCheckpoint,
    indexSource: (source: RdfTextSourceInput, text: string) => Promise<void>,
  ): Promise<PodSearchIndexRebuildCheckpoint> {
    const resources = [...checkpoint.resources];
    const discovered = new Set(resources);
    const result = { ...checkpoint.result };
    const limit = Math.min(result.scanned + this.batchSize, this.maxResources);

    while (result.scanned < Math.min(resources.length, limit)) {
      const resource = resources[result.scanned];
      result.scanned += 1;
      try {
        const { response, text } = await this.readSource(resource);
        if (!response.ok) {
          result.failed += 1;
          continue;
        }
        if (text === undefined) {
          result.skipped += 1;
          continue;
        }
        const contentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? '';
        if (resource.endsWith('/')) {
          for (const child of containedResources(text, resource)) {
            if (resources.length >= this.maxResources) break;
            const url = URL.canParse(child) ? new URL(child) : undefined;
            if (url?.href.startsWith(root) && !url.search && !url.hash && !discovered.has(url.href)) {
              resources.push(url.href);
              discovered.add(url.href);
            }
          }
          result.skipped += 1;
          continue;
        }
        if (!isTextualContentType(contentType)) {
          result.skipped += 1;
          continue;
        }
        await indexSource({
          source: resource,
          workspace: root,
          contentType,
          sourceVersion: response.headers.get('etag') ?? undefined,
        }, text);
        result.indexed += 1;
      } catch (error) {
        if (error instanceof IndexRebuildDeferred) {
          result.scanned -= 1;
          throw new IndexRebuildDeferred(error.reason, { resources, result }, error.retryAt);
        }
        result.failed += 1;
      }
    }
    return { resources, result };
  }

  private async readSource(resource: string): Promise<{ response: Response; text?: string }> {
    try {
      const response = await this.options.trustedFetch(resource, {
        headers: { accept: resource.endsWith('/') ? 'text/turtle' : 'text/plain, text/markdown, text/turtle, application/ld+json;q=0.8' },
        redirect: 'error',
      });
      if (response.ok) return { response, text: await readBoundedText(response, this.maxResourceBytes) };
      await response.body?.cancel().catch(() => undefined);
      if (RETRYABLE_POD_STATUS.has(response.status)) {
        const now = Date.now();
        const delay = retryAfterDelayMs(response.headers.get('retry-after'), now);
        throw new IndexRebuildDeferred('source_temporarily_unavailable', undefined,
          delay === undefined ? undefined : now + delay);
      }
      return { response };
    } catch (error: unknown) {
      // Bun puts the transport code on the error; Node fetch wraps it in the cause.
      // Only classify failures while reading the Pod, before invoking the index writer.
      if (isRetryablePodTransportError(error) || (error instanceof Error && isRetryablePodTransportError(error.cause))) {
        throw new IndexRebuildDeferred('source_temporarily_unavailable');
      }
      throw error;
    }
  }
}

function isRetryablePodTransportError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error &&
    typeof error.code === 'string' && RETRYABLE_POD_TRANSPORT_CODES.has(error.code);
}

async function readBoundedText(response: Response, limit: number): Promise<string | undefined> {
  if (Number(response.headers.get('content-length') ?? 0) > limit) {
    await response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  const reader = response.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > limit) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

function containedResources(turtle: string, baseIRI: string): string[] {
  try {
    return new Parser({ baseIRI }).parse(turtle)
      .filter((quad) => quad.predicate.value === LDP_CONTAINS && quad.object.termType === 'NamedNode')
      .map((quad) => quad.object.value);
  } catch {
    return [];
  }
}

function normalizePodUrl(value: string): string {
  const url = new URL(value);
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  url.hash = '';
  url.search = '';
  return url.toString();
}

function isTextualContentType(value: string): boolean {
  return value.startsWith('text/') || value === 'application/ld+json' || value === 'application/json';
}
