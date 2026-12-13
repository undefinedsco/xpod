import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai';
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import { createRegistry } from '@earendil-works/pi-durable';
import { createLocalPiChatStart, createLocalPiChatTurn, createLocalPiThreadHistory } from '../../src/api/chatkit/LocalPiThreadHistory';
import type { LocalChatKitStart } from '../../src/api/chatkit/LocalPiThreadHistory';
import { ChatKitService } from '../../src/api/chatkit/service';
import { InMemoryStore } from '../../src/api/chatkit/store';
import type { StoreContext } from '../../src/api/chatkit/store';
import { LocalRunDispatchStore } from '../../src/api/runs/LocalRunDispatchStore';
import { PiDurableHarnessHost } from '../../src/api/runs/PiDurableHarnessHost';
import { RunProjectionOutbox } from '../../src/api/runs/RunProjectionOutbox';
import type { RunExecutionInput } from '../../src/api/runs/RunExecutionBackend';
import { resolveDataResource } from '../../src/api/runs/store';
import { getSqliteRuntime } from '../../src/storage/SqliteRuntime';

it.each([false, true])('starts and continues the same local ChatKit Thread with legacy history selected=%s', async importHistory => {
  const scratch = path.resolve('.test-data/pi-d2');
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(path.join(scratch, 'chatkit-'));
  const database = getSqliteRuntime().openDatabase(path.join(root, 'dispatch.sqlite'));
  const scope = { webId: 'https://pod.example/profile#me', podIri: 'https://pod.example/', deviceId: 'fixture-device' };
  const workspace = 'https://pod.example/work/';
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  let host: PiDurableHarnessHost | undefined;
  try {
    const dispatch = new LocalRunDispatchStore(database, scope);
    const opened = await PiDurableHarnessHost.open({
      storageDir: path.join(root, 'harness'),
      models,
      registry: createRegistry(),
      localRunDevice: () => ({
        dispatch,
        outbox: new RunProjectionOutbox(database, scope),
        syncNextProjection: async () => false,
        configureConversation: async conversation => {
          await conversation.configure({ model: { provider: model.provider, modelId: model.id } }, BACKGROUND_CONTEXT);
        },
      }),
    }, BACKGROUND_CONTEXT);
    host = opened.host;
    const device = opened.localRuns!;
    faux.setResponses([fauxAssistantMessage('prior answer'), fauxAssistantMessage('follow-up answer')]);
    const store = new InMemoryStore();
    const legacyThread = 'chat/default/index.ttl#legacy';
    const selected = 'chat/default/2026/11/25/messages.ttl#user-message';
    if (importHistory) {
      await store.saveThread({ id: legacyThread, status: { type: 'active' }, created_at: 100, updated_at: 100 }, {});
      await store.addThreadItem({ thread_id: legacyThread }, {
        id: selected, thread_id: legacyThread, type: 'user_message', created_at: 100,
        content: [{ type: 'input_text', text: 'selected legacy context' }],
      }, {});
    }
    const threadWrites = vi.spyOn(store, 'saveThread');
    const writes = vi.spyOn(store, 'addThreadItem');
    const readLegacy = vi.spyOn(store, 'loadThreadItems');
    const loadOriginalItem = store.loadItem.bind(store);
    const readSource = vi.spyOn(store, 'loadItem');
    const resolve = async (thread: { thread_id: string }) =>
      ({ threadIri: resolveDataResource(scope.podIri, thread.thread_id), scope, device });
    const open = vi.fn(async () => device);
    const chat = new ChatKitService({
      store,
      localHistory: createLocalPiThreadHistory(resolve),
      localTurn: createLocalPiChatTurn(resolve),
      localStart: createLocalPiChatStart(async () => ({ workspace, runner: 'pi:pi', scope, open })),
    });
    const initial = {
      type: 'threads.create',
      metadata: { privateDescription: 'never persisted by the local first turn' },
      params: {
        workspace,
        input: { request_id: 'first-key', content: [{ type: 'input_text', text: 'first question' }] },
        ...(importHistory ? { handoff: { source_thread_id: legacyThread, item_ids: [selected] } } : {}),
      },
    };
    const blank = { ...initial, params: {
      ...initial.params, input: { request_id: 'blank', content: [{ type: 'input_text', text: ' ' }] },
    } };
    expect(await responseText(blank)).toContain('The local turn requires text');
    expect(open).not.toHaveBeenCalled();
    if (importHistory) {
      // Two Pods may use the same relative Thread id. The projected item
      // still has to come from the selected Pod.
      readSource.mockResolvedValueOnce({
        id: selected, thread_id: resolveDataResource('https://other.example/', legacyThread),
        type: 'user_message', created_at: 100, content: [{ type: 'input_text', text: 'other Pod' }],
      });
      const other = { ...initial, params: { ...initial.params, input: { ...initial.params.input, request_id: 'other-pod' } } };
      expect(await responseText(other)).toContain('Select user or assistant text');
      expect(faux.state.callCount).toBe(0);
      readSource.mockClear();
    }
    const openedStream = await chat.process(JSON.stringify(initial), {});
    if (openedStream.type !== 'streaming') throw new Error('Expected a ChatKit stream');
    const iterator = openedStream.stream()[Symbol.asyncIterator]();
    let firstResponse: Promise<IteratorResult<Uint8Array>>;
    if (importHistory) {
      let reading = (): void => {};
      let release = (): void => {};
      const readStarted = new Promise<void>(resolve => { reading = resolve; });
      const readReleased = new Promise<void>(resolve => { release = resolve; });
      readSource.mockImplementation(async (...args) => {
        reading();
        await readReleased;
        return loadOriginalItem(...args);
      });
      firstResponse = iterator.next();
      await readStarted;
      try {
        const changed = { ...initial, params: { ...initial.params, handoff: undefined } };
        expect(await responseText(changed)).toContain('different history selection was already reserved');
        expect(faux.state.callCount).toBe(0);
      } finally {
        release();
      }
    } else {
      firstResponse = iterator.next();
    }
    const prefix = await firstResponse;
    expect(prefix.done).toBeFalsy();
    const created = JSON.parse(new TextDecoder().decode(prefix.value).slice('data: '.length));
    const thread = created.thread.id as string;
    expect(created).toEqual({
      type: 'thread.created',
      thread: {
        id: expect.stringMatching(/^chat\/default\/index\.ttl#thread_/),
        parent: 'chat/default/index.ttl#this', workspace, status: { type: 'active' }, reconcilerOwner: 'client',
        created_at: expect.any(Number), updated_at: expect.any(Number),
      },
    });
    await iterator.return?.();
    if (importHistory) readSource.mockRejectedValue(new Error('The original Pod is unavailable'));
    const initialResult = await responseText(initial);
    expect(initialResult).toContain('prior answer');
    expect(initialResult.startsWith(new TextDecoder().decode(prefix.value))).toBe(true);
    expect(faux.state.callCount).toBe(1);
    expect(readSource).toHaveBeenCalledTimes(importHistory ? 1 : 0);
    const firstRun = dispatch.nextUnprojectedRun()!;
    expect(dispatch.requireProjection(firstRun, scope).seed).toMatchObject({
      thread: resolveDataResource(scope.podIri, thread), createThread: true,
    });
    const request = {
      type: 'threads.add_user_message',
      params: {
        thread_id: thread,
        input: { request_id: 'chat-client-key', content: [{ type: 'input_text', text: 'continuing input' }] },
      },
    };
    async function responseText(body: object): Promise<string> {
      const response = await chat.process(JSON.stringify(body), {});
      if (response.type !== 'streaming') throw new Error('Expected a ChatKit stream');
      let text = '';
      for await (const chunk of response.stream()) text += new TextDecoder().decode(chunk);
      return text;
    }
    const answer = await responseText(request);
    expect(answer).toContain('follow-up answer');
    expect(await responseText(request)).toEqual(answer);
    expect(faux.state.callCount).toBe(2);
    expect(threadWrites).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();
    const items = await chat.loadItemsForThread({ thread_id: thread }, undefined, 10, 'asc', {});
    expect(items.data).toHaveLength(importHistory ? 5 : 4);
    if (importHistory) {
      expect(items.data[0]).toMatchObject({
        type: 'user_message', content: [{ type: 'input_text', text: 'selected legacy context' }],
      });
      const changed = { ...initial, params: { ...initial.params, handoff: undefined } };
      expect(await responseText(changed)).toContain('different history selection');
    }
    expect(readLegacy).not.toHaveBeenCalled();

    request.params.input.content[0].text = 'different content for one key';
    expect(await responseText(request)).toContain('internal_error');
    expect(faux.state.callCount).toBe(2);
    expect(writes).not.toHaveBeenCalled();
  } finally {
    try {
      await host?.close();
    } finally {
      database.close();
      await rm(root, { recursive: true, force: true });
    }
  }
});

describe('new Agent declaration before persistence', () => {
  const piRuntime = { runner: { type: 'pi', protocol: 'pi' } };
  const workspace = 'https://pod.example/work/';
  const owner = { userId: 'https://pod.example/profile#me' };
  const loadThreads = (store: InMemoryStore<StoreContext>) => store.loadThreads(20, undefined, 'desc', owner);

  async function run(options: {
    metadata?: Record<string, unknown>;
    input?: boolean;
    enableAgentRuntime?: boolean;
    acpExecutors?: readonly ('agy' | 'codebuddy' | 'claude' | 'codex')[];
  }) {
    const store = new InMemoryStore<StoreContext>();
    const backendInputs: RunExecutionInput[] = [];
    let localRequests = 0;
    let localSelection: boolean | undefined;
    const localStart: LocalChatKitStart<StoreContext> = async (_request, _context, _store, _signal, selection) => {
      localRequests += 1;
      localSelection = selection?.allowVerifiedDefaultDevice;
      return undefined;
    };
    const service = new ChatKitService<StoreContext>({
      store,
      enableAgentRuntime: options.enableAgentRuntime ?? true,
      ...(options.acpExecutors === undefined ? {} : { acpExecutors: options.acpExecutors }),
      localStart,
      runExecutionBackend: {
        async *start(input) {
          backendInputs.push(input);
          yield { type: 'text', text: 'legacy backend reply' };
        },
      },
    });
    const response = await service.process(JSON.stringify({
      type: 'threads.create',
      ...(options.metadata === undefined ? {} : { metadata: options.metadata }),
      params: {
        workspace,
        ...(options.input === false ? {} : { input: {
          request_id: 'fixture-first', content: [{ type: 'input_text', text: 'private first input' }],
        } }),
      },
    }), owner);
    const events: any[] = [];
    if (response.type === 'streaming') {
      for await (const chunk of response.stream()) {
        events.push(...new TextDecoder().decode(chunk).split('\n')
          .filter(line => line.startsWith('data: {'))
          .map(line => JSON.parse(line.slice(6))));
      }
    }
    return {
      store, events, backendInputs,
      threads: await loadThreads(store),
      localRequests, localSelection,
    };
  }

  it('preserves ordinary chat without an Agent declaration', async () => {
    const result = await run({});
    expect(result.threads.data).toHaveLength(1);
    expect(result.localRequests).toBe(1);
    expect(result.localSelection).toBe(false);
    expect(result.backendInputs).toHaveLength(0);
    expect(result.events.some(event => event.type === 'error' && event.error?.code === 'runtime_required')).toBe(true);
  });

  it('refuses a declared Pi Agent before any write without local authority', async () => {
    const result = await run({ metadata: { runtime: piRuntime } });
    expect(result.threads.data).toEqual([]);
    expect(result.localRequests).toBe(1);
    expect(result.localSelection).toBe(true);
    expect(result.backendInputs).toHaveLength(0);
    expect(result.events).toEqual([expect.objectContaining({
      type: 'error',
      error: expect.objectContaining({
        message: expect.stringContaining('explicitly selected verified execution device'),
      }),
    })]);
  });

  it('refuses an empty declared Pi Agent Thread before any write', async () => {
    const result = await run({ metadata: { runtime: piRuntime }, input: false });
    expect(result.threads.data).toEqual([]);
    expect(result.backendInputs).toHaveLength(0);
    expect(result.events).toContainEqual(expect.objectContaining({
      type: 'error',
      error: expect.objectContaining({
        message: expect.stringContaining('explicitly selected verified execution device'),
      }),
    }));
  });

  it.each([false, null])('refuses malformed runtime %s before any write', async runtime => {
    const result = await run({ metadata: { runtime } });
    expect(result.threads.data).toEqual([]);
    expect(result.localRequests).toBe(0);
    expect(result.backendInputs).toHaveLength(0);
    expect(result.events).toContainEqual(expect.objectContaining({
      type: 'error',
      error: expect.objectContaining({ message: expect.stringContaining('Invalid thread.metadata.runtime') }),
    }));
  });

  it('refuses an unsupported runner before any write', async () => {
    const result = await run({ metadata: { runtime: { runner: { type: 'unknown', protocol: 'pi' } } } });
    expect(result.threads.data).toEqual([]);
    expect(result.localRequests).toBe(0);
    expect(result.backendInputs).toHaveLength(0);
    expect(result.events).toContainEqual(expect.objectContaining({
      type: 'error',
      error: expect.objectContaining({ message: expect.stringContaining('Invalid thread.metadata.runtime.runner.type') }),
    }));
  });

  it('refuses a declared ACP executor this host does not provide', async () => {
    const result = await run({ metadata: { runtime: { runner: { type: 'claude', protocol: 'acp' } } } });
    expect(result.threads.data).toEqual([]);
    expect(result.localRequests).toBe(0);
    expect(result.backendInputs).toHaveLength(0);
    expect(result.events).toContainEqual(expect.objectContaining({
      type: 'error',
      error: expect.objectContaining({
        message: expect.stringContaining('verified execution device'),
      }),
    }));
  });

  it('refuses an AGY ACP executor without its installed capability', async () => {
    const result = await run({ metadata: { runtime: { runner: { type: 'agy', protocol: 'acp' } } } });
    expect(result.threads.data).toEqual([]);
    expect(result.localRequests).toBe(0);
    expect(result.backendInputs).toHaveLength(0);
    expect(result.events).toContainEqual(expect.objectContaining({
      type: 'error',
      error: expect.objectContaining({
        message: expect.stringContaining('verified execution device'),
      }),
    }));
  });

  it.each([
    [ 'codex on the Pi protocol', { runner: { type: 'codex', protocol: 'pi' } } ],
    [ 'Claude with an unknown protocol', { runner: { type: 'claude', protocol: 'invalid' } } ],
    [ 'Pi as an ACP executor', { runner: { type: 'pi', protocol: 'acp' } } ],
  ])('refuses a mismatched %s declaration before any write', async (_kind, runtime) => {
    const result = await run({ metadata: { runtime } });
    expect(result.threads.data).toEqual([]);
    expect(result.localRequests).toBe(0);
    expect(result.backendInputs).toHaveLength(0);
    expect(result.events).toContainEqual(expect.objectContaining({ type: 'error' }));
  });

  it('keeps a declared ACP executor this host provides on its own route', async () => {
    const result = await run({
      metadata: { runtime: { runner: { type: 'codex', protocol: 'acp' } } },
      acpExecutors: [ 'codex' ],
    });
    expect(result.localRequests).toBe(0);
    expect(result.threads.data).toHaveLength(1);
    expect(result.backendInputs).toHaveLength(1);
    expect(result.events.some(event => event.type === 'error')).toBe(false);
  });

  it('refuses a declared Pi Agent when the Agent Runtime is disabled', async () => {
    const result = await run({ metadata: { runtime: piRuntime }, enableAgentRuntime: false });
    expect(result.threads.data).toEqual([]);
    expect(result.localRequests).toBe(0);
    expect(result.backendInputs).toHaveLength(0);
    expect(result.events).toContainEqual(expect.objectContaining({
      type: 'error',
      error: expect.objectContaining({ message: expect.stringContaining('requires an enabled Agent Runtime') }),
    }));
  });

  it('keeps ordinary chat with the Agent Runtime disabled', async () => {
    const result = await run({ enableAgentRuntime: false });
    expect(result.threads.data).toHaveLength(1);
    expect(result.localRequests).toBe(1);
    expect(result.localSelection).toBe(false);
  });

  it('routes a declared Pi Agent only through the verified default device', async () => {
    const store = new InMemoryStore<StoreContext>();
    const calls: { selection: boolean | undefined }[] = [];
    const localStart: LocalChatKitStart<StoreContext> = async (_request, _context, starts, _signal, selection) => {
      calls.push({ selection: selection?.allowVerifiedDefaultDevice });
      const id = starts.makeThreadId('thread_verified');
      return {
        thread: {
          id, status: { type: 'active' }, workspace, reconcilerOwner: 'client', created_at: 1, updated_at: 1,
        },
        async read() {
          return [{
            id: 'local-pi-1-0', thread_id: id, type: 'user_message',
            created_at: 1, content: [{ type: 'input_text', text: 'private first input' }],
          }];
        },
      };
    };
    const service = new ChatKitService<StoreContext>({ store, localStart });
    const response = await service.process(JSON.stringify({
      type: 'threads.create',
      metadata: { runtime: piRuntime },
      params: { workspace, input: { request_id: 'fixture-verified',
        content: [{ type: 'input_text', text: 'private first input' }] } },
    }), { userId: 'https://pod.example/profile#me' });
    const events: any[] = [];
    if (response.type === 'streaming') {
      for await (const chunk of response.stream()) {
        events.push(...new TextDecoder().decode(chunk).split('\n')
          .filter(line => line.startsWith('data: {'))
          .map(line => JSON.parse(line.slice(6))));
      }
    }
    expect(calls).toEqual([{ selection: true }]);
    expect(events.map(event => event.type)).toContain('thread.created');
    expect(events.some(event => event.type === 'error')).toBe(false);
    expect((await loadThreads(store)).data).toEqual([]);
  });
});
