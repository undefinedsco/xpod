import { describe, expect, it } from 'vitest';
import {
  buildDecisionEndpointUrl,
  deriveDecisionWireFormat,
  MAX_DECISION_QUESTIONS,
  parseDecisionRequest,
  parseDecisionUpstreamResponse,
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

  it('parses and normalizes canonical requests accepting state and predicate aliases', () => {
    const req = parseDecisionRequest({
      model: 'linx-decision',
      state: { action: 'install' },
      questions: [
        { id: 'esc', type: 'predicate', instructions: 'Escalate?' },
        { id: 'lean', type: 'choice', instructions: 'Lean?', options: ['approved', 'rejected'] },
        { id: 'risk', type: 'score', instructions: 'Risk?', min: 0, max: 10 },
      ],
    });
    expect(req.model).toBe('linx-decision');
    expect(req.input).toEqual({ action: 'install' });
    expect(req.questions[0].type).toBe('noul');
    expect(req.questions[1].type).toBe('choice');
    expect(req.questions[2].type).toBe('score');
  });

  it('rejects invalid requests cleanly with 400 invalid_request', () => {
    const badPayloads: unknown[] = [
      null,
      { input: 'x', questions: [{ id: 'q', type: 'noul', instructions: 'ok?' }] },
      { model: 'm', questions: [{ id: 'q', type: 'noul', instructions: 'ok?' }] },
      { model: 'm', input: '   ', questions: [{ id: 'q', type: 'noul', instructions: 'ok?' }] },
      { model: 'm', input: 'x', questions: [] },
      {
        model: 'm',
        input: 'x',
        questions: Array.from({ length: MAX_DECISION_QUESTIONS + 1 }, (_, i) => ({
          id: `q${i}`,
          type: 'noul',
          instructions: 'ok?',
        })),
      },
      { model: 'm', input: 'x', questions: [{ id: 'q', type: 'choice', instructions: 'pick', options: ['only-one'] }] },
      { model: 'm', input: 'x', questions: [{ id: 'q', type: 'score', instructions: 'rate' }] },
      { model: 'm', input: 'x', questions: [{ id: 'q', type: 'score', instructions: 'rate', min: 5, max: 5 }] },
      {
        model: 'm',
        input: 'x',
        questions: [
          { id: 'dup', type: 'noul', instructions: 'a?' },
          { id: 'dup', type: 'noul', instructions: 'b?' },
        ],
      },
    ];
    for (const payload of badPayloads) {
      let caught: unknown;
      try {
        parseDecisionRequest(payload);
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({ code: 'invalid_request', status: 400 });
    }
  });

  it('serializes decisions (input) and systemone (state) dialects accurately', () => {
    const req = parseDecisionRequest({
      model: 'linx-decision',
      input: { goal: 'ship' },
      questions: [{ id: 'ok', type: 'noul', instructions: 'Proceed?' }],
    });
    expect(serializeDecisionUpstreamBody(req, 'decisions', 'gpt-6-luna')).toEqual({
      model: 'gpt-6-luna',
      input: { goal: 'ship' },
      questions: [{ id: 'ok', type: 'noul', instructions: 'Proceed?' }],
    });
    expect(serializeDecisionUpstreamBody(req, 'systemone', 'decision-model-stable')).toEqual({
      model: 'decision-model-stable',
      state: { goal: 'ship' },
      questions: [{ id: 'ok', type: 'noul', instructions: 'Proceed?' }],
    });
  });

  it('normalizes array and record answers and enforces output_tokens: 0', () => {
    const req = parseDecisionRequest({
      model: 'linx-decision',
      input: 'evidence',
      questions: [
        { id: 'esc', type: 'noul', instructions: 'Escalate?' },
        { id: 'lean', type: 'choice', instructions: 'Lean?', options: ['approved', 'rejected'] },
        { id: 'score', type: 'score', instructions: 'Score?', min: 1, max: 5 },
      ],
    });
    const arrayParsed = parseDecisionUpstreamResponse({
      id: 'dec_1',
      model: 'decision-model-stable',
      answers: [
        { id: 'esc', probability: 0.15 },
        { id: 'lean', probabilities: { approved: 9, rejected: 1 } },
        { id: 'score', probabilities: { '1': 0.2, '5': 0.8 } },
      ],
      usage: { input_tokens: 42, output_tokens: 99 },
    }, req, { model: 'linx-decision' });

    expect(arrayParsed).toEqual({
      id: 'dec_1',
      model: 'linx-decision',
      answers: [
        { id: 'esc', type: 'noul', answer: false, probability: 0.15, confidence: 0.85 },
        { id: 'lean', type: 'choice', answer: 'approved', probabilities: { approved: 0.9, rejected: 0.1 }, confidence: 0.9 },
        { id: 'score', type: 'score', answer: 4.2, probabilities: { '1': 0.2, '5': 0.8 }, confidence: 0.8 },
      ],
      usage: { input_tokens: 42, output_tokens: 0, total_tokens: 42 },
    });

    const recordParsed = parseDecisionUpstreamResponse({
      answers: {
        esc: { answer: true, probability: 0.9, confidence: 1.5 },
        lean: { answer: 'rejected', confidence: 0.8 },
        score: { score: 2 },
      },
      usage: { prompt_tokens: 10 },
    }, req);
    expect(recordParsed.answers[0]).toEqual({ id: 'esc', type: 'noul', answer: true, probability: 0.9, confidence: 1 });
    expect(recordParsed.answers[1]).toEqual({ id: 'lean', type: 'choice', answer: 'rejected', probabilities: { rejected: 1 }, confidence: 0.8 });
    expect(recordParsed.answers[2]).toEqual({ id: 'score', type: 'score', answer: 2, probabilities: {}, confidence: 1 });
    expect(recordParsed.usage).toEqual({ input_tokens: 10, output_tokens: 0, total_tokens: 10 });
  });

  it('throws 502 GatewayProtocolError on empty or malformed answers without echoing secrets', () => {
    const req = parseDecisionRequest({
      model: 'linx-decision',
      input: 'evidence',
      questions: [{ id: 'lean', type: 'choice', instructions: 'Lean?', options: ['approved', 'rejected'] }],
    });
    const secret = 'sk-super-secret';
    for (const payload of [
      null,
      { answers: [] },
      { answers: [{ id: 'wrong', answer: 'approved' }] },
      { answers: [{ id: 'lean', answer: 'undeclared', secret }] },
      { answers: [{ id: 'lean', probabilities: { approved: -1 }, secret }] },
    ]) {
      let caught: unknown;
      try {
        parseDecisionUpstreamResponse(payload, req);
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({ code: 'provider_error', status: 502 });
      expect(String((caught as Error).message)).not.toContain(secret);
    }
  });
});
