import { describe, expect, it } from 'vitest';
import {
  buildDecisionEndpointUrl,
  deriveDecisionWireFormat,
  MAX_DECISION_QUESTIONS,
  parseDecisionRequest,
  parseDecisionUpstreamResponse,
  serializeDecisionResponse,
  serializeDecisionUpstreamBody,
} from '../../../src/api/ai-gateway/decisions';

describe('DecisionsWireAdapter', () => {
  it('auto-derives systemone vs decisions wire format from the upstream URL path', () => {
    expect(deriveDecisionWireFormat('https://dashscope.aliyuncs.com/compatible-mode/v1/systemone')).toBe('systemone');
    expect(deriveDecisionWireFormat('https://jev.example/v1/systemone/')).toBe('systemone');
    expect(deriveDecisionWireFormat('https://api.openai.com/v1/decisions')).toBe('decisions');
    expect(deriveDecisionWireFormat('https://openrouter.ai/api/v1')).toBe('decisions');
    expect(deriveDecisionWireFormat('https://example.test/v1/decisions', 'systemone')).toBe('systemone');
  });

  it('builds endpoint URLs without duplicating /decisions or /systemone', () => {
    expect(buildDecisionEndpointUrl('https://dashscope.aliyuncs.com/compatible-mode/v1', 'systemone'))
      .toBe('https://dashscope.aliyuncs.com/compatible-mode/v1/systemone');
    expect(buildDecisionEndpointUrl('https://dashscope.aliyuncs.com/compatible-mode/v1/systemone', 'systemone'))
      .toBe('https://dashscope.aliyuncs.com/compatible-mode/v1/systemone');
    expect(buildDecisionEndpointUrl('https://api.openai.com/v1', 'decisions'))
      .toBe('https://api.openai.com/v1/decisions');
    expect(buildDecisionEndpointUrl('https://api.openai.com/v1/decisions/', 'decisions'))
      .toBe('https://api.openai.com/v1/decisions');
    expect(buildDecisionEndpointUrl('https://dashscope.aliyuncs.com/compatible-mode/v1/SYSTEMONE/', 'systemone'))
      .toBe('https://dashscope.aliyuncs.com/compatible-mode/v1/SYSTEMONE');
    expect(buildDecisionEndpointUrl('https://api.openai.com/v1/DECISIONS/', 'decisions'))
      .toBe('https://api.openai.com/v1/DECISIONS');
  });

  /** The example of the OpenAI and LiteLLM documentation: https://docs.litellm.ai/docs/decisions */
  const openAiRequest = {
    model: 'luna',
    input: [ { type: 'message', role: 'user', content: [ { type: 'input_text', text: 'I was charged twice and want a refund today.' } ] } ],
    questions: [
      { type: 'predicate', name: 'is_refund_request', instructions: 'Is the customer asking for a refund?' },
      { type: 'choice', name: 'needs_human', instructions: 'Should a human agent take over?',
        choices: [ { value: true, description: 'billing dispute that needs a person' }, { value: false } ] },
      { type: 'score', name: 'frustration', instructions: 'How frustrated is the customer?',
        levels: [ { label: 'calm' }, { label: 'mildly annoyed' }, { label: 'angry', description: 'uses hostile language' } ] },
    ],
  };
  const openAiAnswers = [
    { type: 'predicate', name: 'is_refund_request', probability: 1 },
    { type: 'choice', name: 'needs_human', choice: true, confidence: 0.98,
      probabilities: [ { value: true, probability: 0.99 }, { value: false, probability: 0.01 } ] },
    { type: 'score', name: 'frustration', score: 0.74, confidence: 0.61,
      probabilities: [ { value: 0, label: 'calm', probability: 0.26 }, { value: 1, label: 'mildly annoyed', probability: 0.74 }, { value: 2, label: 'angry', probability: 0 } ] },
  ];

  it('passes an OpenAI request and its answers through unchanged', () => {
    const request = parseDecisionRequest(openAiRequest);
    expect(serializeDecisionUpstreamBody(request, 'decisions', 'gpt-6-luna')).toEqual({ ...openAiRequest, model: 'gpt-6-luna' });
    const response = parseDecisionUpstreamResponse({
      model: 'gpt-6-luna', answers: openAiAnswers, usage: { input_tokens: 401, output_tokens: 0, total_tokens: 401 },
    }, request, { model: 'luna', responseId: 'dec_1' });
    expect(serializeDecisionResponse(response)).toEqual({
      id: 'dec_1', model: 'luna', answers: openAiAnswers, usage: { input_tokens: 401, output_tokens: 0, total_tokens: 401 },
    });
  });

  it('asks a System One model the same and answers in the OpenAI format', () => {
    const request = parseDecisionRequest(openAiRequest);
    expect(serializeDecisionUpstreamBody(request, 'systemone', 'decision-model')).toEqual({
      model: 'decision-model',
      state: 'I was charged twice and want a refund today.',
      questions: {
        is_refund_request: { type: 'noul', instructions: 'Is the customer asking for a refund?' },
        needs_human: { type: 'choice', instructions: 'Should a human agent take over?', criteria: { true: 'billing dispute that needs a person', false: 'false' } },
        frustration: { type: 'score', instructions: 'How frustrated is the customer?', criteria: [ 'calm', 'mildly annoyed', 'angry: uses hostile language' ] },
      },
    });
    const response = parseDecisionUpstreamResponse({
      model: 'jev-1.13.0',
      answers: {
        is_refund_request: { type: 'noul', noul: 1 },
        needs_human: { type: 'choice', choice: 'true', confidence: 0.98, probabilities: { true: 0.99, false: 0.01 } },
        frustration: { type: 'score', score: 0.74, confidence: 0.61, legend: { 0: 'calm', 1: 'mildly annoyed', 2: 'angry' }, probabilities: { 0: 0.26, 1: 0.74, 2: 0 } },
      },
      usage: { input_tokens: 391, output_tokens: 67 },
    }, request);
    expect(serializeDecisionResponse(response)).toMatchObject({ answers: openAiAnswers, usage: { input_tokens: 391, output_tokens: 67, total_tokens: 458 } });
  });

  it('sends structured evidence and what yes and no mean in the form each format has for them', () => {
    const request = {
      model: 'm', input: { goal: 'ship' },
      questions: [ { id: 'ask', type: 'predicate' as const, instructions: 'Ask the owner?', criteria: { yes: 'They should decide.', no: 'Go on.' } } ],
    };
    expect(serializeDecisionUpstreamBody(request, 'decisions')).toEqual({
      model: 'm', input: '{"goal":"ship"}',
      questions: [ { type: 'predicate', name: 'ask', instructions: 'Ask the owner?\nYes: They should decide.\nNo: Go on.' } ],
    });
    expect(serializeDecisionUpstreamBody(request, 'systemone')).toEqual({
      model: 'm', state: { goal: 'ship' },
      questions: { ask: { type: 'noul', instructions: 'Ask the owner?', criteria: { true: 'They should decide.', false: 'Go on.' } } },
    });
  });

  it('finds the answer of a question without a name by its position, and passes a refusal on', () => {
    const request = parseDecisionRequest({ model: 'm', input: 'x', questions: [
      { type: 'predicate', instructions: 'a?' }, { type: 'predicate', instructions: 'b?' },
    ] });
    const { answers } = parseDecisionUpstreamResponse({ answers: [ { type: 'refusal' }, { type: 'predicate', probability: 0.2 } ] }, request);
    expect(answers).toEqual([ { id: 'question_1', type: 'refusal' }, { id: 'question_2', type: 'predicate', probability: 0.2 } ]);
  });

  it('refuses images for a model that reads text only', () => {
    const request = parseDecisionRequest({ ...openAiRequest, input: [ { type: 'message', role: 'user', content: [ { type: 'input_image', image_url: 'https://x.example/a.png' } ] } ] });
    expect(() => serializeDecisionUpstreamBody(request, 'systemone')).toThrow('text input only');
  });

  it('rejects invalid requests with 400 invalid_request', () => {
    const ok = { type: 'predicate', name: 'q', instructions: 'ok?' };
    for (const payload of [
      null,
      { input: 'x', questions: [ ok ] },
      { model: 'm', questions: [ ok ] },
      { model: 'm', input: '   ', questions: [ ok ] },
      { model: 'm', input: { any: 'object' }, questions: [ ok ] },
      { model: 'm', input: 'x', questions: [] },
      { model: 'm', input: 'x', questions: Array.from({ length: MAX_DECISION_QUESTIONS + 1 }, (_, i) => ({ ...ok, name: `q${i}` })) },
      { model: 'm', input: 'x', questions: [ { ...ok, type: 'noul' } ] },
      { model: 'm', input: 'x', questions: [ { ...ok, type: 'choice', choices: [ { value: 'only-one' } ] } ] },
      { model: 'm', input: 'x', questions: [ { ...ok, type: 'choice', choices: [ { value: 'same' }, { value: 'same' } ] } ] },
      { model: 'm', input: 'x', questions: [ { ...ok, type: 'score' } ] },
      { model: 'm', input: 'x', questions: [ ok, ok ] },
    ]) {
      let caught: unknown;
      try { parseDecisionRequest(payload); } catch (error) { caught = error; }
      expect(caught, JSON.stringify(payload)?.slice(0, 200)).toMatchObject({ code: 'invalid_request', status: 400 });
    }
  });

  it('answers 502 to anything that is not an answer, without repeating it', () => {
    const request = parseDecisionRequest({ model: 'm', input: 'x', questions: [
      { type: 'choice', name: 'lean', instructions: 'Lean?', choices: [ { value: 'approved' }, { value: 'rejected' } ] },
    ] });
    const secret = 'sk-super-secret';
    for (const payload of [
      null,
      { answers: [] },
      { answers: [ { name: 'wrong', choice: 'approved', confidence: 1 } ] },
      { answers: [ { name: 'lean', choice: 'undeclared', confidence: 1, secret } ] },
      { answers: [ { name: 'lean', choice: 'approved', confidence: 1, probabilities: [ { value: 'approved', probability: -1 } ], secret } ] },
      { answers: { lean: { choice: 'approved', secret } } },
    ]) {
      let caught: unknown;
      try { parseDecisionUpstreamResponse(payload, request); } catch (error) { caught = error; }
      expect(caught, JSON.stringify(payload)).toMatchObject({ code: 'provider_error', status: 502 });
      expect(String((caught as Error).message)).not.toContain(secret);
    }
  });
});
