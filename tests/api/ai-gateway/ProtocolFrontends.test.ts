import { describe, expect, it } from 'vitest';
import {
  ChatCompletionsFrontend,
  MessagesFrontend,
  ResponsesFrontend,
} from '../../../src/api/ai-gateway/protocol';
import { responsesWireFields } from '../../../src/api/ai-gateway/protocol/ResponsesFrontend';
import { GatewayProtocolError } from '../../../src/api/ai-gateway/errors';
import { gatewaySseEventName, withGatewaySseEventName, type GatewayEvent } from '../../../src/api/ai-gateway/types';

describe('AI Gateway protocol frontends', () => {
  it('retains original Responses input and tool shapes for upstream contract validation', () => {
    const input = [
      { role: 'user', content: 'Use the local tool.' },
      { type: 'additional_tools', role: 'developer', tools: [{ type: 'function', name: 'lookup' }] },
      { type: 'file_search_call', id: 'search_1' },
    ];
    const tools = [
      { type: 'namespace', name: 'local', description: 'Local tools', tools: [{ type: 'function', name: 'lookup' }] },
      { type: 'file_search' },
    ];
    const request = new ResponsesFrontend().parseRequest({
      model: 'gpt-6.1-sol',
      input,
      tools,
      max_output_tokens: null,
      previous_response_id: null,
      serverPolicy: 'caller-supplied',
    });

    expect(responsesWireFields(request)).toEqual({
      input,
      tools,
      max_output_tokens: null,
      previous_response_id: null,
    });
    expect(request.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'Use the local tool.' }] },
      { role: 'developer', content: [] },
    ]);
    expect(JSON.parse(JSON.stringify(request))).not.toHaveProperty('responsesWireFields');
    expect(responsesWireFields({ ...request })).toBeUndefined();
  });

  it('parses OpenAI Responses requests into the common contract without dropping native fields', () => {
    const request = new ResponsesFrontend().parseRequest({
      model: 'gpt-5.1',
      instructions: 'Be precise.',
      input: [
        {
          role: 'user',
          content: [
            { type: 'input_text', text: 'Describe this image' },
            { type: 'input_image', image_url: 'https://example.test/image.png', detail: 'high' },
          ],
        },
        {
          type: 'function_call',
          call_id: 'call_lookup',
          name: 'lookup',
          arguments: '{"q":"xpod"}',
        },
        {
          type: 'function_call_output',
          call_id: 'call_lookup',
          output: 'tool result',
        },
      ],
      tools: [
        {
          type: 'function',
          name: 'lookup',
          description: 'Lookup a value',
          parameters: { type: 'object', properties: { q: { type: 'string' } } },
        },
      ],
      reasoning: { effort: 'high', summary: 'auto' },
      max_output_tokens: 1234,
      previous_response_id: 'resp_previous',
      stream: true,
      store: false,
      metadata: { project: 'xpod' },
    });

    expect(request).toMatchObject({
      model: 'gpt-5.1',
      instructions: 'Be precise.',
      stream: true,
      previousResponseId: 'resp_previous',
      reasoning: { effort: 'high', exposeSummary: true },
      maxOutputTokens: 1234,
    });
    expect(request.messages[0]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'Describe this image' },
        { type: 'image', imageUrl: 'https://example.test/image.png', detail: 'high' },
      ],
    });
    expect(request.messages.slice(1)).toEqual([
      {
        role: 'assistant',
        content: [],
        protocolExtensions: {
          tool_calls: [{
            id: 'call_lookup',
            type: 'function',
            function: { name: 'lookup', arguments: '{"q":"xpod"}' },
          }],
        },
      },
      {
        role: 'tool',
        content: [{ type: 'text', text: 'tool result' }],
        toolCallId: 'call_lookup',
      },
    ]);
    expect(request.tools[0]).toMatchObject({
      type: 'function',
      name: 'lookup',
      inputSchema: { type: 'object' },
    });
    expect(request.protocolExtensions.responses).toEqual({
      store: false,
      metadata: { project: 'xpod' },
    });
  });

  it('parses Anthropic Messages requests and preserves Anthropic-only fields', () => {
    const request = new MessagesFrontend().parseRequest({
      model: 'claude-sonnet-4.5',
      system: [{ type: 'text', text: 'Use terse output.' }],
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'What is in this file?' },
            {
              type: 'image',
              source: {
                type: 'base64',
                media_type: 'image/png',
                data: 'iVBORw0KGgo=',
              },
            },
          ],
        },
        {
          role: 'assistant',
          content: [{
            type: 'tool_use',
            id: 'tool_read',
            name: 'read_file',
            input: { path: 'fixture.txt' },
          }],
        },
        {
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: 'tool_read',
            content: 'fixture contents',
          }],
        },
      ],
      tools: [
        {
          name: 'read_file',
          description: 'Read a file',
          input_schema: { type: 'object', required: ['path'] },
        },
      ],
      thinking: { type: 'enabled', budget_tokens: 4096 },
      max_tokens: 8192,
      stream: true,
      top_k: 5,
    });

    expect(request.model).toBe('claude-sonnet-4.5');
    expect(request.instructions).toBe('Use terse output.');
    expect(request.reasoning).toEqual({ effort: '4096' });
    expect(request.maxOutputTokens).toBe(8192);
    expect(request.messages[0].content).toEqual([
      { type: 'text', text: 'What is in this file?' },
      {
        type: 'image',
        mediaType: 'image/png',
        data: 'iVBORw0KGgo=',
      },
    ]);
    expect(request.messages.slice(1)).toEqual([
      {
        role: 'assistant',
        content: [],
        protocolExtensions: {
          tool_calls: [{
            id: 'tool_read',
            type: 'function',
            function: { name: 'read_file', arguments: '{"path":"fixture.txt"}' },
          }],
        },
      },
      {
        role: 'tool',
        content: [{ type: 'text', text: 'fixture contents' }],
        toolCallId: 'tool_read',
      },
    ]);
    expect(request.tools[0]).toMatchObject({
      type: 'function',
      name: 'read_file',
      inputSchema: { type: 'object', required: ['path'] },
    });
    expect(request.protocolExtensions.anthropic).toEqual({
      top_k: 5, thinking: { type: 'enabled', budget_tokens: 4096 },
    });
  });

  it('preserves mixed Anthropic user text and tool_result ordering', () => {
    const request = new MessagesFrontend().parseRequest({
      model: 'claude-sonnet-4.5',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'before first tool' },
          {
            type: 'tool_result',
            tool_use_id: 'tool_first',
            content: 'first result',
          },
          { type: 'text', text: 'between tools' },
          {
            type: 'tool_result',
            tool_use_id: 'tool_second',
            content: 'second result',
          },
        ],
      }],
    });

    expect(request.messages).toEqual([
      {
        role: 'user',
        content: [{ type: 'text', text: 'before first tool' }],
      },
      {
        role: 'tool',
        toolCallId: 'tool_first',
        content: [{ type: 'text', text: 'first result' }],
      },
      {
        role: 'user',
        content: [{ type: 'text', text: 'between tools' }],
      },
      {
        role: 'tool',
        toolCallId: 'tool_second',
        content: [{ type: 'text', text: 'second result' }],
      },
    ]);
  });

  it('parses Chat Completions requests with developer/system messages, images, tools and native extensions', () => {
    const request = new ChatCompletionsFrontend().parseRequest({
      model: 'deepseek-chat',
      messages: [
        { role: 'system', content: 'System instruction.' },
        { role: 'developer', content: 'Developer instruction.' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'inspect' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,abc', detail: 'low' } },
          ],
        },
        {
          role: 'assistant',
          content: '',
          tool_calls: [{
            id: 'call_read',
            type: 'function',
            function: { name: 'read_file', arguments: '{"path":"fixture.txt"}' },
          }],
        },
        {
          role: 'tool',
          tool_call_id: 'call_read',
          content: 'fixture contents',
        },
      ],
      tools: [
        {
          type: 'function',
          function: {
            name: 'inspect',
            description: 'Inspect an image',
            parameters: { type: 'object', properties: { image: { type: 'string' } } },
          },
        },
      ],
      reasoning_effort: 'medium',
      max_completion_tokens: 2048,
      stream: true,
      parallel_tool_calls: true,
      response_format: { type: 'json_object' },
    });

    expect(request).toMatchObject({
      model: 'deepseek-chat',
      instructions: 'System instruction.\nDeveloper instruction.',
      stream: true,
      reasoning: { effort: 'medium' },
      maxOutputTokens: 2048,
    });
    expect(request.messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'inspect' },
          { type: 'image', imageUrl: 'data:image/png;base64,abc', detail: 'low' },
        ],
      },
      {
        role: 'assistant',
        content: [],
        protocolExtensions: {
          tool_calls: [{
            id: 'call_read',
            type: 'function',
            function: { name: 'read_file', arguments: '{"path":"fixture.txt"}' },
          }],
        },
      },
      {
        role: 'tool',
        content: [{ type: 'text', text: 'fixture contents' }],
        toolCallId: 'call_read',
      },
    ]);
    expect(request.tools[0]).toMatchObject({
      type: 'function',
      name: 'inspect',
      inputSchema: { type: 'object' },
    });
    expect(request.protocolExtensions.chatCompletions).toEqual({
      parallel_tool_calls: true,
      response_format: { type: 'json_object' },
    });
  });

  it('serializes gateway events for each native protocol and validates completed tool arguments only', () => {
    const events: GatewayEvent[] = [
      { type: 'response.started', id: 'resp_1' },
      { type: 'text.delta', text: '{"not buffered text"' },
      { type: 'reasoning.delta', text: 'reasoning chunk' },
      { type: 'tool.started', callId: 'call_1', name: 'lookup' },
      { type: 'tool.arguments.delta', callId: 'call_1', delta: '{"q":' },
      { type: 'tool.arguments.delta', callId: 'call_1', delta: '"xpod"}' },
      { type: 'tool.completed', callId: 'call_1' },
      {
        type: 'usage',
        usage: {
          inputTokens: 10,
          outputTokens: 7,
          totalTokens: 17,
          cacheReadTokens: 3,
        },
      },
      { type: 'response.completed', finishReason: 'stop' },
    ];

    const responses = new ResponsesFrontend();
    const messages = new MessagesFrontend();
    const chat = new ChatCompletionsFrontend();
    const responsesStream = responses.createEventSerializer();
    const messagesStream = messages.createEventSerializer();
    const chatStream = chat.createEventSerializer({ model: 'unknown', includeUsage: true });

    const responseFrames = events.flatMap(
      (event) => [responsesStream.serializeEvent(event)].flat() as Array<Record<string, unknown>>,
    );
    expect(responseFrames.map((frame) => frame.type)).toEqual([
      'response.created',
      'response.output_item.added',
      'response.content_part.added',
      'response.output_text.delta',
      'response.content_part.done',
      'response.output_item.done',
      'response.output_item.added',
      'response.reasoning_summary_part.added',
      'response.reasoning_summary_text.delta',
      'response.reasoning_summary_part.done',
      'response.output_item.done',
      'response.output_item.added',
      'response.function_call_arguments.delta',
      'response.function_call_arguments.delta',
      'response.function_call_arguments.done',
      'response.output_item.done',
      'response.completed',
    ]);
    expect(responseFrames[0]).toMatchObject({
      type: 'response.created',
      response: {
        id: 'resp_1',
        object: 'response',
        status: 'in_progress',
        model: 'unknown',
        output: [],
      },
    });
    // The reasoning item precedes the tool call and exposes a real summary part,
    // not a bare delta the accumulator cannot route.
    expect(responseFrames[6]).toMatchObject({ output_index: 1, item: { id: 'rs_1', type: 'reasoning', summary: [] } });
    expect(responseFrames[8]).toMatchObject({
      type: 'response.reasoning_summary_text.delta',
      item_id: 'rs_1',
      output_index: 1,
      summary_index: 0,
      delta: 'reasoning chunk',
    });
    expect(responseFrames[11]).toMatchObject({
      type: 'response.output_item.added',
      output_index: 2,
      item: { id: 'fc_call_1', type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '' },
    });
    expect(responseFrames[14]).toMatchObject({
      type: 'response.function_call_arguments.done',
      item_id: 'fc_call_1',
      output_index: 2,
      name: 'lookup',
      arguments: '{"q":"xpod"}',
    });
    // Accounting is carried by the terminal lifecycle object, never a
    // standalone `response.usage` frame the SDK rejects as unknown.
    expect(responseFrames.at(-1)).toMatchObject({
      type: 'response.completed',
      response: {
        id: 'resp_1',
        status: 'completed',
        usage: {
          input_tokens: 10,
          output_tokens: 7,
          total_tokens: 17,
          input_tokens_details: { cached_tokens: 3 },
        },
        output: [
          {
            id: 'msg_0',
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: '{"not buffered text"', annotations: [] }],
          },
          { id: 'rs_1', type: 'reasoning', summary: [{ type: 'summary_text', text: 'reasoning chunk' }] },
          { id: 'fc_call_1', type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{"q":"xpod"}' },
        ],
      },
    });

    const messagesFrames = events.flatMap((event) => messagesStream.serializeEvent(event));
    expect(messagesFrames).toContainEqual({
      type: 'content_block_delta',
      delta: { type: 'input_json_delta', partial_json: '{"q":' },
      index: 2,
    });
    const chatFrames = events.flatMap((event) => [chatStream.serializeEvent(event)].flat());
    expect(chatFrames).toContainEqual({
      id: 'resp_1',
      object: 'chat.completion.chunk',
      created: expect.any(Number),
      model: 'unknown',
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                id: 'call_1',
                type: 'function',
                function: { name: 'lookup', arguments: '' },
              },
            ],
          },
          logprobs: null,
          finish_reason: null,
        },
      ],
    });
    // Canonical terminal chunk: public enum only, then a well-formed usage-only
    // chunk with an empty choice list rather than a bare `{usage}` payload.
    expect(chatFrames.at(-2)).toMatchObject({
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    });
    expect(chatFrames.at(-1)).toEqual({
      id: 'resp_1',
      object: 'chat.completion.chunk',
      created: expect.any(Number),
      model: 'unknown',
      choices: [],
      usage: {
        prompt_tokens: 10,
        completion_tokens: 7,
        total_tokens: 17,
        prompt_tokens_details: { cached_tokens: 3 },
      },
    });

    const invalid = new ChatCompletionsFrontend();
    const invalidSerializer = invalid.createEventSerializer();
    invalidSerializer.serializeEvent({ type: 'tool.started', callId: 'bad_call', name: 'bad' });
    invalidSerializer.serializeEvent({ type: 'tool.arguments.delta', callId: 'bad_call', delta: '{"broken":' });
    expect(() => invalidSerializer.serializeEvent({ type: 'tool.completed', callId: 'bad_call' }))
      .toThrow(GatewayProtocolError);
  });

  it('requires tool argument deltas to follow tool start within an isolated event serializer', () => {
    const chat = new ChatCompletionsFrontend();
    const stream = chat.createEventSerializer();

    expect(() => stream.serializeEvent({ type: 'tool.arguments.delta', callId: 'missing', delta: '{}' }))
      .toThrow(GatewayProtocolError);
    expect(() => stream.serializeEvent({ type: 'tool.completed', callId: 'missing' }))
      .toThrow(GatewayProtocolError);
  });

  it('clears tool state after completion and response completion so repeated call IDs work in sequential streams', () => {
    const frontend = new ResponsesFrontend();
    const firstStream = frontend.createEventSerializer();
    firstStream.serializeEvent({ type: 'response.started', id: 'resp_1' });
    firstStream.serializeEvent({ type: 'tool.started', callId: 'call_repeat', name: 'lookup' });
    firstStream.serializeEvent({ type: 'tool.arguments.delta', callId: 'call_repeat', delta: '{"q":"one"}' });
    firstStream.serializeEvent({ type: 'tool.completed', callId: 'call_repeat' });
    expect(() => firstStream.serializeEvent({ type: 'tool.arguments.delta', callId: 'call_repeat', delta: '{}' }))
      .toThrow(GatewayProtocolError);
    firstStream.serializeEvent({ type: 'response.completed', finishReason: 'stop' });

    const secondStream = frontend.createEventSerializer();
    secondStream.serializeEvent({ type: 'response.started', id: 'resp_2' });
    secondStream.serializeEvent({ type: 'tool.started', callId: 'call_repeat', name: 'lookup' });
    secondStream.serializeEvent({ type: 'tool.arguments.delta', callId: 'call_repeat', delta: '{"q":"two"}' });
    expect(secondStream.serializeEvent({ type: 'tool.completed', callId: 'call_repeat' }))
      .toEqual([
        {
          type: 'response.function_call_arguments.done',
          item_id: 'fc_call_repeat',
          output_index: 0,
          name: 'lookup',
          arguments: '{"q":"two"}',
        },
        {
          type: 'response.output_item.done',
          output_index: 0,
          item: {
            id: 'fc_call_repeat',
            type: 'function_call',
            call_id: 'call_repeat',
            name: 'lookup',
            arguments: '{"q":"two"}',
            status: 'completed',
          },
        },
      ]);
    // The completed tool is not closed twice by the terminal event.
    const terminal = [secondStream.serializeEvent({ type: 'response.completed', finishReason: 'tool_calls' })].flat();
    expect(terminal.map((frame) => frame.type)).toEqual(['response.completed']);
  });

  it('reports Chat Completions usage on a canonical usage-only chunk after the finish chunk', () => {
    const chat = new ChatCompletionsFrontend().createEventSerializer({
      model: 'gpt-5',
      includeUsage: true,
    });
    chat.serializeEvent({ type: 'response.started', id: 'chatcmpl_usage' });
    chat.serializeEvent({ type: 'text.delta', text: 'hi' });
    // Usage is never a standalone `{usage}` frame; it is held for the terminal
    // metrics chunk so the SDK can read `choices` unconditionally.
    expect(chat.serializeEvent({
      type: 'usage',
      usage: {
        inputTokens: 11,
        outputTokens: 13,
        totalTokens: 24,
        cacheReadTokens: 5,
      },
    })).toEqual([]);
    const frames = [chat.serializeEvent({ type: 'response.completed', finishReason: 'stop' })].flat();

    expect(frames).toHaveLength(2);
    expect(frames[0]).toMatchObject({
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    });
    expect(frames[1]).toEqual({
      id: 'chatcmpl_usage',
      object: 'chat.completion.chunk',
      created: expect.any(Number),
      model: 'gpt-5',
      choices: [],
      usage: {
        prompt_tokens: 11,
        completion_tokens: 13,
        total_tokens: 24,
        prompt_tokens_details: { cached_tokens: 5 },
      },
    });
  });

  it('maps every normalized terminal reason to a public Chat finish_reason and omits unrequested usage', () => {
    const cases: Array<[string, string]> = [
      ['stop', 'stop'],
      ['completed', 'stop'],
      ['end_turn', 'stop'],
      ['tool_calls', 'tool_calls'],
      ['tool_use', 'tool_calls'],
      ['length', 'length'],
      ['max_tokens', 'length'],
      ['content_filter', 'content_filter'],
    ];
    for (const [finishReason, expected] of cases) {
      const serializer = new ChatCompletionsFrontend().createEventSerializer({ model: 'gpt-5' });
      serializer.serializeEvent({ type: 'response.started', id: 'chatcmpl_stop' });
      serializer.serializeEvent({ type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } });
      const frames = [serializer.serializeEvent({ type: 'response.completed', finishReason })].flat();
      expect(frames).toHaveLength(1);
      expect(frames[0]).toMatchObject({ choices: [{ index: 0, finish_reason: expected }] });
    }
    const serializer = new ChatCompletionsFrontend().createEventSerializer({ model: 'gpt-5' });
    serializer.serializeEvent({ type: 'response.started', id: 'chatcmpl_bad' });
    expect(() => serializer.serializeEvent({ type: 'response.completed', finishReason: 'other' }))
      .toThrow(GatewayProtocolError);
  });

  it('normalizes non-array Responses input only once', () => {
    let textReads = 0;
    const input = {};
    Object.defineProperty(input, 'text', {
      enumerable: true,
      get() {
        textReads += 1;
        return 'single pass';
      },
    });
    Object.defineProperty(input, 'type', {
      enumerable: true,
      value: 'input_text',
    });

    const request = new ResponsesFrontend().parseRequest({
      model: 'gpt-5.1',
      input,
    });

    expect(request.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'single pass' }] }]);
    expect(textReads).toBe(1);
  });

  it('serializes a complete named Messages conversation with ordered, noncolliding block indexes', () => {
    const serializer = new MessagesFrontend().createEventSerializer({ model: 'claude-sonnet-4-5-20250929' });
    const events: GatewayEvent[] = [
      { type: 'response.started', id: 'msg_1' },
      { type: 'reasoning.delta', text: 'let me think' },
      { type: 'reasoning.signature', provider: 'anthropic', signature: 'sig_1' },
      { type: 'text.delta', text: 'first ' },
      { type: 'text.delta', text: 'answer' },
      { type: 'tool.started', callId: 'tool_1', name: 'lookup' },
      { type: 'tool.arguments.delta', callId: 'tool_1', delta: '{"n":' },
      { type: 'tool.arguments.delta', callId: 'tool_1', delta: '1}' },
      { type: 'tool.completed', callId: 'tool_1' },
      { type: 'usage', usage: { inputTokens: 3, outputTokens: 2, cacheReadTokens: 7, cacheWriteTokens: 11 } },
      { type: 'response.completed', finishReason: 'tool_use' },
    ];
    const frames = events.flatMap((event) => {
      const serialized = serializer.serializeEvent(event);
      return Array.isArray(serialized) ? serialized : [serialized];
    });

    expect(frames.map((frame) => gatewaySseEventName(frame))).toEqual([
      'message_start',
      'content_block_start',
      'content_block_delta',
      'content_block_delta',
      'content_block_stop',
      'content_block_start',
      'content_block_delta',
      'content_block_delta',
      'content_block_stop',
      'content_block_start',
      'content_block_delta',
      'content_block_delta',
      'content_block_stop',
      'message_delta',
      'message_stop',
    ]);
    expect(frames.map((frame) => frame.type)).toEqual(frames.map((frame) => gatewaySseEventName(frame)));
    expect(frames[0]).toMatchObject({
      message: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-5-20250929',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    });
    expect(frames[1]).toMatchObject({ index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } });
    expect(frames[5]).toMatchObject({ index: 1, content_block: { type: 'text', text: '' } });
    expect(frames[9]).toMatchObject({
      index: 2,
      content_block: { type: 'tool_use', id: 'tool_1', name: 'lookup', input: {} },
    });
    expect(frames[13]).toEqual({
      type: 'message_delta',
      delta: { stop_reason: 'tool_use', stop_sequence: null },
      usage: {
        input_tokens: 3,
        output_tokens: 2,
        cache_read_input_tokens: 7,
        cache_creation_input_tokens: 11,
      },
    });
    expect(frames[14]).toEqual({ type: 'message_stop' });
    // The event name is protocol-owned metadata and never leaks into the JSON body.
    expect(JSON.parse(JSON.stringify(frames[0]))).not.toHaveProperty('event');
    expect(serializer.doneMarker).toBe(false);
  });

  it('starts Chat content with the assistant role and keeps every frame a valid chunk', () => {
    const serializer = new ChatCompletionsFrontend().createEventSerializer({ model: 'gpt-5' });
    const frames = [
      serializer.serializeEvent({ type: 'text.delta', text: 'answer' }),
    ].flat();

    expect(frames).toHaveLength(2);
    expect(frames[0]).toMatchObject({ choices: [{ index: 0, delta: { role: 'assistant' } }] });
    expect(frames[1]).toMatchObject({ choices: [{ index: 0, delta: { content: 'answer' } }] });
    for (const frame of frames) {
      expect(frame).toMatchObject({ object: 'chat.completion.chunk', model: 'gpt-5' });
      expect(Array.isArray(frame.choices)).toBe(true);
    }
  });

  it('keeps a duplicate Responses start from changing the accumulated identity', () => {
    const serializer = new ResponsesFrontend().createEventSerializer({ model: 'gpt-5' });
    expect([serializer.serializeEvent({ type: 'response.started', id: 'resp_first' })].flat())
      .toMatchObject([{ type: 'response.created', response: { id: 'resp_first' } }]);
    expect(serializer.serializeEvent({ type: 'response.started', id: 'resp_second' })).toEqual([]);
    const frames = [serializer.serializeEvent({ type: 'response.completed', finishReason: 'stop' })].flat();
    expect(frames.at(-1)).toMatchObject({ response: { id: 'resp_first', status: 'completed' } });
  });

  it('reports a native output limit as Responses incomplete with the surviving text and usage', () => {
    const serializer = new ResponsesFrontend().createEventSerializer({ model: 'gpt-5' });
    const events: GatewayEvent[] = [
      { type: 'response.started', id: 'resp_max' },
      { type: 'text.delta', text: 'partial answer' },
      { type: 'usage', usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } },
      { type: 'response.completed', finishReason: 'max_tokens' },
    ];
    const frames = events.flatMap((event) => [serializer.serializeEvent(event)].flat());

    // No standalone usage event exists in the supported Responses schema.
    expect(frames.some((frame) => frame.type === 'response.usage')).toBe(false);
    expect(frames.at(-1)).toMatchObject({
      type: 'response.incomplete',
      response: {
        id: 'resp_max',
        status: 'incomplete',
        incomplete_details: { reason: 'max_output_tokens' },
        usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
        output: [{
          id: 'msg_0',
          type: 'message',
          role: 'assistant',
          status: 'incomplete',
          content: [{ type: 'output_text', text: 'partial answer', annotations: [] }],
        }],
      },
    });
    // Both the announced item and the finished item expose the same identity,
    // and only the narrative still open at truncation becomes incomplete.
    expect(frames[1]).toMatchObject({
      type: 'response.output_item.added',
      item: { id: 'msg_0', type: 'message', status: 'in_progress' },
    });
    expect(frames.find((frame) => frame.type === 'response.content_part.done'))
      .toMatchObject({ item_id: 'msg_0', part: { type: 'output_text', annotations: [] } });
    expect(frames.find((frame) => frame.type === 'response.output_item.done'))
      .toMatchObject({ item: { id: 'msg_0', status: 'incomplete' } });
  });

  it('keeps an earlier completed item completed while the open item is truncated', () => {
    const serializer = new ResponsesFrontend().createEventSerializer({ model: 'gpt-5' });
    const events: GatewayEvent[] = [
      { type: 'response.started', id: 'resp_mixed' },
      { type: 'reasoning.delta', text: 'settled reasoning', blockIndex: 0 },
      { type: 'text.delta', text: 'partial answer' },
      { type: 'response.completed', finishReason: 'length' },
    ];
    const frames = events.flatMap((event) => [serializer.serializeEvent(event)].flat());

    const done = frames.filter((frame) => frame.type === 'response.output_item.done');
    expect(done.map((frame) => (frame.item as Record<string, unknown>).status)).toEqual(['completed', 'incomplete']);
    expect(frames.at(-1)).toMatchObject({
      type: 'response.incomplete',
      response: {
        output: [
          { id: 'rs_0', type: 'reasoning', status: 'completed' },
          { id: 'msg_1', type: 'message', status: 'incomplete' },
        ],
      },
    });
  });

  it('keeps consecutive native thinking blocks and their own signatures on distinct Messages indexes', () => {
    const serializer = new MessagesFrontend().createEventSerializer({ model: 'claude-sonnet-4-5' });
    const events: GatewayEvent[] = [
      { type: 'response.started', id: 'msg_two_thinking' },
      { type: 'reasoning.delta', text: 'first thought', blockIndex: 0 },
      { type: 'reasoning.signature', provider: 'anthropic', signature: 'sig_first', blockIndex: 0 },
      { type: 'reasoning.delta', text: 'second thought', blockIndex: 1 },
      { type: 'reasoning.signature', provider: 'anthropic', signature: 'sig_second', blockIndex: 1 },
      { type: 'text.delta', text: 'answer' },
      { type: 'response.completed', finishReason: 'stop' },
    ];
    const frames = events
      .flatMap((event) => [serializer.serializeEvent(event)].flat())
      .filter((frame) => frame.type === 'content_block_start'
        || frame.type === 'content_block_delta'
        || frame.type === 'content_block_stop');

    expect(frames.filter((frame) => frame.type === 'content_block_start').map((frame) => frame.index)).toEqual([0, 1, 2]);
    expect(frames.filter((frame) => frame.type === 'content_block_stop').map((frame) => frame.index)).toEqual([0, 1, 2]);
    expect(frames.filter((frame) => frame.type === 'content_block_delta'
      && (frame.delta as Record<string, unknown>).type === 'signature_delta').map((frame) => ({
      index: frame.index,
      signature: (frame.delta as Record<string, unknown>).signature,
    }))).toEqual([
      { index: 0, signature: 'sig_first' },
      { index: 1, signature: 'sig_second' },
    ]);
  });

  it('keeps repeated tool calls on distinct Messages indexes and never reuses a closed block', () => {
    const serializer = new MessagesFrontend().createEventSerializer({ model: 'claude-sonnet-4-5' });
    const events: GatewayEvent[] = [
      { type: 'response.started', id: 'msg_repeat' },
      { type: 'text.delta', text: 'before' },
      { type: 'tool.started', callId: 'call_a', name: 'lookup' },
      { type: 'tool.arguments.delta', callId: 'call_a', delta: '{}' },
      { type: 'tool.completed', callId: 'call_a' },
      { type: 'tool.started', callId: 'call_b', name: 'lookup' },
      { type: 'tool.arguments.delta', callId: 'call_b', delta: '{}' },
      { type: 'tool.completed', callId: 'call_b' },
      { type: 'text.delta', text: 'after' },
      { type: 'response.completed', finishReason: 'tool_use' },
    ];
    const frames = events
      .flatMap((event) => [serializer.serializeEvent(event)].flat())
      .filter((frame) => frame.type === 'content_block_start' || frame.type === 'content_block_stop');

    expect(frames.filter((frame) => frame.type === 'content_block_start').map((frame) => frame.index)).toEqual([0, 1, 2, 3]);
    expect(frames.filter((frame) => frame.type === 'content_block_stop').map((frame) => frame.index)).toEqual([0, 1, 2, 3]);
  });

  it('maps every normalized terminal reason to a public Messages stop reason', () => {
    const cases: Array<[string, string]> = [
      ['stop', 'end_turn'],
      ['completed', 'end_turn'],
      ['end_turn', 'end_turn'],
      ['tool_calls', 'tool_use'],
      ['tool_use', 'tool_use'],
      ['length', 'max_tokens'],
      ['max_tokens', 'max_tokens'],
      ['content_filter', 'refusal'],
      ['stop_sequence', 'stop_sequence'],
      ['pause_turn', 'pause_turn'],
    ];
    for (const [finishReason, expected] of cases) {
      const serializer = new MessagesFrontend().createEventSerializer({ model: 'claude-sonnet-4-5' });
      serializer.serializeEvent({ type: 'response.started', id: 'msg_stop' });
      const frames = [serializer.serializeEvent({ type: 'response.completed', finishReason })].flat();
      expect(frames.find((frame) => frame.type === 'message_delta')).toMatchObject({
        delta: { stop_reason: expected },
      });
    }
    const serializer = new MessagesFrontend().createEventSerializer({ model: 'claude-sonnet-4-5' });
    serializer.serializeEvent({ type: 'response.started', id: 'msg_stop' });
    expect(() => serializer.serializeEvent({ type: 'response.completed', finishReason: 'other' }))
      .toThrow(GatewayProtocolError);
  });

  it('frames a late Messages failure as a named, bounded protocol error record', () => {
    const serializer = new MessagesFrontend().createEventSerializer({ model: 'claude-sonnet-4-5' });
    serializer.serializeEvent({ type: 'response.started', id: 'msg_late' });
    serializer.serializeEvent({ type: 'text.delta', text: 'partial' });
    const error = serializer.serializeError!({
      code: 'provider_error',
      message: `controlled\u0000 interruption ${'x'.repeat(600)}`,
      status: 503,
    });
    const frame = Array.isArray(error) ? error[0] : error;

    expect(gatewaySseEventName(frame)).toBe('error');
    expect(frame.type).toBe('error');
    expect(frame.error).toMatchObject({ type: 'overloaded_error' });
    const message = (frame.error as Record<string, unknown>).message as string;
    expect(message.length).toBeLessThanOrEqual(512);
    expect(message).not.toContain('\u0000');
    expect(JSON.stringify(frame)).not.toContain('providerStatusCode');
  });

  it('attaches event names only through the protocol-owned helper', () => {
    const named = withGatewaySseEventName({ type: 'ping' }, 'ping');
    expect(gatewaySseEventName(named)).toBe('ping');
    expect(JSON.stringify(named)).toBe('{"type":"ping"}');
    expect(gatewaySseEventName({ type: 'message_start' })).toBeUndefined();
    // Event names are bounded protocol identifiers, never request/provider text.
    expect(() => withGatewaySseEventName({ type: 'ping' }, 'message_stop\ndata: forged')).toThrow(TypeError);
    expect(() => withGatewaySseEventName({ type: 'ping' }, 'UPPER')).toThrow(TypeError);
  });

  it('does not reopen a Messages envelope on a duplicate start or after message_stop', () => {
    const serializer = new MessagesFrontend().createEventSerializer({ model: 'claude-sonnet-4-5' });
    expect(serializer.serializeEvent({ type: 'response.started', id: 'msg_1' })).toMatchObject({ type: 'message_start' });
    expect(serializer.serializeEvent({ type: 'response.started', id: 'msg_2' })).toEqual([]);
    serializer.serializeEvent({ type: 'text.delta', text: 'answer' });
    serializer.serializeEvent({ type: 'response.completed', finishReason: 'stop' });
    expect([serializer.serializeEvent({ type: 'text.delta', text: 'late' })].flat())
      .toEqual([{ type: 'ping' }]);
    expect(serializer.serializeEvent({ type: 'usage', usage: { inputTokens: 1 } })).toEqual([]);
  });
});
