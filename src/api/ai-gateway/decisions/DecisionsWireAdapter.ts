import { GatewayProtocolError } from '../errors';
import { GATEWAY_CREDENTIAL_SELECTION_FIELDS } from '../types';
import type {
  DecisionAnswer,
  DecisionChoiceQuestion,
  DecisionQuestion,
  DecisionRequest,
  DecisionResponse,
  DecisionScoreQuestion,
  DecisionUsage,
  DecisionWireFormat,
} from './types';

export const MAX_DECISION_QUESTIONS = 400;
export const DEFAULT_DECISION_BODY_LIMIT_BYTES = 2 * 1024 * 1024;
export const MAX_DECISION_RESPONSE_BYTES = 4 * 1024 * 1024;

/**
 * Derive the upstream wire dialect from an explicit declaration or the URL path.
 * `/systemone` is served by Jev, Bailian and most self-hosted models;
 * everything else is taken for the OpenAI format.
 */
export function deriveDecisionWireFormat(
  endpointUrl: string,
  explicit?: DecisionWireFormat,
): DecisionWireFormat {
  if (explicit === 'decisions' || explicit === 'systemone') {
    return explicit;
  }
  const pathname = extractPathname(endpointUrl);
  return pathname.endsWith('/systemone') ? 'systemone' : 'decisions';
}

/**
 * Resolve the concrete POST endpoint URL for a decision request without
 * duplicating `/decisions` or `/systemone` if `baseUrl` already ends with one.
 */
export function buildDecisionEndpointUrl(
  baseUrl: string,
  wireFormat: DecisionWireFormat,
): string {
  const parsed = new URL(baseUrl.trim());
  const trimmedPath = parsed.pathname.replace(/\/+$/u, '');
  const suffix = wireFormat === 'systemone' ? '/systemone' : '/decisions';
  const lowerPath = trimmedPath.toLowerCase();
  if (lowerPath.endsWith('/systemone') || lowerPath.endsWith('/decisions')) {
    parsed.pathname = trimmedPath;
    return parsed.toString();
  }
  parsed.pathname = `${trimmedPath}${suffix}`;
  return parsed.toString();
}

/**
 * Reads a `POST /v1/decisions` request in the OpenAI format:
 * https://developers.openai.com/api/docs/guides/decisions
 */
export function parseDecisionRequest(body: unknown): DecisionRequest {
  if (!isPlainObject(body)) {
    throw invalidDecisionRequest('Decision request body must be a JSON object');
  }
  const model = readNonEmptyString(body.model);
  if (!model) {
    throw invalidDecisionRequest('model must be a non-empty string');
  }
  const { input } = body;
  if (!(typeof input === 'string' ? input.trim() : Array.isArray(input) && input.length > 0)) {
    throw invalidDecisionRequest('input must be a non-empty string or array of messages');
  }
  if (!Array.isArray(body.questions) || body.questions.length === 0) {
    throw invalidDecisionRequest('questions must be a non-empty array');
  }
  if (body.questions.length > MAX_DECISION_QUESTIONS) {
    throw invalidDecisionRequest(`questions must contain at most ${MAX_DECISION_QUESTIONS} entries`);
  }
  const questions = body.questions.map(parseDecisionQuestion);
  const names = new Set<string>();
  for (const { id } of questions) {
    if (names.has(id)) {
      throw invalidDecisionRequest(`Duplicate question name: ${id}`);
    }
    names.add(id);
  }

  const explicitCredentialId = readExplicitCredentialId(body);
  const metadata = isPlainObject(body.metadata) ? body.metadata : undefined;
  return {
    model,
    input,
    questions,
    ...(metadata ? { metadata } : {}),
    ...(explicitCredentialId ? { explicitCredentialId } : {}),
  };
}

function parseDecisionQuestion(raw: unknown, index: number): DecisionQuestion {
  if (!isPlainObject(raw)) {
    throw invalidDecisionRequest(`questions[${index}] must be an object`);
  }
  const instructions = readNonEmptyString(raw.instructions);
  if (!instructions) {
    throw invalidDecisionRequest(`questions[${index}].instructions must be a non-empty string`);
  }
  // A question may go without a name; its answer is then found by its position.
  const id = readNonEmptyString(raw.name) ?? `question_${index + 1}`;
  if (raw.type === 'predicate') {
    return { id, type: 'predicate', instructions };
  }
  if (raw.type === 'choice') {
    const choices = readList(raw.choices, `questions[${index}].choices`, 255).map((entry) => {
      const value = typeof entry.value === 'boolean' ? entry.value : readNonEmptyString(entry.value);
      if (value === undefined) {
        throw invalidDecisionRequest(`questions[${index}].choices entries need a value`);
      }
      return { value, ...readDescription(entry) };
    });
    if (new Set(choices.map(({ value }) => String(value))).size !== choices.length) {
      throw invalidDecisionRequest(`questions[${index}].choices must be distinct`);
    }
    return { id, type: 'choice', instructions, choices };
  }
  if (raw.type === 'score') {
    const levels = readList(raw.levels, `questions[${index}].levels`, 255).map((entry) => {
      const label = readNonEmptyString(entry.label);
      if (!label) {
        throw invalidDecisionRequest(`questions[${index}].levels entries need a label`);
      }
      return { label, ...readDescription(entry) };
    });
    return { id, type: 'score', instructions, levels };
  }
  throw invalidDecisionRequest(`questions[${index}].type must be one of predicate, choice, or score`);
}

function readList(raw: unknown, field: string, max: number): Array<Record<string, unknown>> {
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > max || !raw.every(isPlainObject)) {
    throw invalidDecisionRequest(`${field} must be an array of 2 to ${max} objects`);
  }
  return raw;
}

function readDescription(entry: Record<string, unknown>): { description?: string } {
  const description = readNonEmptyString(entry.description);
  return description ? { description } : {};
}

/** Writes a request the way the upstream expects it. */
export function serializeDecisionUpstreamBody(
  request: DecisionRequest,
  wireFormat: DecisionWireFormat,
  modelOverride?: string,
): Record<string, unknown> {
  const model = modelOverride?.trim() || request.model;
  if (wireFormat === 'systemone') {
    return {
      model,
      state: toSystemOneState(request.input),
      questions: Object.fromEntries(request.questions.map((question) => [question.id, toSystemOneQuestion(question)])),
    };
  }
  return {
    model,
    input: typeof request.input === 'string' || Array.isArray(request.input) ? request.input : JSON.stringify(request.input),
    questions: request.questions.map(toOpenAiQuestion),
  };
}

function toOpenAiQuestion(question: DecisionQuestion): Record<string, unknown> {
  const { id: name, type, instructions } = question;
  if (type === 'choice') {
    return { type, name, instructions, choices: question.choices };
  }
  if (type === 'score') {
    return { type, name, instructions, levels: question.levels };
  }
  // A predicate has no field for what yes and no mean.
  const { yes, no } = question.criteria ?? {};
  return { type, name, instructions: [instructions, yes && `Yes: ${yes}`, no && `No: ${no}`].filter(Boolean).join('\n') };
}

/** https://docs.typesafe.ai/api and https://help.aliyun.com/zh/model-studio/decision-model-api */
function toSystemOneQuestion(question: DecisionQuestion): Record<string, unknown> {
  const { type, instructions } = question;
  if (type === 'choice') {
    return { type, instructions, criteria: Object.fromEntries(question.choices.map(({ value, description }) => [String(value), description ?? String(value)])) };
  }
  if (type === 'score') {
    return { type, instructions, criteria: question.levels.map(({ label, description }) => description ? `${label}: ${description}` : label) };
  }
  const { yes, no } = question.criteria ?? {};
  return { type: 'noul', instructions, ...(yes || no ? { criteria: { ...(yes ? { true: yes } : {}), ...(no ? { false: no } : {}) } } : {}) };
}

/** System One takes any JSON as state, but does not know the message format of OpenAI. */
function toSystemOneState(input: unknown): unknown {
  if (!Array.isArray(input)) {
    return input;
  }
  const messages = input.map((message) => {
    const content = isPlainObject(message) ? message.content : undefined;
    const parts = typeof content === 'string' ? [{ type: 'input_text', text: content }] : content;
    if (!Array.isArray(parts) || !parts.every((part) => isPlainObject(part) && part.type === 'input_text' && typeof part.text === 'string')) {
      throw invalidDecisionRequest('This decision model takes text input only');
    }
    return { role: (message as Record<string, unknown>).role, content: parts.map(({ text }) => text).join('\n') };
  });
  return messages.length === 1 ? messages[0].content : messages;
}

/**
 * Reads the answers of either format. Throws `GatewayProtocolError` (502) on
 * anything else, without repeating what the upstream sent.
 */
export function parseDecisionUpstreamResponse(
  payload: unknown,
  request: DecisionRequest,
  options: { model?: string; responseId?: string } = {},
): DecisionResponse {
  const answers = isPlainObject(payload) ? payload.answers : undefined;
  if (!isPlainObject(payload) || !(Array.isArray(answers) || isPlainObject(answers))) {
    throw malformedDecisionResponse('Decision provider returned no answers');
  }
  return {
    id: readNonEmptyString(payload.id) ?? options.responseId ?? 'decision',
    model: options.model?.trim() || readNonEmptyString(payload.model) || request.model,
    answers: request.questions.map((question, index) => {
      // OpenAI answers in the order of the questions, System One by name.
      const raw = Array.isArray(answers) ? answers[index] : answers[question.id];
      if (!isPlainObject(raw) || (Array.isArray(answers) && raw.name !== undefined && raw.name !== question.id)) {
        throw malformedDecisionResponse('Decision provider omitted a requested question answer');
      }
      return readAnswer(question, raw);
    }),
    usage: readUsage(payload.usage),
  };
}

function readAnswer(question: DecisionQuestion, raw: Record<string, unknown>): DecisionAnswer {
  const { id } = question;
  if (raw.type === 'refusal') {
    return { id, type: 'refusal' };
  }
  if (question.type === 'predicate') {
    return { id, type: 'predicate', probability: readProbability(raw.probability ?? raw.noul) };
  }
  if (question.type === 'choice') {
    return readChoiceAnswer(question, raw);
  }
  return readScoreAnswer(question, raw);
}

function readChoiceAnswer(question: DecisionChoiceQuestion, raw: Record<string, unknown>): DecisionAnswer {
  const given = readProbabilities(raw.probabilities);
  const probabilities = question.choices.map(({ value }) => ({ value, probability: given.get(String(value)) ?? 0 }));
  const chosen = question.choices.find(({ value }) => String(value) === String(raw.choice));
  if (!chosen) {
    throw malformedDecisionResponse('Decision provider returned a choice outside declared options');
  }
  return { id: question.id, type: 'choice', choice: chosen.value, probabilities, confidence: readProbability(raw.confidence) };
}

function readScoreAnswer(question: DecisionScoreQuestion, raw: Record<string, unknown>): DecisionAnswer {
  const given = readProbabilities(raw.probabilities);
  const score = finiteNumber(raw.score);
  if (score === undefined || score < 0 || score > question.levels.length - 1) {
    throw malformedDecisionResponse('Decision provider score answer missing numeric score');
  }
  return {
    id: question.id,
    type: 'score',
    score,
    probabilities: question.levels.map(({ label }, value) => ({ value, label, probability: given.get(String(value)) ?? 0 })),
    confidence: readProbability(raw.confidence),
  };
}

/** OpenAI lists `{ value, probability }`, System One maps each value to its probability. */
function readProbabilities(raw: unknown): Map<string, number> {
  const entries = Array.isArray(raw)
    ? raw.map((entry) => isPlainObject(entry) ? [String(entry.value), entry.probability] as const : ['', undefined] as const)
    : Object.entries(isPlainObject(raw) ? raw : {});
  return new Map(entries.map(([value, probability]) => [value, readProbability(probability)]));
}

function readProbability(raw: unknown): number {
  const value = finiteNumber(raw);
  if (value === undefined || value < 0 || value > 1) {
    throw malformedDecisionResponse('Decision provider returned invalid probability values');
  }
  return value;
}

/** What `POST /v1/decisions` returns, in the OpenAI format. */
export function serializeDecisionResponse({ answers, ...response }: DecisionResponse): Record<string, unknown> {
  return { ...response, answers: answers.map(({ id: name, ...answer }) => ({ ...answer, name })) };
}

function readUsage(raw: unknown): DecisionUsage {
  const usage = isPlainObject(raw) ? raw : {};
  const input = nonNegativeInt(usage.input_tokens) ?? 0;
  const output = nonNegativeInt(usage.output_tokens) ?? 0;
  return { input_tokens: input, output_tokens: output, total_tokens: input + output };
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function nonNegativeInt(value: unknown): number | undefined {
  const number = finiteNumber(value);
  return number !== undefined && number >= 0 ? Math.floor(number) : undefined;
}

function readExplicitCredentialId(body: Record<string, unknown>): string | undefined {
  for (const field of GATEWAY_CREDENTIAL_SELECTION_FIELDS) {
    const value = readNonEmptyString(body[field]);
    if (value) {
      return value;
    }
  }
  return undefined;
}

function extractPathname(endpointUrl: string): string {
  try {
    return new URL(endpointUrl.trim()).pathname.replace(/\/+$/u, '').toLowerCase();
  } catch {
    return endpointUrl.trim().split(/[?#]/u, 1)[0].replace(/\/+$/u, '').toLowerCase();
  }
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function invalidDecisionRequest(message: string): GatewayProtocolError {
  return new GatewayProtocolError(message, {
    code: 'invalid_request',
    status: 400,
  });
}

function malformedDecisionResponse(message: string): GatewayProtocolError {
  return new GatewayProtocolError(message, {
    code: 'provider_error',
    status: 502,
  });
}
