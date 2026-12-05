import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';

import { EmbeddingServiceImpl } from '../../src/ai/service/EmbeddingServiceImpl';
import type { ProviderRegistry } from '../../src/ai/service/ProviderRegistry';
import { RdfSearchIndexingService } from '../../src/api/service/RdfSearchIndexingService';

const openServers: Server[] = [];

afterEach(async () => {
  await Promise.all(openServers.splice(0).map(server => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  })));
});

interface UpstreamResponse {
  status: number;
  code?: string;
  type?: string;
  message: string;
  retryAfter?: string;
  retryAfterMs?: string;
  location?: string;
}

/** Real installed AI SDK against a loopback OpenAI-compatible embeddings endpoint. */
async function serve(response: UpstreamResponse, calls: { value: number }): Promise<string> {
  const server = createServer((request, reply) => {
    calls.value += 1;
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      let payload: { model?: string };
      try {
        payload = JSON.parse(body);
      } catch {
        reply.writeHead(400).end();
        return;
      }
      if (request.url !== '/v1/embeddings' || payload?.model !== 'text-embedding-3-small') {
        reply.writeHead(400).end();
        return;
      }
      reply.writeHead(response.status, {
        'content-type': 'application/json',
        ...(response.retryAfter ? { 'retry-after': response.retryAfter } : {}),
        ...(response.retryAfterMs ? { 'retry-after-ms': response.retryAfterMs } : {}),
        ...(response.location ? { location: response.location } : {}),
      });
      reply.end(JSON.stringify({
        error: {
          message: response.message,
          ...(response.type ? { type: response.type } : {}),
          ...(response.code ? { code: response.code } : {}),
        },
      }));
    });
  });
  openServers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address() as { port: number };
  return `http://127.0.0.1:${address.port}/v1`;
}

function registry(): ProviderRegistry {
  return {
    async listProviders() { return []; },
    async getProvider() { return null; },
    async getEmbeddingModel() { return { id: 'text-embedding-3-small', dimension: 3 }; },
    async getModelDimension() { return 3; },
  };
}

async function index(baseUrl: string) {
  const indexing = new RdfSearchIndexingService({
    embeddingService: new EmbeddingServiceImpl(registry()),
    rdfEngine: { async indexVectorSource() { throw new Error('must not write without embeddings'); } },
  });
  return indexing.indexVectorSource({
    source: {
      source: 'https://pod.example/alice/notes.txt',
      workspace: 'https://pod.example/alice/',
      contentType: 'text/plain',
    },
    text: 'Fixture index text.',
    embeddingConfig: {
      providerId: 'openai',
      embeddingModel: 'text-embedding-3-small',
      baseUrl,
      apiKey: 'fixture-only-embedding',
      credentialId: 'fixture-credential',
    },
    embeddingRequest: { maxRetries: 0, maxParallelCalls: 1 },
  });
}

describe('embedding quota classification with the installed AI SDK', () => {
  it.each([
    'insufficient_quota',
    'billing_hard_limit_reached',
    'credit_balance_exhausted',
    'organization_spend_limit_exceeded',
    'project_spend_limit_exceeded',
    'organization_usage_limit_exceeded',
  ])('queues a real 429 %s response as embedding_quota_exhausted', async (code) => {
    const calls = { value: 0 };
    const baseUrl = await serve({ status: 429, code, message: 'fixture billing failure' }, calls);

    await expect(index(baseUrl)).resolves.toMatchObject({
      status: 'retryable',
      reason: 'embedding_quota_exhausted',
    });
    // The SDK must not retry; the caller-owned attempt budget stays authoritative.
    expect(calls.value).toBe(1);
  });

  it('keeps a real temporary 429 and its Retry-After as embedding_rate_limited', async () => {
    const calls = { value: 0 };
    const baseUrl = await serve({
      status: 429,
      code: 'slow_down',
      message: 'fixture temporary rate limit',
      retryAfter: '90',
    }, calls);
    const started = Date.now();

    const result = await index(baseUrl);

    expect(result).toMatchObject({ status: 'retryable', reason: 'embedding_rate_limited' });
    expect(result.status === 'retryable' ? result.retryAt : undefined).toBeGreaterThanOrEqual(started + 90_000);
    expect(calls.value).toBe(1);
  });

  it('uses an explicit quota type when the code only describes a generic throttle', async () => {
    const calls = { value: 0 };
    const baseUrl = await serve({
      status: 429,
      code: 'rate_limit_exceeded',
      type: 'insufficient_quota',
      message: 'fixture limit',
    }, calls);

    await expect(index(baseUrl)).resolves.toMatchObject({
      status: 'retryable', reason: 'embedding_quota_exhausted',
    });
    expect(calls.value).toBe(1);
  });

  it('uses the millisecond hint ahead of Retry-After when scheduling index retry', async () => {
    const calls = { value: 0 };
    const baseUrl = await serve({
      status: 429,
      code: 'slow_down',
      message: 'fixture temporary rate limit',
      retryAfter: '60',
      retryAfterMs: '17001',
    }, calls);
    const started = Date.now();

    const result = await index(baseUrl);

    expect(result).toMatchObject({ status: 'retryable', reason: 'embedding_rate_limited' });
    const retryAt = result.status === 'retryable' ? result.retryAt : undefined;
    expect(retryAt).toBeGreaterThanOrEqual(started + 18_000);
    expect(retryAt).toBeLessThanOrEqual(Date.now() + 18_000);
    expect(calls.value).toBe(1);
  });

  it('does not follow an embedding endpoint redirect', async () => {
    const redirected = { value: 0 };
    const target = await serve({ status: 503, message: 'unused endpoint' }, redirected);
    const calls = { value: 0 };
    const baseUrl = await serve({
      status: 307, message: 'fixture redirect', location: `${target}/embeddings`,
    }, calls);

    await expect(index(baseUrl)).resolves.toMatchObject({ status: 'retryable' });
    expect(calls.value).toBe(1);
    expect(redirected.value).toBe(0);
  });

  it('keeps a real message-only quota mention as embedding_rate_limited', async () => {
    const calls = { value: 0 };
    const baseUrl = await serve({
      status: 429,
      message: 'insufficient_quota credit_balance_exhausted',
    }, calls);

    await expect(index(baseUrl)).resolves.toMatchObject({
      status: 'retryable',
      reason: 'embedding_rate_limited',
    });
    expect(calls.value).toBe(1);
  });
});
