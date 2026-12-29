import { describe, expect, it } from 'vitest';
import { parseGatewayModelList } from '../../../src/api/ai-gateway/models/GatewayModelProjection';

describe('Gateway public model projection', () => {
  it('preserves declared metadata and strips arbitrary nested and top-level fields', () => {
    const models = parseGatewayModelList({ data: [{
      id: 'model', owned_by: 'upstream', display_name: ' Model ', context_window: 128_000,
      capabilities: { toolCalls: true, imageInput: false, embedding: false, audioTranscriptions: true, audioSpeech: false, fast: 'yes', secret: 'do-not-return' },
      protocols: ['chatCompletions', 'responses', 'anthropic', 'audioTranscriptions', 'audioSpeech', 'secret-protocol', 42],
      modalities: { input: ['text', 42], output: ['image'], secret: 'do-not-return' },
      custom: true, custom_capabilities: ['reasoning', 42], secret: 'do-not-return', metadata: { apiKey: 'do-not-return' },
    }] });
    expect(models).toEqual([{
      id: 'model', object: 'model', owned_by: 'upstream', display_name: 'Model', context_window: 128_000,
      capabilities: { toolCalls: true, imageInput: false, embedding: false, audioTranscriptions: true, audioSpeech: false },
      protocols: ['chatCompletions', 'responses', 'anthropic', 'audioTranscriptions', 'audioSpeech'],
      modalities: { input: ['text'], output: ['image'] }, custom: true, custom_capabilities: ['reasoning'],
    }]);
  });

  it('deduplicates model identities, binds platform ownership, and leaves absent or invalid capabilities unknown', () => {
    expect(parseGatewayModelList({ data: [null, [], {}, { id: ' x ', context_window: -1, capabilities: { toolCalls: 'true' } }, { id: 'x' }, { id: 'X' }] }, { ownerOverride: 'platform-undefineds' }))
      .toEqual([{ id: 'x', object: 'model', owned_by: 'platform-undefineds' }, { id: 'X', object: 'model', owned_by: 'platform-undefineds' }]);
    expect(parseGatewayModelList({ data: [{ id: 'x', context_window: Number.POSITIVE_INFINITY }] }, { fallbackOwner: 'cloud' }))
      .toEqual([{ id: 'x', object: 'model', owned_by: 'cloud' }]);
    expect(parseGatewayModelList({ error: 'not a model list' })).toEqual([]);
  });

  it('keeps separately owned models with the same raw id and ignores upstream route claims', () => {
    expect(parseGatewayModelList({ data: [
      { id: 'team/shared', owned_by: 'openai', display_name: 'First' },
      { id: 'team/shared', owned_by: 'deepseek', xpod_route_id: 'openai/team/shared' },
      { id: 'team/shared', owned_by: 'openai', display_name: 'Duplicate' },
    ] })).toEqual([
      { id: 'team/shared', owned_by: 'openai', object: 'model', display_name: 'First' },
      { id: 'team/shared', owned_by: 'deepseek', object: 'model' },
    ]);
  });

  it('projects whitelisted xpod_routing summary and strips arbitrary upstream routing keys', () => {
    const models = parseGatewayModelList({ data: [
      {
        id: 'whisper-small',
        owned_by: 'node:home-1',
        xpod_routing: {
          tier: 'tier1',
          online: true,
          health: 'healthy',
          latency_ms: 19,
          node_id: 'home-1',
          isolation_mode: 'external-http-sidecar',
          privateIp: '192.168.1.10',
        },
      },
      {
        id: 'bad-routing',
        owned_by: 'node:home-1',
        xpod_routing: { tier: 'tier99', online: 'yes' },
      },
    ] });
    expect(models).toEqual([
      {
        id: 'whisper-small',
        object: 'model',
        owned_by: 'node:home-1',
        xpod_routing: {
          tier: 'tier1',
          online: true,
          health: 'healthy',
          latency_ms: 19,
          node_id: 'home-1',
          isolation_mode: 'external-http-sidecar',
        },
      },
      {
        id: 'bad-routing',
        object: 'model',
        owned_by: 'node:home-1',
      },
    ]);
  });
});
