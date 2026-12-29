/** Scripted fixture only: exercises real Pi tools, never a model-quality acceptance test. */
type Message = {
  role: string;
  content?: string | { type: string; text?: string }[] | null;
  tool_call_id?: string;
  tool_calls?: { id: string; function: { name: string; arguments: string } }[];
};
const text = (message: Message): string => typeof message.content === 'string'
  ? message.content : (message.content ?? []).map(part => part.text ?? '').join('\n');

export function scriptedHandoffModel() {
  const model = 'scripted-handoff-fixture';
  const endpoint = 'http://scripted-handoff.invalid/v1';
  const calls: { status: number; session: string | null }[] = [];
  const sessions = new Map<string, string>();
  return {
    model, calls,
    invocationKeys: { issue: async () => ({ baseUrl: endpoint, apiKey: 'scripted-fixture-only', model }) },
    gateway: {
      canonicalBaseUrl: endpoint,
      runtimeBaseUrl: endpoint,
      async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
        const request = new Request(input, init);
        if (request.url !== `${endpoint}/chat/completions` || request.method !== 'POST') {
          throw new Error('Unexpected scripted fixture request');
        }
        const session = request.headers.get('x-opencode-session');
        if (!session) throw new Error('Scripted fixture requires a Pi session');
        const body = await request.json() as {
          messages: Message[]; stream?: boolean; model?: string;
          tools?: { function: { name: string } }[];
        };
        if (body.model !== model || !Array.isArray(body.messages)) throw new Error('Unexpected scripted model payload');
        const messages = body.messages;
        const instruction = messages.filter(item => item.role === 'user').map(text).join('\n');
        const filenames = ['implementation.txt', 'verification.txt'].filter(file => instruction.includes(file));
        if (filenames.length !== 1) throw new Error('Expected exactly one synthetic Worker assignment');
        const file = filenames[0];
        if (!sessions.has(session)) {
          if (sessions.size >= 2 || [...sessions.values()].includes(file)) throw new Error('Unexpected additional Worker session');
          sessions.set(session, file);
        }
        if (sessions.get(session) !== file) throw new Error('Worker assignment changed');

        // Derive progress from completed tool results, so repeated HTTP requests do not
        // advance the script or invent receipts. Empty polls simply poll again (120s
        // per call is the actual tool limit, allowing takeover waits longer than 180s).
        const completed = new Map<string, { name: string; args: Record<string, unknown>; result: string }>();
        const issued = new Map<string, { name: string; args: Record<string, unknown> }>();
        for (const message of messages) {
          for (const call of message.tool_calls ?? []) {
            issued.set(call.id, { name: call.function.name, args: JSON.parse(call.function.arguments) });
          }
          if (message.role === 'tool' && message.tool_call_id) {
            const call = issued.get(message.tool_call_id);
            if (!call) throw new Error('Unmatched real tool result');
            completed.set(message.tool_call_id, { ...call, result: text(message) });
          }
        }
        const inbox: { messageId: string; text: string }[] = [];
        for (const call of completed.values()) {
          if (call.name !== 'read_worker_messages') continue;
          const result = JSON.parse(call.result) as { messages?: { messageId: string; text: string }[] };
          if (!Array.isArray(result.messages)) throw new Error('Invalid real inbox result');
          for (const item of result.messages) {
            if (typeof item.messageId !== 'string' || typeof item.text !== 'string') throw new Error('Invalid inbox message');
            inbox.push(item);
          }
        }
        const question = inbox.find(item => item.messageId === 'output-path' && item.text.includes(file));
        const replied = question && [...completed.values()].some(call => call.name === 'reply_worker_message'
          && call.args.messageId === question.messageId && call.args.reply === file && call.result.includes('Reply recorded.'));
        const begin = inbox.some(item => item.messageId === 'finish' && /^BEGIN\b/u.test(item.text));
        const writeResult = [...completed.values()].find(call => call.name === 'write_workspace_file');
        if (writeResult && !(writeResult.result.startsWith(`Created ${file} (`)
          || writeResult.result.startsWith(`Replaced ${file} (`))) throw new Error('Real workspace write did not succeed');
        const written = Boolean(writeResult);
        let name: string | undefined;
        let args: Record<string, unknown> = {};
        // Each phase advances only from completed real tool results. A failed read
        // (including a missing Run/404) is a hard fixture failure, never a retry.
        const results = [...completed.values()];
        const revision = begin ? 2 : 1;
        const reads = results.filter(call => call.name === 'read_worker_specification');
        const acknowledgements = results.filter(call => call.name === 'acknowledge_worker_specification');
        const read = reads[revision - 1];
        const ack = acknowledgements[revision - 1];
        if (!read) {
          name = 'read_worker_specification';
        } else {
          const [header, ...content] = read.result.split('\n');
          const observed = JSON.parse(header) as { specRevision: number; specEtag: string };
          if (observed.specRevision !== revision || typeof observed.specEtag !== 'string'
            || !/^"[^"\r\n]+"$/u.test(observed.specEtag)
            || !content.join('\n').includes('For this handoff fixture')
            || (revision === 2) !== content.join('\n').includes('REVISION TWO')) {
            throw new Error('The real specification read did not return the expected complete version');
          }
          if (!ack) {
            name = 'acknowledge_worker_specification';
            args = { specRevision: observed.specRevision, specEtag: observed.specEtag };
          } else {
            const confirmed = JSON.parse(ack.result) as { acknowledged: boolean; specRevision: number; specEtag: string };
            if (confirmed.acknowledged !== true || confirmed.specRevision !== revision
              || confirmed.specEtag !== observed.specEtag || ack.args.specRevision !== revision
              || ack.args.specEtag !== observed.specEtag) {
              throw new Error('The real acknowledgement did not confirm this Worker read');
            }
          }
        }
        if (!name) {
          if (written) {
            if (!replied || !begin) throw new Error('Unexpected write before real BEGIN receipt');
          } else if (!replied && question) {
            name = 'reply_worker_message'; args = { messageId: question.messageId, reply: file };
          } else if (replied && begin) {
            name = 'write_workspace_file';
            args = { path: file, content: `Scripted control-plane fixture (${file}).\n1. Preserve the original Worker Run and attempt.\n2. Reconcile controller recovery before replaying work.\n3. Verify unique output and independent evidence.\n` };
          } else {
            name = 'read_worker_messages'; args = { waitSeconds: 120 };
          }
        }
        if (name && !body.tools?.some(tool => tool.function.name === name)) throw new Error(`Real Pi tool missing: ${name}`);
        const id = `scripted-${messages.length}`;
        const toolCall = name ? { id: `call-${messages.length}`, type: 'function', function: { name, arguments: JSON.stringify(args) } } : undefined;
        const finish = name ? 'tool_calls' : 'stop';
        const message = toolCall
          ? { role: 'assistant', content: null, tool_calls: [toolCall] }
          : { role: 'assistant', content: 'Scripted fixture completed after the real BEGIN message and workspace tool.' };
        const common = { id, created: 0, model };
        calls.push({ status: 200, session });
        if (!body.stream) return Response.json({ ...common, object: 'chat.completion', choices: [{ index: 0, message, finish_reason: finish }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
        const delta = toolCall
          ? { role: 'assistant', tool_calls: [{ index: 0, ...toolCall }] }
          : message;
        const chunks = [
          { ...common, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: null }] },
          { ...common, object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: finish }] },
        ];
        return new Response(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n', {
          headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
        });
      },
    },
  };
}
