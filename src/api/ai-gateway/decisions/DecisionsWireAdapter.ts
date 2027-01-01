import { GatewayProtocolError } from '../errors';
import { GATEWAY_CREDENTIAL_SELECTION_FIELDS } from '../types';
import type {
  DecisionAnswer,
  DecisionChoiceAnswer,
  DecisionChoiceQuestion,
  DecisionNoulAnswer,
  DecisionNoulQuestion,
  DecisionQuestion,
  DecisionRequest,
  DecisionResponse,
  DecisionScoreAnswer,
  DecisionScoreQuestion,
  DecisionUsage,
  DecisionWireFormat,
} from './types';

export const MAX_DECISION_QUESTIONS = 400;
export const DEFAULT_DECISION_BODY_LIMIT_BYTES = 2 * 1024 * 1024;
export const MAX_DECISION_RESPONSE_BYTES = 4 * 1024 * 1024;

/**
 * Derive the upstream wire dialect from an explicit declaration or the URL path.
 * `/systemone` selects Alibaba Bailian / TypeSafe Jev / Laya (`state`);
 * everything else uses the standard OpenRouter / OpenAI / Gemini / Foundry (`input`) dialect.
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
 * Parse and strictly validate a canonical `POST /v1/decisions` request body.
 * Accepts `input` or `state` as the evidence field, and `predicate` as an alias for `noul`.
 */
export function parseDecisionRequest(body: unknown): DecisionRequest {
  if (!isPlainObject(body)) {
    throw invalidDecisionRequest('Decision request body must be a JSON object');
  }
  const model = readNonEmptyString(body.model);
  if (!model) {
    throw invalidDecisionRequest('model must be a non-empty string');
  }

  const hasInput = body.input !== undefined && body.input !== null;
  const hasState = body.state !== undefined && body.state !== null;
  if (!hasInput && !hasState) {
    throw invalidDecisionRequest('input (or state) is required');
  }
  const input = hasInput ? body.input : body.state;
  if (typeof input === 'string' && !input.trim()) {
    throw invalidDecisionRequest('input must not be empty');
  }

  if (!Array.isArray(body.questions) || body.questions.length === 0) {
    throw invalidDecisionRequest('questions must be a non-empty array');
  }
  if (body.questions.length > MAX_DECISION_QUESTIONS) {
    throw invalidDecisionRequest(`questions must contain at most ${MAX_DECISION_QUESTIONS} entries`);
  }

  const seenIds = new Set<string>();
  const questions = body.questions.map((raw, index) => {
    const parsed = parseDecisionQuestion(raw, index);
    if (seenIds.has(parsed.id)) {
      throw invalidDecisionRequest(`Duplicate question id: ${parsed.id}`);
    }
    seenIds.add(parsed.id);
    return parsed;
  });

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

/**
 * Serialize a canonical `DecisionRequest` into the target upstream wire dialect.
 */
export function serializeDecisionUpstreamBody(
  request: DecisionRequest,
  wireFormat: DecisionWireFormat,
  modelOverride?: string,
): Record<string, unknown> {
  const model = modelOverride?.trim() || request.model;
  const serializedQuestions = request.questions.map(serializeQuestion);
  if (wireFormat === 'systemone') {
    return {
      model,
      state: request.input,
      questions: serializedQuestions,
    };
  }
  return {
    model,
    input: request.input,
    questions: serializedQuestions,
  };
}

/**
 * Normalize an upstream `decisions` or `systemone` JSON response into the canonical
 * Xpod `DecisionResponse`. Throws `GatewayProtocolError` (502) on malformed/empty answers
 * without echoing upstream payload or secrets.
 */
export function parseDecisionUpstreamResponse(
  payload: unknown,
  request: DecisionRequest,
  options: { model?: string; responseId?: string } = {},
): DecisionResponse {
  if (!isPlainObject(payload)) {
    throw malformedDecisionResponse('Decision provider returned a non-object response');
  }

  const rawAnswers = extractRawAnswers(payload);
  if (!rawAnswers || rawAnswers.size === 0) {
    throw malformedDecisionResponse('Decision provider returned empty answers');
  }

  const answers: DecisionAnswer[] = request.questions.map((question) => {
    const raw = rawAnswers.get(question.id);
    if (raw === undefined) {
      throw malformedDecisionResponse('Decision provider omitted a requested question answer');
    }
    if (question.type === 'noul') {
      return normalizeNoulAnswer(question, raw);
    }
    if (question.type === 'choice') {
      return normalizeChoiceAnswer(question, raw);
    }
    return normalizeScoreAnswer(question, raw);
  });

  const usage = normalizeUsage(payload.usage);
  const id = readNonEmptyString(payload.id) ?? options.responseId ?? 'decision';
  const model = options.model?.trim() || readNonEmptyString(payload.model) || request.model;

  return {
    id,
    model,
    answers,
    usage,
  };
}

function parseDecisionQuestion(raw: unknown, index: number): DecisionQuestion {
  if (!isPlainObject(raw)) {
    throw invalidDecisionRequest(`questions[${index}] must be an object`);
  }
  const id = readNonEmptyString(raw.id);
  if (!id) {
    throw invalidDecisionRequest(`questions[${index}].id must be a non-empty string`);
  }
  const instructions = readNonEmptyString(raw.instructions);
  if (!instructions) {
    throw invalidDecisionRequest(`questions[${index}].instructions must be a non-empty string`);
  }
  const rawType = typeof raw.type === 'string' ? raw.type.trim().toLowerCase() : '';
  if (rawType === 'noul' || rawType === 'predicate') {
    const criteria = parseNoulCriteria(raw.criteria, index);
    const question: DecisionNoulQuestion = {
      id,
      type: 'noul',
      instructions,
      ...(criteria ? { criteria } : {}),
    };
    return question;
  }
  if (rawType === 'choice') {
    return parseChoiceQuestion(id, instructions, raw, index);
  }
  if (rawType === 'score') {
    return parseScoreQuestion(id, instructions, raw, index);
  }
  throw invalidDecisionRequest(`questions[${index}].type must be one of noul, predicate, choice, or score`);
}

function parseNoulCriteria(
  raw: unknown,
  index: number,
): DecisionNoulQuestion['criteria'] | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (!isPlainObject(raw)) {
    throw invalidDecisionRequest(`questions[${index}].criteria must be an object`);
  }
  const yes = readNonEmptyString(raw.yes);
  const no = readNonEmptyString(raw.no);
  if (!yes && !no) {
    return undefined;
  }
  return {
    ...(yes ? { yes } : {}),
    ...(no ? { no } : {}),
  };
}

function parseChoiceQuestion(
  id: string,
  instructions: string,
  raw: Record<string, unknown>,
  index: number,
): DecisionChoiceQuestion {
  let criteria: Record<string, string> | undefined;
  if (raw.criteria !== undefined && raw.criteria !== null) {
    if (!isPlainObject(raw.criteria)) {
      throw invalidDecisionRequest(`questions[${index}].criteria must be an object for choice questions`);
    }
    criteria = {};
    for (const [key, value] of Object.entries(raw.criteria)) {
      const normalizedKey = key.trim();
      if (!normalizedKey || typeof value !== 'string') {
        throw invalidDecisionRequest(`questions[${index}].criteria entries must map non-empty keys to strings`);
      }
      criteria[normalizedKey] = value;
    }
  }

  let options: string[];
  if (raw.options !== undefined) {
    if (!Array.isArray(raw.options)) {
      throw invalidDecisionRequest(`questions[${index}].options must be an array of strings`);
    }
    options = raw.options.map((entry) => {
      const value = readNonEmptyString(entry);
      if (!value) {
        throw invalidDecisionRequest(`questions[${index}].options entries must be non-empty strings`);
      }
      return value;
    });
  } else if (criteria) {
    options = Object.keys(criteria);
  } else {
    throw invalidDecisionRequest(`questions[${index}] choice question requires options or criteria`);
  }

  const uniqueOptions = Array.from(new Set(options));
  if (uniqueOptions.length < 2) {
    throw invalidDecisionRequest(`questions[${index}] choice question requires at least 2 distinct options`);
  }

  return {
    id,
    type: 'choice',
    instructions,
    options: uniqueOptions,
    ...(criteria && Object.keys(criteria).length > 0 ? { criteria } : {}),
  };
}

function parseScoreQuestion(
  id: string,
  instructions: string,
  raw: Record<string, unknown>,
  index: number,
): DecisionScoreQuestion {
  let min: number | undefined;
  let max: number | undefined;
  let levels: number | undefined;
  let criteria: string[] | Record<string, string> | undefined;

  if (raw.min !== undefined) {
    if (typeof raw.min !== 'number' || !Number.isFinite(raw.min)) {
      throw invalidDecisionRequest(`questions[${index}].min must be a finite number`);
    }
    min = raw.min;
  }
  if (raw.max !== undefined) {
    if (typeof raw.max !== 'number' || !Number.isFinite(raw.max)) {
      throw invalidDecisionRequest(`questions[${index}].max must be a finite number`);
    }
    max = raw.max;
  }
  if (min !== undefined && max !== undefined && min >= max) {
    throw invalidDecisionRequest(`questions[${index}].min must be less than max`);
  }
  if (raw.levels !== undefined) {
    if (typeof raw.levels !== 'number' || !Number.isInteger(raw.levels) || raw.levels < 2) {
      throw invalidDecisionRequest(`questions[${index}].levels must be an integer >= 2`);
    }
    levels = raw.levels;
  }
  if (raw.criteria !== undefined && raw.criteria !== null) {
    if (Array.isArray(raw.criteria)) {
      if (raw.criteria.length < 2 || raw.criteria.some((item) => typeof item !== 'string' || !item.trim())) {
        throw invalidDecisionRequest(`questions[${index}].criteria array must have at least 2 non-empty strings`);
      }
      criteria = raw.criteria.map((item) => String(item).trim());
    } else if (isPlainObject(raw.criteria)) {
      const entries = Object.entries(raw.criteria);
      if (entries.length < 2 || entries.some(([k, v]) => !k.trim() || typeof v !== 'string')) {
        throw invalidDecisionRequest(`questions[${index}].criteria object must have at least 2 valid entries`);
      }
      criteria = Object.fromEntries(entries.map(([k, v]) => [k.trim(), v as string]));
    } else {
      throw invalidDecisionRequest(`questions[${index}].criteria must be an array or object for score questions`);
    }
  }
  if (min === undefined && max === undefined && levels === undefined && criteria === undefined) {
    throw invalidDecisionRequest(`questions[${index}] score question requires criteria, levels, or min/max bounds`);
  }
  if ((min === undefined) !== (max === undefined)) {
    throw invalidDecisionRequest(`questions[${index}] score question must specify both min and max together`);
  }

  return {
    id,
    type: 'score',
    instructions,
    ...(min !== undefined ? { min } : {}),
    ...(max !== undefined ? { max } : {}),
    ...(levels !== undefined ? { levels } : {}),
    ...(criteria !== undefined ? { criteria } : {}),
  };
}

function serializeQuestion(question: DecisionQuestion): Record<string, unknown> {
  if (question.type === 'noul') {
    return {
      id: question.id,
      type: 'noul',
      instructions: question.instructions,
      ...(question.criteria ? { criteria: question.criteria } : {}),
    };
  }
  if (question.type === 'choice') {
    return {
      id: question.id,
      type: 'choice',
      instructions: question.instructions,
      options: question.options,
      ...(question.criteria ? { criteria: question.criteria } : {}),
    };
  }
  return {
    id: question.id,
    type: 'score',
    instructions: question.instructions,
    ...(question.min !== undefined ? { min: question.min } : {}),
    ...(question.max !== undefined ? { max: question.max } : {}),
    ...(question.levels !== undefined ? { levels: question.levels } : {}),
    ...(question.criteria !== undefined ? { criteria: question.criteria } : {}),
  };
}

function extractRawAnswers(payload: Record<string, unknown>): Map<string, unknown> | undefined {
  const answers = payload.answers ?? payload.results;
  if (Array.isArray(answers)) {
    const map = new Map<string, unknown>();
    for (const entry of answers) {
      if (!isPlainObject(entry)) {
        continue;
      }
      const id = readNonEmptyString(entry.id) ?? readNonEmptyString(entry.question_id);
      if (id) {
        map.set(id, entry);
      }
    }
    return map;
  }
  if (isPlainObject(answers)) {
    const map = new Map<string, unknown>();
    for (const [id, entry] of Object.entries(answers)) {
      if (id.trim()) {
        map.set(id.trim(), entry);
      }
    }
    return map;
  }
  return undefined;
}

function normalizeNoulAnswer(question: DecisionNoulQuestion, raw: unknown): DecisionNoulAnswer {
  if (typeof raw === 'boolean') {
    return { id: question.id, type: 'noul', answer: raw, probability: raw ? 1 : 0, confidence: 1 };
  }
  if (!isPlainObject(raw)) {
    throw malformedDecisionResponse('Decision provider returned an invalid noul answer');
  }
  const rawProb = finiteNumber(raw.probability) ?? finiteNumber(raw.score);
  const rawAnswer = typeof raw.answer === 'boolean'
    ? raw.answer
    : typeof raw.value === 'boolean'
      ? raw.value
      : raw.answer === 'yes' || raw.answer === 'true'
        ? true
        : raw.answer === 'no' || raw.answer === 'false'
          ? false
          : undefined;
  if (rawAnswer === undefined && rawProb === undefined) {
    throw malformedDecisionResponse('Decision provider noul answer missing answer and probability');
  }
  const probability = rawProb !== undefined ? clamp01(rawProb) : (rawAnswer ? 1 : 0);
  const answer = rawAnswer !== undefined ? rawAnswer : probability >= 0.5;
  const rawConfidence = finiteNumber(raw.confidence);
  const confidence = rawConfidence !== undefined
    ? clamp01(rawConfidence)
    : Math.max(probability, 1 - probability);
  return {
    id: question.id,
    type: 'noul',
    answer,
    probability,
    confidence: clamp01(confidence),
  };
}

function normalizeChoiceAnswer(question: DecisionChoiceQuestion, raw: unknown): DecisionChoiceAnswer {
  if (!isPlainObject(raw)) {
    throw malformedDecisionResponse('Decision provider returned an invalid choice answer');
  }
  const allowed = new Set(question.options);
  const probabilities = normalizeProbabilityMap(raw.probabilities, allowed);
  let answer = readNonEmptyString(raw.answer) ?? readNonEmptyString(raw.value);
  if (answer && !allowed.has(answer)) {
    throw malformedDecisionResponse('Decision provider returned a choice outside declared options');
  }
  if (!answer && Object.keys(probabilities).length > 0) {
    answer = argMaxKey(probabilities);
  }
  if (!answer) {
    throw malformedDecisionResponse('Decision provider choice answer missing answer and probabilities');
  }
  const normalizedProbs = Object.keys(probabilities).length > 0
    ? probabilities
    : { [answer]: 1 };
  const rawConfidence = finiteNumber(raw.confidence);
  const confidence = rawConfidence !== undefined
    ? clamp01(rawConfidence)
    : clamp01(normalizedProbs[answer] ?? 1);
  return {
    id: question.id,
    type: 'choice',
    answer,
    probabilities: normalizedProbs,
    confidence,
  };
}

function normalizeScoreAnswer(question: DecisionScoreQuestion, raw: unknown): DecisionScoreAnswer {
  if (!isPlainObject(raw)) {
    throw malformedDecisionResponse('Decision provider returned an invalid score answer');
  }
  const probabilities = normalizeProbabilityMap(raw.probabilities);
  let answer = finiteNumber(raw.answer) ?? finiteNumber(raw.value) ?? finiteNumber(raw.score);
  if (answer === undefined && Object.keys(probabilities).length > 0) {
    const entries = Object.entries(probabilities).map(([k, v]) => [Number(k), v] as const);
    if (entries.every(([k]) => Number.isFinite(k))) {
      answer = entries.reduce((sum, [k, v]) => sum + k * v, 0);
    }
  }
  if (answer === undefined) {
    throw malformedDecisionResponse('Decision provider score answer missing numeric score');
  }
  const rawConfidence = finiteNumber(raw.confidence);
  const topProb = Object.values(probabilities).length > 0 ? Math.max(...Object.values(probabilities)) : 1;
  const confidence = rawConfidence !== undefined ? clamp01(rawConfidence) : clamp01(topProb);
  return {
    id: question.id,
    type: 'score',
    answer,
    probabilities,
    confidence,
  };
}

function normalizeProbabilityMap(
  raw: unknown,
  allowedKeys?: ReadonlySet<string>,
): Record<string, number> {
  if (!isPlainObject(raw)) {
    return {};
  }
  const entries: Array<[string, number]> = [];
  let total = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (allowedKeys && !allowedKeys.has(key)) {
      continue;
    }
    const numeric = finiteNumber(value);
    if (numeric === undefined || numeric < 0) {
      throw malformedDecisionResponse('Decision provider returned invalid probability values');
    }
    entries.push([key, numeric]);
    total += numeric;
  }
  if (entries.length === 0) {
    return {};
  }
  if (total <= 0) {
    const uniform = 1 / entries.length;
    return Object.fromEntries(entries.map(([k]) => [k, uniform]));
  }
  return Object.fromEntries(entries.map(([k, v]) => [k, clamp01(v / total)]));
}

function normalizeUsage(raw: unknown): DecisionUsage {
  const usage = isPlainObject(raw) ? raw : {};
  const inputTokens = nonNegativeInt(usage.input_tokens) ?? nonNegativeInt(usage.prompt_tokens) ?? 0;
  return {
    input_tokens: inputTokens,
    output_tokens: 0,
    total_tokens: inputTokens,
  };
}

function argMaxKey(map: Record<string, number>): string | undefined {
  let bestKey: string | undefined;
  let bestVal = -Infinity;
  for (const [key, value] of Object.entries(map)) {
    if (value > bestVal) {
      bestVal = value;
      bestKey = key;
    }
  }
  return bestKey;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : undefined;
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
