import { describe, expect, it, vi } from 'vitest';
import { ChatKitService } from '../../../src/api/chatkit/service';
import { toThreadRef } from '../../../src/api/chatkit/types';
import { InMemoryStore, type StoreContext } from '../../../src/api/chatkit/store';
import type { RunExecutionBackend, RunExecutionInput } from '../../../src/api/runs/RunExecutionBackend';

async function collectSseEvents(
  service: ChatKitService<StoreContext>,
  payload: Record<string, unknown>,
  context: StoreContext,
): Promise<any[]> {
  const result = await service.process(JSON.stringify(payload), context);
  if (result.type !== 'streaming') {
    throw new Error(`Expected streaming response, got ${result.type}`);
  }
  const events: any[] = [];
  for await (const chunk of result.stream()) {
    const text = new TextDecoder().decode(chunk);
    for (const line of text.split('\n')) {
      if (line.startsWith('data: {')) {
        events.push(JSON.parse(line.slice(6)));
      }
    }
  }
  return events;
}

describe('ChatKitService Cloud hosted Pi runtime', () => {
  const podWorkspace = 'https://pod.example/alice/';
  const ownerContext: StoreContext = {
    userId: 'https://pod.example/alice/profile/card#me',
    auth: { type: 'solid', webId: 'https://pod.example/alice/profile/card#me' },
  };
  const issuedAiConnection = {
    baseUrl: 'https://api.example/v1',
    apiKey: 'xpod_inv_v1.cloud-hosted-token',
    model: 'gateway-default',
  };

  function createHarness() {
    const store = new InMemoryStore<StoreContext>();
    const backendInputs: RunExecutionInput[] = [];
    const runExecutionBackend: RunExecutionBackend = {
      async *start(input) {
        backendInputs.push(input);
        yield { type: 'text', text: 'Hello ' };
        yield { type: 'text', text: 'from Cloud Pi' };
      },
    };
    const issue = vi.fn(async () => issuedAiConnection);
    const resolveDefaultWorkspace = vi.fn(async () => podWorkspace);
    const service = new ChatKitService<StoreContext>({
      store,
      enableAgentRuntime: true,
      runExecutionBackend,
      aiConnectionInvocationKeyIssuer: { issue },
      requireAiConnectionsInvocationKeyIssuer: true,
      hostedPiRuntime: {
        defaultModel: 'linx-lite',
        resolveDefaultWorkspace,
      },
    });
    return { store, backendInputs, issue, resolveDefaultWorkspace, service };
  }

  it('runs default chat (no metadata.runtime, no params.workspace) on hosted Pi with Pod workspace, invocation aiConnection, default model, and SSE deltas', async () => {
    const { store, backendInputs, issue, resolveDefaultWorkspace, service } = createHarness();

    const events = await collectSseEvents(service, {
      type: 'threads.create',
      params: {
        input: {
          content: [{ type: 'input_text', text: 'Hi from cloud chat' }],
        },
      },
    }, ownerContext);

    expect(events.some((event) => event.type === 'error')).toBe(false);
    const created = events.find((event) => event.type === 'thread.created');
    expect(created?.thread?.workspace).toBe(podWorkspace);

    const deltas = events
      .filter((event) => event.type === 'thread.item.updated' && event.update?.type === 'assistant_message.content_part.text_delta')
      .map((event) => event.update.delta);
    expect(deltas).toEqual(['Hello ', 'from Cloud Pi']);

    const assistantDone = events.find(
      (event) => event.type === 'thread.item.done' && event.item?.type === 'assistant_message',
    );
    expect(assistantDone?.item?.content).toEqual([{ type: 'output_text', text: 'Hello from Cloud Pi' }]);

    expect(resolveDefaultWorkspace).toHaveBeenCalledWith(ownerContext);
    expect(issue).toHaveBeenCalledTimes(1);
    expect(backendInputs).toHaveLength(1);
    expect(backendInputs[0].config).toMatchObject({
      workspace: podWorkspace,
      runner: { protocol: 'pi', type: 'pi' },
      agentConfig: { id: 'assistant', model: 'linx-lite' },
      aiConnection: issuedAiConnection,
    });

    const threads = await store.loadThreads(20, undefined, 'desc', ownerContext);
    expect(threads.data).toHaveLength(1);
    expect(threads.data[0].workspace).toBe(podWorkspace);
  });

  it('lets the assistant of the Pod answer when the deployment offers it', async () => {
    const inputs: RunExecutionInput[] = [];
    const service = new ChatKitService<StoreContext>({
      store: new InMemoryStore<StoreContext>(), enableAgentRuntime: true,
      runExecutionBackend: { async *start(input) { inputs.push(input); yield { type: 'text', text: 'ok' }; } },
      aiConnectionInvocationKeyIssuer: { issue: async () => issuedAiConnection },
      hostedPiRuntime: {
        defaultModel: 'linx-lite', resolveDefaultWorkspace: async () => podWorkspace,
        resolveAgent: async () => ({ id: '__secretary__', permissionMode: 'plan', allowedTools: [ 'pod_read' ], systemPrompt: 'You are Linx.' }),
      },
    });
    await collectSseEvents(service, { type: 'threads.create', params: { input: { content: [ { type: 'input_text', text: 'Hi' } ], inference_options: { model: 'linx' } } } }, ownerContext);
    expect(inputs[0].config.agentConfig).toMatchObject({ id: '__secretary__', model: 'linx', permissionMode: 'plan', allowedTools: [ 'pod_read' ], systemPrompt: 'You are Linx.' });
  });

  it('finishes the answer of the assistant when the page is closed', async () => {
    const store = new InMemoryStore<StoreContext>();
    let goOn = (): void => undefined;
    const pageClosed = new Promise<void>((resolve) => { goOn = resolve; });
    const service = new ChatKitService<StoreContext>({
      store, enableAgentRuntime: true,
      runExecutionBackend: { async *start() { yield { type: 'text', text: 'first ' }; await pageClosed; yield { type: 'text', text: 'second' }; } },
      aiConnectionInvocationKeyIssuer: { issue: async () => issuedAiConnection },
      hostedPiRuntime: { defaultModel: 'linx-lite', resolveDefaultWorkspace: async () => podWorkspace, resolveAgent: async () => ({ id: '__secretary__' }) },
    });
    const result = await service.process(JSON.stringify({ type: 'threads.create', params: { input: { content: [ { type: 'input_text', text: 'Hi' } ] } } }), ownerContext);
    if (result.type !== 'streaming') throw new Error('expected a stream');
    for await (const chunk of result.stream()) {
      if (new TextDecoder().decode(chunk).includes('first ')) break;
    }
    goOn();
    const answer = async () => {
      const [ thread ] = (await store.loadThreads(1, undefined, 'desc', ownerContext)).data;
      return (await store.loadThreadItems(toThreadRef({ thread_id: thread.id }), undefined, 10, 'asc', ownerContext)).data.find(item => item.type === 'assistant_message');
    };
    await vi.waitFor(async () => expect(await answer()).toMatchObject({ status: 'completed', content: [ { text: 'first second' } ] }));
  });

  it('answers a message that another client already wrote, in the same thread', async () => {
    const store = new InMemoryStore<StoreContext>();
    const inputs: RunExecutionInput[] = [];
    const service = new ChatKitService<StoreContext>({
      store, enableAgentRuntime: true,
      runExecutionBackend: { async *start(input) { inputs.push(input); yield { type: 'text', text: 'answer' }; } },
      aiConnectionInvocationKeyIssuer: { issue: async () => issuedAiConnection },
      hostedPiRuntime: { defaultModel: 'linx-lite', resolveDefaultWorkspace: async () => podWorkspace, resolveAgent: async () => ({ id: '__secretary__' }) },
    });
    const thread = { id: 'chat/__secretary__/index.ttl#__default__', status: { type: 'active' as const }, created_at: 1, updated_at: 1 };
    const ref = toThreadRef({ thread_id: thread.id });
    await store.saveThread(thread, ownerContext);
    const write = (type: 'user_message' | 'assistant_message', id: string, text: string, at: number) => store.addThreadItem(ref, {
      id, thread_id: thread.id, type, created_at: at, ...(type === 'user_message' ? { content: [ { type: 'input_text', text } ] } : { status: 'completed', content: [ { type: 'output_text', text } ] }),
    } as never, ownerContext);
    await write('user_message', 'm1', 'first', 1);
    await write('assistant_message', 'm2', 'first answer', 2);
    await write('user_message', 'm3', 'second', 3);

    await collectSseEvents(service, { type: 'threads.retry_after_item', params: { thread_id: thread.id, item_id: 'm3', inference_options: { model: 'linx' } } }, ownerContext);

    expect(inputs[0]).toMatchObject({ prompt: 'second', config: { agentConfig: { id: '__secretary__', model: 'linx' } } });
    expect(inputs[0].conversation.map(({ text }) => text)).toEqual([ 'first', 'first answer' ]);
    const items = (await store.loadThreadItems(ref, undefined, 10, 'asc', ownerContext)).data;
    expect(items.filter(item => item.type === 'user_message')).toHaveLength(2);
    expect(items.at(-1)).toMatchObject({ type: 'assistant_message', status: 'completed', content: [ { text: 'answer' } ] });
    expect(items.at(-1)!.created_at).toBeGreaterThan(3);
  });

  it('allows explicit metadata.runtime Pi declaration without localStart when hostedPiRuntime is enabled', async () => {
    const { store, backendInputs, issue, service } = createHarness();

    const events = await collectSseEvents(service, {
      type: 'threads.create',
      metadata: {
        runtime: {
          runner: { type: 'pi', protocol: 'pi' },
        },
      },
      params: {
        input: {
          content: [{ type: 'input_text', text: 'Run declared pi in cloud' }],
        },
      },
    }, ownerContext);

    expect(events.some((event) => event.type === 'error')).toBe(false);
    expect(issue).toHaveBeenCalledTimes(1);
    expect(backendInputs).toHaveLength(1);
    expect(backendInputs[0].config).toMatchObject({
      workspace: podWorkspace,
      runner: { protocol: 'pi', type: 'pi' },
      aiConnection: issuedAiConnection,
    });

    const threads = await store.loadThreads(20, undefined, 'desc', ownerContext);
    expect(threads.data).toHaveLength(1);
    expect(threads.data[0].workspace).toBe(podWorkspace);
  });

  it('overrides model and thinkingLevel on threads.add_user_message with inference_options while preserving aiConnection', async () => {
    const { backendInputs, issue, service } = createHarness();

    const createEvents = await collectSseEvents(service, {
      type: 'threads.create',
      params: {
        input: {
          content: [{ type: 'input_text', text: 'First turn' }],
        },
      },
    }, ownerContext);
    const threadId = createEvents.find((event) => event.type === 'thread.created')?.thread?.id as string;
    expect(threadId).toBeTruthy();

    const followUpEvents = await collectSseEvents(service, {
      type: 'threads.add_user_message',
      params: {
        thread_id: threadId,
        input: {
          content: [{ type: 'input_text', text: 'Second turn with deep reasoning' }],
          inference_options: {
            model: 'linx',
            reasoning_effort: 'high',
          },
        },
      },
    }, ownerContext);

    expect(followUpEvents.some((event) => event.type === 'error')).toBe(false);
    expect(issue).toHaveBeenCalledTimes(2);
    expect(backendInputs).toHaveLength(2);
    expect(backendInputs[1].config).toMatchObject({
      workspace: podWorkspace,
      runner: { protocol: 'pi', type: 'pi' },
      agentConfig: {
        id: 'assistant',
        model: 'linx',
        thinkingLevel: 'high',
      },
      aiConnection: issuedAiConnection,
    });
  });

  it('still refuses declared ACP executors without host capability even when hostedPiRuntime is enabled', async () => {
    const { store, backendInputs, service } = createHarness();

    const events = await collectSseEvents(service, {
      type: 'threads.create',
      metadata: {
        runtime: {
          runner: { type: 'claude', protocol: 'acp' },
        },
      },
      params: {
        input: {
          content: [{ type: 'input_text', text: 'Try ACP in cloud' }],
        },
      },
    }, ownerContext);

    expect(backendInputs).toHaveLength(0);
    expect((await store.loadThreads(20, undefined, 'desc', ownerContext)).data).toEqual([]);
    expect(events).toContainEqual(expect.objectContaining({
      type: 'error',
      error: expect.objectContaining({
        message: expect.stringContaining('verified execution device'),
      }),
    }));
  });
});
