import { GatewayProtocolError } from '../errors';
import { GATEWAY_CREDENTIAL_SELECTION_FIELDS, type GatewayMessage, type GatewayRequest } from '../types';
import { responsesWireFields } from './ResponsesFrontend';

/**
 * Fields the ChatGPT-plan preview explicitly rejects. `store` and
 * `previous_response_id` are handled separately for a more precise message.
 * Any other Responses protocol extension is also rejected: the supported
 * standard-text branch cannot represent it, so it must fail closed before any
 * network attempt instead of being silently dropped or reinterpreted.
 */
const CHATGPT_PLAN_REJECTED_FIELDS = new Set([
  'background',
  'conversation',
  'max_output_tokens',
  'max_tool_calls',
  'metadata',
  'moderation',
  'multi_agent',
  'prompt',
  'prompt_cache_retention',
  'safety_identifier',
  'temperature',
  'top_logprobs',
  'top_p',
  'truncation',
  'user',
]);

function chatGptPlanReject(message: string, details: Record<string, unknown>): never {
  throw new GatewayProtocolError(message, {
    code: 'invalid_request',
    status: 400,
    details: {
      provider: 'openai',
      policy: 'chatgpt-plan-responses',
      ...details,
    },
  });
}

/**
 * Encode the documented ChatGPT-plan request.
 *
 * Only the fields the preview route supports are emitted: `model`, full
 * `input`, top-level `instructions`, namespaced tools, `store: false`, and `stream: true`.
 * Nothing Pi would generate (prompt cache keys/retention, output-token limits,
 * temperature, reasoning includes, flat tools) is copied. Unsupported caller
 * semantics fail closed with an `invalid_request` before any network attempt
 * instead of being silently dropped or rewritten.
 */
export function toChatGptPlanResponsesBody(request: GatewayRequest): Record<string, unknown> {
  const source = responsesWireFields(request);
  if (!request.model.trim()) {
    chatGptPlanReject('ChatGPT plan Responses requests require a model', { parameter: 'model' });
  }
  if (request.previousResponseId !== undefined || (source && 'previous_response_id' in source)) {
    chatGptPlanReject(
      'ChatGPT plan Responses does not support previous_response_id; send the full conversation in input',
      { parameter: 'previous_response_id', limitation: 'conversation_state_must_be_in_input' },
    );
  }
  if (request.maxOutputTokens !== undefined || (source && 'max_output_tokens' in source)) {
    chatGptPlanReject(
      'ChatGPT plan Responses does not support max_output_tokens',
      { parameter: 'max_output_tokens' },
    );
  }
  if (request.reasoning !== undefined || (source && 'reasoning' in source)) {
    chatGptPlanReject(
      'ChatGPT plan Responses standard-text support does not accept reasoning options',
      { parameter: 'reasoning', limitation: 'reasoning_options_not_in_standard_text_branch' },
    );
  }
  if (!source && request.tools.length > 0) {
    // A GatewayTool carries no namespace and no Responses wire type, so a
    // function/custom/hosted declaration cannot be moved to an `additional_tools`
    // or namespace item without changing its meaning. Until the source shape can
    // preserve that roundtrip, reject rather than emit an unsupported flat tool.
    chatGptPlanReject(
      'ChatGPT plan Responses cannot declare tools from this request: the source-normalized tool shape lacks the namespace and wire type needed for an additional_tools or namespace item',
      {
        parameter: 'tools',
        limitation: 'source_tool_shape_lacks_namespace_and_wire_type',
      },
    );
  }
  if (source && 'instructions' in source && typeof source.instructions !== 'string') {
    chatGptPlanReject('ChatGPT plan Responses requires string instructions', { parameter: 'instructions' });
  }
  const responsesExtension = request.protocolExtensions.responses ?? {};
  for (const [key, value] of Object.entries(responsesExtension)) {
    if (GATEWAY_CREDENTIAL_SELECTION_FIELDS.some((field) => field === key)) continue;
    if (key === 'store') {
      if (value !== false) {
        chatGptPlanReject(
          'ChatGPT plan Responses requires store:false',
          { parameter: 'store', limitation: 'store_must_be_false' },
        );
      }
      continue;
    }
    if (key === 'previous_response_id') {
      chatGptPlanReject(
        'ChatGPT plan Responses does not support previous_response_id; send the full conversation in input',
        { parameter: 'previous_response_id', limitation: 'conversation_state_must_be_in_input' },
      );
    }
    if (CHATGPT_PLAN_REJECTED_FIELDS.has(key)) {
      chatGptPlanReject(
        `ChatGPT plan Responses does not support ${key}`,
        { parameter: key },
      );
    }
    chatGptPlanReject(
      `ChatGPT plan Responses does not accept the ${key} extension`,
      { parameter: key, limitation: 'unsupported_extension' },
    );
  }
  if (request.messages.length === 0) {
    chatGptPlanReject(
      'ChatGPT plan Responses requires the conversation context in input',
      { parameter: 'input', limitation: 'input_required' },
    );
  }
  const input = source && Array.isArray(source.input)
    ? source.input.map(checkPlanInputItem)
    : request.messages.flatMap(toChatGptPlanInputItem);
  if (source && typeof source.input !== 'string' && !Array.isArray(source.input)) {
    chatGptPlanReject('ChatGPT plan Responses requires string or array input', { parameter: 'input' });
  }
  if (input.length === 0) {
    chatGptPlanReject(
      'ChatGPT plan Responses requires at least one text input item',
      { parameter: 'input', limitation: 'text_input_required' },
    );
  }
  const tools = source && 'tools' in source ? checkPlanTools(source.tools, 'tools', true) : [];
  const namespaces = tools.filter(({ type }) => type === 'namespace' || type === 'web_search');
  const additionalTools = tools.filter(({ type }) => type === 'function' || type === 'custom');
  return {
    model: request.model,
    input: additionalTools.length
      ? [{ role: 'developer', type: 'additional_tools', tools: additionalTools }, ...input]
      : input,
    ...(namespaces.length ? { tools: namespaces } : {}),
    ...(request.instructions ? { instructions: request.instructions } : {}),
    // Always explicit: the plan flow requires both fields on every request.
    store: false,
    stream: true,
  };
}

type PlanWireParameter = 'input' | 'tools';

function planWireInvalid(parameter: PlanWireParameter): never {
  return chatGptPlanReject(`ChatGPT plan Responses does not support this ${parameter} shape`, { parameter });
}

function planRecord(value: unknown, parameter: PlanWireParameter): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) planWireInvalid(parameter);
  return value as Record<string, unknown>;
}

function allowPlanKeys(item: Record<string, unknown>, keys: string[], parameter: PlanWireParameter): void {
  if (Object.keys(item).some((key) => !keys.includes(key))) planWireInvalid(parameter);
}

function checkPlanInputItem(value: unknown): Record<string, unknown> {
  const item = planRecord(value, 'input');
  switch (item.type) {
    case 'additional_tools':
      allowPlanKeys(item, ['type', 'role', 'tools', 'id'], 'input');
      if (item.role !== 'developer') planWireInvalid('input');
      checkPlanTools(item.tools, 'input', false);
      return item;
    case 'function_call':
    case 'custom_tool_call': {
      const payload = item.type === 'function_call' ? 'arguments' : 'input';
      allowPlanKeys(item, ['type', 'id', 'call_id', 'name', 'namespace', 'status', payload], 'input');
      if (!nonEmptyString(item.call_id) || !nonEmptyString(item.name)
        || typeof item[payload] !== 'string') planWireInvalid('input');
      return item;
    }
    case 'function_call_output':
    case 'custom_tool_call_output':
      allowPlanKeys(item, ['type', 'id', 'call_id', 'status', 'output'], 'input');
      if (!nonEmptyString(item.call_id)) planWireInvalid('input');
      checkPlanContent(item.output);
      return item;
    case undefined:
    case 'message':
      allowPlanKeys(item, ['type', 'id', 'role', 'status', 'content'], 'input');
      checkPlanContent(item.content);
      if (item.role === 'system' && item.type === undefined) return { ...item, role: 'developer' };
      if (item.role !== 'user' && item.role !== 'assistant' && item.role !== 'developer') planWireInvalid('input');
      return item;
    default:
      return planWireInvalid('input');
  }
}

function checkPlanContent(value: unknown): void {
  if (typeof value === 'string') return;
  if (!Array.isArray(value) || value.length === 0) planWireInvalid('input');
  for (const part of value) {
    const item = planRecord(part, 'input');
    switch (item.type) {
      case 'input_text':
      case 'output_text':
        allowPlanKeys(item, ['type', 'text', 'annotations'], 'input');
        if (typeof item.text !== 'string') planWireInvalid('input');
        break;
      case 'input_image':
        allowPlanKeys(item, ['type', 'detail', 'image_url', 'file_id'], 'input');
        if (!nonEmptyString(item.image_url) && !nonEmptyString(item.file_id)) planWireInvalid('input');
        break;
      case 'input_file':
        allowPlanKeys(item, ['type', 'file_id', 'file_data', 'file_url', 'filename'], 'input');
        if (![item.file_id, item.file_data, item.file_url].some(nonEmptyString)) planWireInvalid('input');
        break;
      default:
        planWireInvalid('input');
    }
  }
}

function checkPlanTools(value: unknown, parameter: PlanWireParameter, allowNamespace: boolean): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) planWireInvalid(parameter);
  return value.map((raw: unknown) => {
    const item = planRecord(raw, parameter);
    switch (item.type) {
      case 'namespace':
        if (!allowNamespace || !nonEmptyString(item.name) || typeof item.description !== 'string'
          || !Array.isArray(item.tools) || item.tools.length === 0) planWireInvalid(parameter);
        allowPlanKeys(item, ['type', 'name', 'description', 'tools'], parameter);
        checkPlanTools(item.tools, parameter, false);
        break;
      case 'function':
        allowPlanKeys(item, ['type', 'name', 'description', 'parameters', 'strict'], parameter);
        if (!nonEmptyString(item.name)) planWireInvalid(parameter);
        break;
      case 'custom':
        allowPlanKeys(item, ['type', 'name', 'description', 'format'], parameter);
        if (!nonEmptyString(item.name)) planWireInvalid(parameter);
        break;
      case 'web_search':
        if (!allowNamespace) planWireInvalid(parameter);
        allowPlanKeys(item, ['type', 'search_context_size', 'filters', 'user_location', 'external_web_access'], parameter);
        break;
      default:
        planWireInvalid(parameter);
    }
    return item;
  });
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function toChatGptPlanInputItem(message: GatewayMessage): Array<Record<string, unknown>> {
  const index = `input.${message.role}`;
  if (message.role === 'tool') {
    chatGptPlanReject(
      'ChatGPT plan Responses standard-text support does not accept tool-role history',
      { parameter: index, limitation: 'tool_history_not_in_standard_text_branch' },
    );
  }
  if (message.name !== undefined) {
    chatGptPlanReject(
      'ChatGPT plan Responses does not accept message names',
      { parameter: 'input.name' },
    );
  }
  if (message.toolCallId !== undefined) {
    chatGptPlanReject(
      'ChatGPT plan Responses standard-text support does not accept tool call history',
      { parameter: 'input.toolCallId', limitation: 'tool_history_not_in_standard_text_branch' },
    );
  }
  if (message.protocolExtensions && Object.keys(message.protocolExtensions).length > 0) {
    chatGptPlanReject(
      'ChatGPT plan Responses standard-text support does not accept replayed protocol items',
      { parameter: index, limitation: 'replayed_protocol_items_not_in_standard_text_branch' },
    );
  }
  if (message.content.length === 0) {
    chatGptPlanReject(
      'ChatGPT plan Responses requires text content for every input message',
      { parameter: index, limitation: 'text_input_required' },
    );
  }
  if (message.content.some((part) => part.type !== 'text')) {
    chatGptPlanReject(
      'ChatGPT plan Responses standard-text support accepts text input only',
      { parameter: `${index}.content`, limitation: 'non_text_input_not_in_standard_text_branch' },
    );
  }
  // Explicit `{type: "message", role: "system"}` items are rejected by the plan
  // route. A system transcript entry keeps its instruction precedence as a
  // canonical developer message; `request.instructions` stays top-level.
  const wireRole = message.role === 'user'
    ? 'user'
    : message.role === 'assistant'
      ? 'assistant'
      : 'developer';
  return [{
    role: wireRole,
    // `input_text` is valid for every EasyInputMessage role. Assistant history
    // has no provider item id here, so an output message with `output_text`
    // would be a different (and invalid) wire shape.
    content: message.content.map((part) => ({
      type: 'input_text',
      text: part.type === 'text' ? part.text : '',
    })),
  }];
}
