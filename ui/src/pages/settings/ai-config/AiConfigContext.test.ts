import { describe, expect, test } from 'bun:test';
import { aiModelResource } from '@undefineds.co/models';
import { aiConfigModelRef } from '@undefineds.co/models/ai-config';
import {
  aiConfigModelProbe,
  aiConfigRouteFacts,
  confirmedModelRoute,
  mergeModelCatalog,
  modelsForAssignment,
  toAiConfigModelOptions,
  type AiConfigModelOption,
} from './AiConfigContext';

const POD_URL = 'https://storage.example/alice/';
const canonicalRef = (provider: string, model: string) => aiModelResource.buildIri(POD_URL, { id: aiModelResource.parseRef(aiConfigModelRef(provider, model))!.resourceId });

describe('AI Config model options', () => {
  test('derives class capabilities when discovery supplies only the model class', () => {
    const options = toAiConfigModelOptions([{ id: 'embedding', provider: 'example', modelType: 'embedding' }, { id: 'reader', provider: 'example', modelType: 'document_understanding' }, { id: 'declared-chat', provider: 'example', modelType: 'chat' }, { id: 'unknown-chat-name', provider: 'example' }], POD_URL);
    expect(options[0].capabilities).toEqual(['embedding']);
    expect(options[1].capabilities).toEqual(['document_understanding']);
    expect(options[2].capabilities).toEqual(['chat']);
    expect(options[3].capabilities).toEqual([]);
    expect(modelsForAssignment(options, 'chatModel').map(option => option.id)).toEqual(['declared-chat']);
  });
  test('reuses AI Connections models while persisting canonical Pod model references', () => {
    expect(toAiConfigModelOptions([
      { id: 'text-embedding-3-small', provider: 'openai', displayName: 'Embedding Small', capabilities: ['embedding'] },
      { id: 'qwen3-vl-plus', provider: 'bailian', capabilities: ['chat', 'vision', 'ocr', 'document-understanding'] },
    ], POD_URL)).toEqual([
      // The reference shape belongs to the models package, so the expectation is derived from it
      // instead of being a second copy that drifts (audit N19).
      { id: 'text-embedding-3-small', displayName: 'Embedding Small', owner: 'openai', ref: canonicalRef('openai', 'text-embedding-3-small'), capabilities: ['embedding'] },
      { id: 'qwen3-vl-plus', displayName: undefined, owner: 'bailian', ref: canonicalRef('bailian', 'qwen3-vl-plus'), capabilities: ['chat', 'vision', 'ocr', 'document-understanding'] },
    ]);
  });

  test('offers an embedding model the Pod catalog holds even when routing publishes it not', () => {
    // 只选了聊天模型的账号，路由投影里没有向量模型；Pod 目录里有。embedding
    // 角色必须能看到它，否则这个 Pod 会因为“没选过向量模型”而丢掉索引能力。
    const options = toAiConfigModelOptions(mergeModelCatalog([
      { id: 'openai.ttl#gpt-5', provider: 'openai', displayName: 'GPT-5', modelType: 'chat' },
      { id: 'openai.ttl#text-embedding-3-small', provider: 'openai', modelType: 'embedding', capabilities: ['embedding'] },
    ], [
      { id: 'gpt-5', provider: 'openai', displayName: 'GPT-5', capabilities: ['chat', 'tool_call', 'reasoning'] },
    ]), POD_URL);

    expect(options.map((option) => option.id)).toEqual(['gpt-5', 'text-embedding-3-small']);
    expect(modelsForAssignment(options, 'embeddingModel').map((option) => option.id))
      .toEqual(['text-embedding-3-small']);
    // 同一模型的两种来源折成一条：投影的能力标记与 Pod 的类型都在。
    expect(options[0]?.capabilities).toEqual(['chat', 'tool_call', 'reasoning']);
    expect(options[0]?.ref.endsWith('providers/openai.ttl#gpt-5')).toBe(true);
  });

  test('filters role choices by capability without treating OCR as a model class', () => {
    const options = toAiConfigModelOptions([
      { id: 'qwen3-vl-plus', provider: 'bailian', capabilities: ['chat', 'vision', 'ocr', 'document-understanding'] },
      { id: 'text-embedding-v4', provider: 'bailian', capabilities: ['embedding'] },
      { id: 'indexer-v1', provider: 'bailian', capabilities: ['indexing'] },
    ], POD_URL);
    expect(modelsForAssignment(options, 'ocrModel').map((item) => item.id)).toEqual(['qwen3-vl-plus']);
    expect(modelsForAssignment(options, 'readerModel').map((item) => item.id)).toEqual(['qwen3-vl-plus']);
    expect(modelsForAssignment(options, 'embeddingModel').map((item) => item.id)).toEqual(['text-embedding-v4']);
    expect(modelsForAssignment(options, 'indexerModel').map((item) => item.id)).toEqual(['indexer-v1']);
  });
});

describe('AI Config purpose probe identity', () => {
  const option = (overrides: Partial<AiConfigModelOption> = {}): AiConfigModelOption => ({
    id: 'team/shared',
    owner: 'deepseek',
    ref: '/settings/providers/deepseek.ttl#team%2Fshared',
    capabilities: ['chat'],
    ...overrides,
  });

  test('carries a confirmed route into the option without changing the saved exact reference', () => {
    const resourceId = 'deepseek-official-subscription.ttl#team%2Fshared';
    const [routed] = toAiConfigModelOptions([
      { id: 'team/shared', provider: 'deepseek', resourceId, routeId: 'deepseek/team/shared', capabilities: ['chat'] },
    ], POD_URL);
    expect(routed).toEqual({
      id: 'team/shared',
      displayName: undefined,
      owner: 'deepseek',
      ref: aiModelResource.buildIri(POD_URL, { id: resourceId }),
      capabilities: ['chat'],
      routeId: 'deepseek/team/shared',
    });
  });

  test('keeps other assignments when a supplied model reference is out of scope', () => {
    const result = toAiConfigModelOptions([
      { id: 'wrong', provider: 'openai', resourceId: 'https://other.example/other/settings/providers/openai.ttl#wrong' },
      { id: 'legacy', provider: 'deepseek' },
    ], POD_URL);
    expect(result.map(row => row.ref)).toEqual([canonicalRef('deepseek', 'legacy')]);
  });

  test('sends the chosen owner route when two providers publish the same id', () => {
    const models = [
      option({ routeId: 'deepseek/team/shared' }),
      option({ owner: 'kimi', ref: '/settings/providers/kimi.ttl#team%2Fshared', routeId: 'kimi/team/shared' }),
    ];
    const routeFacts = aiConfigRouteFacts(models);
    expect(aiConfigModelProbe(models[0]!, routeFacts)).toEqual({
      id: 'deepseek/team/shared',
      capabilities: ['chat'],
    });
    expect(aiConfigModelProbe(models[1]!, routeFacts)).toEqual({
      id: 'kimi/team/shared',
      capabilities: ['chat'],
    });
  });

  test('never borrows a sibling owner route and keeps the old raw-id behaviour when unqualified', () => {
    const sole = [option()];
    expect(aiConfigModelProbe(sole[0]!, aiConfigRouteFacts(sole))).toEqual({ id: 'team/shared', capabilities: ['chat'] });

    // A sibling owns the qualifier; this owner has none, so its raw id is the
    // only address that keeps the old (single-publisher) behaviour.
    const siblingOnly = [
      option(),
      option({ owner: 'kimi', ref: '/settings/providers/kimi.ttl#team%2Fshared', routeId: 'kimi/team/shared' }),
    ];
    expect(aiConfigModelProbe(siblingOnly[0]!, aiConfigRouteFacts(siblingOnly))).toBeUndefined();
    expect(confirmedModelRoute({ id: 'team/shared', owner: 'deepseek' }, aiConfigRouteFacts(siblingOnly))).toBeUndefined();
  });

  test('refuses a raw id known to be ambiguous instead of probing the wrong owner', () => {
    // Both owners publish the bare id and neither received a qualifier: no
    // successful probe can prove which owner answered.
    const shared = [
      option(),
      option({ owner: 'kimi', ref: '/settings/providers/kimi.ttl#team%2Fshared' }),
    ];
    expect(aiConfigModelProbe(shared[0]!, aiConfigRouteFacts(shared))).toBeUndefined();
    expect(aiConfigModelProbe(shared[1]!, aiConfigRouteFacts(shared))).toBeUndefined();

    // The deployment directory alone is enough evidence: the row is not an
    // assignment option, but its presence makes the bare id ambiguous.
    const catalog = aiConfigRouteFacts([option()], [{ id: 'team/shared', provider: 'xpod-builtin' }]);
    expect(aiConfigModelProbe(option(), catalog)).toBeUndefined();
  });

  test('drops a contested route for the same owner and model instead of guessing one', () => {
    const merged = mergeModelCatalog(
      [{ id: 'team/shared', provider: 'deepseek', capabilities: ['chat'] }],
      [
        { id: 'team/shared', provider: 'deepseek', routeId: 'deepseek/one' },
        { id: 'team/shared', provider: 'deepseek', routeId: 'deepseek/two' },
        { id: 'team/shared', provider: 'deepseek', routeId: 'deepseek/one' },
      ],
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]?.id).toBe('team/shared');
    expect(merged[0]?.routeId).toBeUndefined();
  });

  test('takes route ids from the Gateway and exact resource keys from the Pod', () => {
    const agreed = mergeModelCatalog(
      [{ id: 'team/shared', provider: 'deepseek', resourceId: 'deepseek-offering.ttl#team%2Fshared', routeId: 'pod-claimed' }],
      [{ id: 'team/shared', provider: 'deepseek', resourceId: 'wrong.ttl#team%2Fshared', routeId: 'deepseek/team/shared', capabilities: ['chat'] }],
    );
    expect(agreed[0]?.routeId).toBe('deepseek/team/shared');
    expect(agreed[0]?.resourceId).toBe('deepseek-offering.ttl#team%2Fshared');

    const plain = mergeModelCatalog(
      [{ id: 'plain', provider: 'openai', routeId: 'pod-claimed' }],
      [{ id: 'plain', provider: 'openai', resourceId: 'wrong.ttl#plain', capabilities: ['chat'] }],
    );
    expect(plain[0]?.routeId).toBeUndefined();
    expect('routeId' in plain[0]!).toBe(false);
    expect(plain[0]?.resourceId).toBeUndefined();
  });
});
