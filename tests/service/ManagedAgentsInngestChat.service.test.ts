import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { beforeEach, describe, it, expect, vi } from 'vitest';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import { ChatKitService } from '../../src/api/chatkit/service';
import { InMemoryStore, type StoreContext } from '../../src/api/chatkit/store';
import { InlineRunExecutionBackend } from '../../src/api/runs/InlineRunExecutionBackend';
import { PiAgentRuntimeDriver } from '../../src/api/runs/PiAgentRuntimeDriver';
import { SandboxFactory } from '../../src/terminal/sandbox';
import { RunAuthContextRegistry } from '../../src/api/runs/RunAuthContextRegistry';
import { RunStepType, RunStatus, XpodRunStepType } from '../../src/api/runs/schema';
import { extractResourceLocalId } from '../../src/api/runs/store';
import type { RunExecutionBackend, RunExecutionInput } from '../../src/api/runs/RunExecutionBackend';
import type { AgentRuntimeEvent } from '../../src/api/runs/AgentRuntimeTypes';
import type { AiProvider } from '../../src/api/chatkit/service';
import { nowTimestamp } from '../../src/api/chatkit/types';
import { LocalSolidFS, type MaterializedWorkspace, type SolidFS, type SolidFsPrepareInput } from '../../src/solidfs';
import { establishedUserItem, seedEstablishedChatThread } from '../helpers/establishedChatThread';

const workspaceRef = `file://localhost${process.cwd()}`;
// These fixtures project SDK events through prompt; unexpected provider streaming must fail without HTTP.
const unusedStreamFn: StreamFn = () => { throw new Error('Legacy Pi fixture must not invoke model streaming'); };

type TestRuntimeTool = {
  name: string;
  execute?: (
    id: string,
    params: { path: string; content?: string },
  ) => Promise<{ content: Array<{ type: string; text: string }> }>;
};

interface TestAgentSessionOptions {
  cwd?: string;
  model?: { headers?: Record<string, string> };
  tools: string[];
  customTools?: import('@earendil-works/pi-coding-agent').ToolDefinition[];
}

interface TestAgentSessionResult {
  session: {
    agent: { streamFunction: StreamFn };
    subscribe: typeof subscribeMock;
    prompt: (prompt?: string) => Promise<void>;
    dispose: typeof disposeMock;
    abort: () => Promise<void>;
  };
}

function piAiConnectionsAgentConfig(overrides: Record<string, unknown> = {}) {
  return {
    id: 'agent-pi-ai-connections',
    displayName: 'Pi AI Connection Agent',
    systemPrompt: '',
    executorType: 'codex' as const,
    model: 'linx',
    mcpServers: {},
    skills: [],
    enabled: true,
    ...overrides,
  };
}

function piAiConnections(overrides: Record<string, unknown> = {}) {
  return {
    baseUrl: 'http://127.0.0.1:3000/v1',
    apiKey: 'gateway-key',
    model: 'linx',
    ...overrides,
  };
}

const {
  piSdkMock,
  createAgentSessionMock,
  createCodingToolsMock,
  createReadOnlyToolsMock,
  reloadMock,
  promptMock,
  subscribeMock,
  disposeMock,
  sessionManagerInMemoryMock,
  sessionManagerCreateMock,
  registerProviderMock,
} = (() => {
  const promptMock = vi.fn(async () => undefined);
  const subscribeMock = vi.fn((_handler?: (event: unknown) => void) => () => undefined);
  const disposeMock = vi.fn();

  const createAgentSessionMock = vi.fn(async (_options?: TestAgentSessionOptions): Promise<TestAgentSessionResult> => ({
      session: {
        agent: { streamFunction: unusedStreamFn },
        subscribe: subscribeMock,
        prompt: promptMock,
        dispose: disposeMock,
        abort: vi.fn(async () => undefined),
      },
    }));
  const createCodingToolsMock = vi.fn((_cwd?: string): TestRuntimeTool[] => [
    { name: 'read' },
    { name: 'bash' },
    { name: 'edit' },
    { name: 'write' },
  ]);
  const createReadOnlyToolsMock = vi.fn(() => [{ name: 'read' }, { name: 'grep' }, { name: 'find' }, { name: 'ls' }]);
  const reloadMock = vi.fn(async () => undefined);
  const sessionManagerInMemoryMock = vi.fn((_cwd?: string, _options?: unknown, entries?: Array<{ message: unknown }>) => ({ kind: 'memory-session', entries }));
  const sessionManagerCreateMock = vi.fn(() => ({ kind: 'file-session' }));
  const registerProviderMock = vi.fn();

  class ModelRuntimeMock {
    static async create() {
      return new ModelRuntimeMock();
    }

    registerProvider = registerProviderMock;
  }

  class SettingsManagerMock {
    static inMemory(settings?: unknown) {
      return { settings };
    }
  }

  class DefaultResourceLoaderMock {
    public readonly options: unknown;

    constructor(options: unknown) {
      this.options = options;
    }

    reload = reloadMock;
  }

  const joinPath = (cwd: string, filePath: string): string => `${cwd.replace(/\/+$/u, '')}/${filePath.replace(/^\/+/u, '')}`;
  const dirname = (filePath: string): string => {
    const slash = filePath.lastIndexOf('/');
    return slash <= 0 ? '/' : filePath.slice(0, slash);
  };

  const piSdkMock = {
    DefaultResourceLoader: DefaultResourceLoaderMock,
    ModelRuntime: ModelRuntimeMock,
    SessionManager: {
      inMemory: sessionManagerInMemoryMock,
      create: sessionManagerCreateMock,
    },
    SettingsManager: SettingsManagerMock,
    createCodingTools: createCodingToolsMock,
    createReadOnlyTools: createReadOnlyToolsMock,
    createReadTool: vi.fn((cwd: string, options?: any) => ({
      name: 'read',
      cwd,
      options,
      execute: async (_id: string, params: { path: string }, _signal?: AbortSignal) => ({
        content: [{
          type: 'text',
          text: (await options.operations.readFile(joinPath(cwd, params.path))).toString('utf8'),
        }],
      }),
    })),
    createBashTool: vi.fn((cwd: string) => ({ name: 'bash', cwd })),
    createEditTool: vi.fn((cwd: string, options?: any) => ({ name: 'edit', cwd, options })),
    createWriteTool: vi.fn((cwd: string, options?: any) => ({
      name: 'write',
      cwd,
      options,
      execute: async (_id: string, params: { path: string; content: string }, _signal?: AbortSignal) => {
        const target = joinPath(cwd, params.path);
        await options.operations.mkdir(dirname(target));
        await options.operations.writeFile(target, params.content);
        return { content: [{ type: 'text', text: 'written' }] };
      },
    })),
    createAgentSession: createAgentSessionMock,
  };

  return {
    piSdkMock,
    createAgentSessionMock,
    createCodingToolsMock,
    createReadOnlyToolsMock,
    reloadMock,
      promptMock,
    subscribeMock,
    disposeMock,
    sessionManagerInMemoryMock,
    sessionManagerCreateMock,
    registerProviderMock,
  };
})();

class RecordingInngestClient {
  public sent: unknown[] = [];

  public async send(payload: unknown): Promise<{ ids: string[] }> {
    this.sent.push(payload);
    return { ids: ['evt-test'] };
  }
}

class WorkspaceAgentDriver implements RunExecutionBackend {
  public inputs: RunExecutionInput[] = [];

  public async *start(input: RunExecutionInput): AsyncIterable<AgentRuntimeEvent> {
    this.inputs.push(input);
    yield { type: 'text', text: `workspace:${input.config.workspace}:` };
    yield { type: 'text', text: input.prompt };
  }
}

class ToolCallThenTextDriver implements RunExecutionBackend {
  public inputs: RunExecutionInput[] = [];

  public constructor(private continuationFailures = 0) {}

  public async *start(input: RunExecutionInput): AsyncIterable<AgentRuntimeEvent> {
    this.inputs.push(input);
    if (!input.continuation) {
      yield {
        type: 'tool_call',
        requestId: 'client_tool_1',
        name: 'pick_file',
        arguments: JSON.stringify({ prompt: 'choose file' }),
      };
      return;
    }
    if (this.continuationFailures > 0) {
      this.continuationFailures -= 1;
      throw new Error('simulated continuation runtime failure');
    }
    yield { type: 'text', text: `resumed:${input.continuation.itemId}` };
  }
}

class SlowTextDriver implements RunExecutionBackend {
  public inputs: RunExecutionInput[] = [];
  private releaseText?: () => void;

  public async *start(input: RunExecutionInput): AsyncIterable<AgentRuntimeEvent> {
    this.inputs.push(input);
    yield { type: 'text', text: 'before-cancel' };
    await new Promise<void>((resolve) => {
      this.releaseText = resolve;
    });
    yield { type: 'text', text: 'after-cancel' };
  }

  public release(): void {
    this.releaseText?.();
  }
}

class RecordingSolidFS implements SolidFS {
  public prepareInputs: SolidFsPrepareInput[] = [];
  public commits = 0;
  public rollbacks = 0;
  public hydrated: string[] = [];

  public constructor(
    private readonly cwd: string,
    private readonly projection: SolidFsPrepareInput['projection'] = 'direct',
  ) {}

  public async prepare(input: SolidFsPrepareInput): Promise<MaterializedWorkspace> {
    this.prepareInputs.push(input);
    const projection = input.projection ?? this.projection ?? 'direct';
    const workspace: MaterializedWorkspace = {
      cwd: this.cwd,
      manifest: {
        workspace: input.workspace,
        cwd: this.cwd,
        projection,
        entries: [],
      },
      hydrate: projection === 'hydrated-object'
        ? async (relativePath: string) => {
          this.hydrated.push(relativePath);
          fs.mkdirSync(path.dirname(path.join(this.cwd, relativePath)), { recursive: true });
          fs.writeFileSync(path.join(this.cwd, relativePath), `hydrated:${relativePath}`, 'utf8');
          return {
            path: relativePath,
            source: 'object',
            sourcePath: path.join(this.cwd, relativePath),
            projection,
            state: 'clean',
          };
        }
        : undefined,
      commit: async () => {
        this.commits += 1;
        return {
          workspace: input.workspace,
          cwd: this.cwd,
          projection,
          entries: [],
        };
      },
      rollback: async () => {
        this.rollbacks += 1;
      },
    };
    return workspace;
  }
}

function parseSseDataLines(chunks: Uint8Array[]): any[] {
  const text = Buffer.concat(chunks).toString('utf-8');
  const events: any[] = [];
  for (const block of text.split('\n\n')) {
    const line = block.trim();
    if (!line.startsWith('data:')) continue;
    const json = line.slice('data:'.length).trim();
    if (json) events.push(JSON.parse(json));
  }
  return events;
}

function assistantText(events: any[]): string {
  return events
    .filter((event) => event.type === 'thread.item.updated')
    .map((event) => event.update?.delta ?? '')
    .join('');
}

describe('Managed Agents inline Chat backend', () => {
  beforeEach(() => {
    createAgentSessionMock.mockClear();
    createCodingToolsMock.mockClear();
    createReadOnlyToolsMock.mockClear();
    reloadMock.mockClear();
    promptMock.mockClear();
    subscribeMock.mockClear();
    disposeMock.mockClear();
    sessionManagerInMemoryMock.mockClear();
    sessionManagerCreateMock.mockClear();
    registerProviderMock.mockClear();
  });

  it('uses a source-specific app id for the RC Inngest client', () => {
    const backend = new InlineRunExecutionBackend({
      source: 'rc',
      eventKey: 'event-key',
      signingKey: 'signing-key',
    });

    expect((backend.getClient() as any).id).toBe('xpod-managed-agents-rc');
  });

  it('streams one original turn inline without publishing a redundant whole-run event', async () => {
    const store = new InMemoryStore<StoreContext>();
    const driver = new WorkspaceAgentDriver();
    const inngestClient = new RecordingInngestClient();
    const backend = new InlineRunExecutionBackend({
      client: inngestClient as any,
      runtimeDriver: driver,
    });
    const aiProvider: AiProvider = {
      async *streamResponse() {
        throw new Error('aiProvider should not be used for workspace agent chat');
      },
    };
    const service = new ChatKitService<StoreContext>({
      store,
      aiProvider,
      enableAgentRuntime: true,
      acpExecutors: [ 'codex' ],
      runExecutionBackend: backend,
    });

    const result = await service.process(JSON.stringify({
      type: 'threads.create',
      params: {
        workspace: workspaceRef,
        input: {
          content: [{ type: 'input_text', text: 'hello managed agents' }],
        },
      },
      metadata: {
        runtime: {
          runner: { type: 'codex', protocol: 'acp' },
        },
      },
    }), { userId: 'u1' });

    expect(result.type).toBe('streaming');
    const chunks: Uint8Array[] = [];
    for await (const chunk of result.type === 'streaming' ? result.stream() : []) {
      chunks.push(chunk);
    }
    const events = parseSseDataLines(chunks);

    // Inline execution is the turn's delivery: no whole-run event may be
    // published for a Run this process already started.
    expect(inngestClient.sent).toHaveLength(0);
    expect(driver.inputs).toHaveLength(1);
    expect(driver.inputs[0].runId).toMatch(/^chat\/default\/\d{4}\/\d{2}\/\d{2}\/runs\.ttl#run_/);
    expect(driver.inputs[0].prompt).toBe('hello managed agents');
    expect(driver.inputs[0].config.workspace).toBe(workspaceRef);
    expect(assistantText(events)).toBe(`workspace:${workspaceRef}:hello managed agents`);
    expect(events.some((event) => event.type === 'thread.item.done' && event.item?.type === 'assistant_message')).toBe(true);

    const runs = await store.listRuns({}, { userId: 'u1' });
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ id: driver.inputs[0].runId, status: RunStatus.COMPLETED });
  });

  it('fails closed before runtime execution when the invocation key producer is required but missing', async () => {
    const store = new InMemoryStore<StoreContext>();
    const driver = new WorkspaceAgentDriver();
    const service = new ChatKitService<StoreContext>({
      store,
      enableAgentRuntime: true,
      runExecutionBackend: driver,
      requireAiConnectionsInvocationKeyIssuer: true,
    });
    const owner = {
      userId: 'alice',
      auth: {
        type: 'solid' as const,
        webId: 'https://pod.example/alice/profile/card#me',
      },
    };
    // An established Thread keeps the Pi runtime its owner already persisted, so
    // this exercises the continuation contract rather than a new declaration.
    const thread = await seedEstablishedChatThread(store, owner, {
      workspace: workspaceRef,
      runtime: { runner: { type: 'pi', protocol: 'pi' } },
      items: [ establishedUserItem('chat/default/index.ttl#thread_issuer', 0, 'earlier turn') ],
    });

    const result = await service.process(JSON.stringify({
      type: 'threads.add_user_message',
      params: {
        thread_id: thread.id,
        input: {
          content: [{ type: 'input_text', text: 'must not execute' }],
        },
      },
    }), owner);

    const chunks: Uint8Array[] = [];
    for await (const chunk of result.type === 'streaming' ? result.stream() : []) {
      chunks.push(chunk);
    }
    expect(driver.inputs).toHaveLength(0);
    expect(parseSseDataLines(chunks)).toContainEqual(expect.objectContaining({
      type: 'error',
      error: expect.objectContaining({
        message: expect.stringContaining('invocation key issuer is required'),
      }),
    }));
  });

  it('retrieves product context before starting a Chat Agent Run', async () => {
    const store = new InMemoryStore<StoreContext>();
    const driver = new WorkspaceAgentDriver();
    const backend = new InlineRunExecutionBackend({
      client: new RecordingInngestClient() as any,
      runtimeDriver: driver,
    });
    const contextRetriever = {
      retrieve: vi.fn(async (input: any) => ({
        query: input.prompt,
        items: [
          {
            kind: 'text_chunk' as const,
            source: `${workspaceRef}/notes.md`,
            text: 'remember the launch checklist',
            score: 0.91,
          },
        ],
        plan: ['TextSearch', 'VectorSearch', 'RdfJoin'],
      })),
    };
    const service = new ChatKitService<StoreContext>({
      store,
      enableAgentRuntime: true,
      acpExecutors: [ 'codex' ],
      runExecutionBackend: backend,
      contextRetriever,
    });

    const result = await service.process(JSON.stringify({
      type: 'threads.create',
      params: {
        workspace: workspaceRef,
        input: {
          content: [{ type: 'input_text', text: 'what should I check?' }],
        },
      },
      metadata: {
        runtime: {
          runner: { type: 'codex', protocol: 'acp' },
        },
      },
    }), { userId: 'u1' });

    const chunks: Uint8Array[] = [];
    for await (const chunk of result.type === 'streaming' ? result.stream() : []) {
      chunks.push(chunk);
    }
    expect(parseSseDataLines(chunks).length).toBeGreaterThan(0);

    expect(contextRetriever.retrieve).toHaveBeenCalledWith(expect.objectContaining({
      prompt: 'what should I check?',
      conversation: [],
      config: expect.objectContaining({ workspace: workspaceRef }),
      context: { userId: 'u1' },
    }));
    expect(driver.inputs[0].retrievedContext).toEqual({
      query: 'what should I check?',
      items: [
        {
          kind: 'text_chunk',
          source: `${workspaceRef}/notes.md`,
          text: 'remember the launch checklist',
          score: 0.91,
        },
      ],
      plan: ['TextSearch', 'VectorSearch', 'RdfJoin'],
    });
  });

  it('streams the runtime directly and never publishes a whole-run event', async () => {
    const driver = new WorkspaceAgentDriver();
    const client = new RecordingInngestClient();
    const send = vi.spyOn(client, 'send');
    const backend = new InlineRunExecutionBackend({
      client: client as any,
      runtimeDriver: driver,
    });
    const input: RunExecutionInput = {
      runId: 'chat/default/2026/05/18/runs.ttl#run_inline_retired',
      threadId: 'thread_inline_retired',
      prompt: 'inline only',
      conversation: [],
      config: {
        workspace: workspaceRef,
        runner: { type: 'codex', protocol: 'acp' },
      },
    };

    const events: AgentRuntimeEvent[] = [];
    for await (const event of backend.start(input)) {
      events.push(event);
    }

    // The inline turn is the only delivery: the runtime started once and no
    // redundant whole-run event was published.
    expect(driver.inputs).toHaveLength(1);
    expect(events.map((event) => event.type)).toEqual(['text', 'text']);
    expect(send).not.toHaveBeenCalled();
    expect(client.sent).toEqual([]);
  });

  it('rejects a duplicate while streaming and forwards cancellation to the original turn', async () => {
    const controller = new AbortController();
    const client = new RecordingInngestClient();
    const start = vi.fn(async function *(input: RunExecutionInput): AsyncIterable<AgentRuntimeEvent> {
      expect(input.signal).toBe(controller.signal);
      yield { type: 'text', text: 'first chunk' };
      if (!input.signal?.aborted) {
        await new Promise<void>(resolve => input.signal!.addEventListener('abort', () => resolve(), { once: true }));
      }
    });
    const backend = new InlineRunExecutionBackend({ client: client as any, runtimeDriver: { start } });
    const input: RunExecutionInput = {
      runId: 'inline-run',
      threadId: 'inline-thread',
      prompt: 'stream',
      conversation: [],
      config: {
        workspace: workspaceRef,
        runner: { type: 'pi', protocol: 'pi' },
      },
      signal: controller.signal,
    };
    const original = backend.start(input)[Symbol.asyncIterator]();
    const duplicate = backend.start(input)[Symbol.asyncIterator]();

    try {
      expect(await original.next()).toEqual({ value: { type: 'text', text: 'first chunk' }, done: false });
      expect((await duplicate.next()).value).toEqual({ type: 'error', message: 'Run execution is already active' });
      controller.abort();
      expect((await original.next()).done).toBe(true);
      expect(start).toHaveBeenCalledTimes(1);
      expect(client.sent).toEqual([]);
    } finally {
      controller.abort();
      await duplicate.return?.();
      await original.return?.();
      await backend.close();
    }
  });

  it('keeps simultaneous inline Runs for the same relative id in their own verified Pods', async () => {
    const mini = 'https://pod.example/mini/';
    const cloud = 'https://pod.example/cloud/';
    const webId = 'https://issuer.example/alice#me';
    const registry = new RunAuthContextRegistry(async context => context.userId === 'mini' ? mini : cloud);
    const driver = new WorkspaceAgentDriver();
    const client = new RecordingInngestClient();
    const backend = new InlineRunExecutionBackend({
      client: client as any,
      runtimeDriver: driver,
      contextRecorder: context => registry.record(context),
    });
    const base: RunExecutionInput = {
      runId: 'chat/default/runs.ttl#run_shared',
      threadId: 'thread_shared',
      prompt: '',
      conversation: [],
      config: { workspace: workspaceRef, runner: { type: 'codex', protocol: 'acp' } },
    };
    async function run(userId: string) {
      const input = { ...base, prompt: userId, context: {
        userId, auth: { type: 'solid', webId, requestedPodUrl: mini, accessToken: 'caller-secret' },
      } };
      const texts: string[] = [];
      for await (const event of backend.start(input)) {
        if (event.type === 'text') texts.push(event.text);
      }
      return texts[texts.length - 1];
    }

    expect(await Promise.all([run('mini'), run('cloud')])).toEqual(['mini', 'cloud']);
    // Two verified Pod scopes with the same relative Run id are distinct inline
    // turns: they both execute and neither is deduplicated against the other.
    expect(driver.inputs).toHaveLength(2);
    expect(client.sent).toHaveLength(0);
    expect(new Set(driver.inputs.map(input => input.context?.userId))).toEqual(new Set(['mini', 'cloud']));
    expect(registry.resolve({ webId, podIri: mini })?.auth).toMatchObject({ authorizedPodUrl: mini });
    expect(registry.resolve({ webId, podIri: cloud })?.auth).toMatchObject({ authorizedPodUrl: cloud });
    expect(registry.resolve({ webId })).toBeUndefined();
    expect(registry.resolve({ webId, podIri: 'https://pod.example/foreign/' })).toBeUndefined();
  });

  it('persists Run and RunStep facts for a chat runtime execution', async () => {
    const store = new InMemoryStore<StoreContext>();
    const driver = new WorkspaceAgentDriver();
    const inngestClient = new RecordingInngestClient();
    const backend = new InlineRunExecutionBackend({
      client: inngestClient as any,
      runtimeDriver: driver,
    });
    const invocationKeyIssuer = {
      issue: vi.fn(async () => ({
        baseUrl: 'http://127.0.0.1:3000/v1',
        apiKey: 'invocation-fixture-secret',
        model: 'linx',
      })),
    };
    const service = new ChatKitService<StoreContext>({
      store,
      enableAgentRuntime: true,
      runExecutionBackend: backend,
      aiConnectionInvocationKeyIssuer: invocationKeyIssuer,
      requireAiConnectionsInvocationKeyIssuer: true,
    });
    const context = {
      userId: 'u1',
      auth: {
        type: 'solid',
        webId: 'http://localhost/alice/profile/card#me',
      },
    };

    // A Thread that already carries this runtime pair is a continuation; a new
    // Agent Thread may not declare a non-Pi executor on the Pi protocol.
    const thread = await seedEstablishedChatThread(store, context, {
      workspace: workspaceRef,
      runtime: {
        runner: { type: 'codex', protocol: 'pi' },
        aiConnection: {
          baseUrl: 'http://127.0.0.1:3000/v1',
          apiKey: 'metadata-fixture-secret',
          model: 'linx',
        },
        diagnostics: {
          nested: {
            apiKey: 'nested-fixture-secret',
          },
        },
      },
      items: [ establishedUserItem('chat/default/index.ttl#thread_run_facts', 0, 'earlier turn') ],
    });

    const result = await service.process(JSON.stringify({
      type: 'threads.add_user_message',
      params: {
        thread_id: thread.id,
        input: {
          content: [{ type: 'input_text', text: 'persist run facts' }],
        },
      },
    }), context);

    for await (const _chunk of result.type === 'streaming' ? result.stream() : []) {
      // drain
    }

    // The Run id comes from the one inline runtime start, not from a published
    // event: no whole-run publication exists on this path.
    const runId = driver.inputs[0].runId;
    const run = await store.loadRun(runId, context);
    const events = await store.loadRunSteps(runId, context);

    expect(run).toMatchObject({
      id: runId,
      status: RunStatus.COMPLETED,
      workspace: workspaceRef,
      runner: 'pi:codex',
      prompt: 'persist run facts',
      thread: run.metadata?.threadId as string,
    });
    expect(extractResourceLocalId(run.id)).toMatch(/^run_/);
    expect(invocationKeyIssuer.issue).toHaveBeenCalledWith(expect.objectContaining({
      auth: expect.objectContaining({
        webId: 'http://localhost/alice/profile/card#me',
      }),
    }));
    expect(driver.inputs[0].config.aiConnection?.apiKey).toBe('invocation-fixture-secret');
    expect(JSON.stringify(run.metadata)).not.toContain('apiKey');
    expect(JSON.stringify(run.metadata)).not.toContain('metadata-fixture-secret');
    expect(JSON.stringify(run.metadata)).not.toContain('invocation-fixture-secret');
    expect(JSON.stringify(run.metadata)).not.toContain('nested-fixture-secret');
    expect(events.map((event) => event.type)).toEqual([
      RunStepType.CREATED,
      RunStepType.STARTED,
      RunStepType.TEXT_DELTA,
      RunStepType.TEXT_DELTA,
      RunStepType.COMPLETED,
    ]);
    expect(events[2].data).toEqual({ delta: `workspace:${workspaceRef}:` });
  });

  it('continues inline execution for an established thread without a queued delivery', async () => {
    const store = new InMemoryStore<StoreContext>();
    const driver = new WorkspaceAgentDriver();
    const inngestClient = new RecordingInngestClient();
    const backend = new InlineRunExecutionBackend({
      client: inngestClient as any,
      runtimeDriver: driver,
    });
    const service = new ChatKitService<StoreContext>({
      store,
      aiProvider: {
        async *streamResponse() {
          throw new Error('aiProvider should not be used for workspace agent chat');
        },
      },
      enableAgentRuntime: true,
      runExecutionBackend: backend,
    });

    // Established Thread: the inline delivery contract is a continuation,
    // not a newly declared Agent conversation.
    const thread = await seedEstablishedChatThread(store, { userId: 'u1' }, {
      workspace: workspaceRef,
      runtime: { runner: { type: 'codex', protocol: 'pi' } },
      items: [ establishedUserItem('chat/default/index.ttl#thread_inline', 0, 'earlier turn') ],
    });

    const result = await service.process(JSON.stringify({
      type: 'threads.add_user_message',
      params: {
        thread_id: thread.id,
        input: {
          content: [{ type: 'input_text', text: 'local fallback' }],
        },
      },
    }), { userId: 'u1' });

    const chunks: Uint8Array[] = [];
    for await (const chunk of result.type === 'streaming' ? result.stream() : []) {
      chunks.push(chunk);
    }

    expect(inngestClient.sent).toHaveLength(0);
    expect(driver.inputs).toHaveLength(1);
    expect(assistantText(parseSseDataLines(chunks))).toBe(`workspace:${workspaceRef}:local fallback`);
  });

  it('streams an explicit client tool continuation inline without publishing a whole-run event', async () => {
    const store = new InMemoryStore<StoreContext>();
    const driver = new ToolCallThenTextDriver();
    const inngestClient = new RecordingInngestClient();
    const backend = new InlineRunExecutionBackend({
      client: inngestClient as any,
      runtimeDriver: driver,
    });
    const service = new ChatKitService<StoreContext>({
      store,
      enableAgentRuntime: true,
      acpExecutors: [ 'codex' ],
      runExecutionBackend: backend,
    });
    const context = {
      userId: 'u1',
      auth: { type: 'solid' as const, webId: 'https://pod.example/alice/profile/card#me' },
    };

    const first = await service.process(JSON.stringify({
      type: 'threads.create',
      params: {
        workspace: workspaceRef,
        input: { content: [{ type: 'input_text', text: 'needs client tool' }] },
      },
      metadata: { runtime: { runner: { type: 'codex', protocol: 'acp' } } },
    }), context);
    const firstChunks: Uint8Array[] = [];
    for await (const chunk of first.type === 'streaming' ? first.stream() : []) {
      firstChunks.push(chunk);
    }
    const firstEvents = parseSseDataLines(firstChunks);
    const thread = firstEvents.find((event) => event.type === 'thread.created')?.thread;
    const toolItem = firstEvents.find((event) => event.type === 'thread.item.added' && event.item?.type === 'client_tool_call')?.item;
    expect(toolItem?.id).toBeTruthy();
    const runId = toolItem.metadata.runId as string;
    expect((await store.loadRun(runId, context)).status).toBe(RunStatus.WAITING_INPUT);

    const continuation = await service.process(JSON.stringify({
      type: 'threads.add_client_tool_output',
      params: { thread_id: thread.id, item_id: toolItem.id, output: 'selected README.md' },
    }), context);
    const continuationChunks: Uint8Array[] = [];
    for await (const chunk of continuation.type === 'streaming' ? continuation.stream() : []) {
      continuationChunks.push(chunk);
    }

    // The explicit continuation runs one original turn through the existing
    // runtime on the same Run. It must not publish a whole-run event, and the
    // continuation reaches the driver with its exact identity intact.
    expect(inngestClient.sent).toHaveLength(0);
    expect(driver.inputs).toHaveLength(2);
    expect(driver.inputs[1]).toMatchObject({
      runId,
      continuation: { kind: 'client_tool_output', itemId: toolItem.id },
    });
    expect(assistantText(parseSseDataLines(continuationChunks))).toBe(`resumed:${toolItem.id}`);
    expect((await store.loadRun(runId, context)).status).toBe(RunStatus.COMPLETED);
  });

  it('honors cancellation during an inline ChatKit Run', async () => {
    const store = new InMemoryStore<StoreContext>();
    const driver = new SlowTextDriver();
    const backend = new InlineRunExecutionBackend({
      client: new RecordingInngestClient() as any,
      runtimeDriver: driver,
    });
    const contextRetriever = {
      retrieve: vi.fn(async (input: any) => ({
        query: input.prompt,
        items: [
          {
            kind: 'text_chunk' as const,
            source: `${workspaceRef}/tool-context.md`,
            text: `context for ${input.prompt}`,
          },
        ],
      })),
    };
    const service = new ChatKitService<StoreContext>({
      store,
      enableAgentRuntime: true,
      acpExecutors: [ 'codex' ],
      runExecutionBackend: backend,
      contextRetriever,
    });
    const context = { userId: 'u1' };

    const result = await service.process(JSON.stringify({
      type: 'threads.create',
      params: {
        workspace: workspaceRef,
        input: {
          content: [{ type: 'input_text', text: 'cancel inline' }],
        },
      },
      metadata: {
        runtime: {
          runner: { type: 'codex', protocol: 'acp' },
        },
      },
    }), context);

    const chunks: Uint8Array[] = [];
    const stream = (async () => {
      for await (const chunk of result.type === 'streaming' ? result.stream() : []) {
        chunks.push(chunk);
      }
    })();

    while (driver.inputs.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    const runId = driver.inputs[0].runId;
    const running = await store.loadRun(runId, context);
    running.cancelRequestedAt = nowTimestamp();
    await store.saveRun(running, context);
    driver.release();
    await stream;

    const events = parseSseDataLines(chunks);
    const cancelled = await store.loadRun(runId, context);
    expect(cancelled.status).toBe(RunStatus.CANCELLED);
    expect(assistantText(events)).toBe('before-cancel');
    expect(events.some((event) => event.type === 'error' && event.error?.code === 'runtime_cancelled')).toBe(true);
    const steps = await store.loadRunSteps(runId, context);
    expect(steps.some((step) => step.type === RunStepType.TEXT_DELTA && step.message === 'after-cancel')).toBe(false);
  });

  it('requires an explicit workspace on the thread', async () => {
    const store = new InMemoryStore<StoreContext>();
    const driver = new WorkspaceAgentDriver();
    const backend = new InlineRunExecutionBackend({
      client: new RecordingInngestClient() as any,
      runtimeDriver: driver,
    });
    const service = new ChatKitService<StoreContext>({
      store,
      enableAgentRuntime: true,
      runExecutionBackend: backend,
    });

    const result = await service.process(JSON.stringify({
      type: 'threads.create',
      metadata: {
        runtime: {
          runner: { type: 'pi', protocol: 'pi' },
        },
      },
      params: {
        input: {
          content: [{ type: 'input_text', text: 'missing workspace' }],
        },
      },
    }), {
      userId: 'alice',
      auth: {
        type: 'solid',
        webId: 'http://localhost:5739/alice/profile/card#me',
      },
    });

    const chunks: Uint8Array[] = [];
    for await (const chunk of result.type === 'streaming' ? result.stream() : []) {
      chunks.push(chunk);
    }
    const events = parseSseDataLines(chunks);

    expect(driver.inputs).toHaveLength(0);
    expect(events.some((event) => event.type === 'error' && event.error?.message.includes('workspace reference is required'))).toBe(true);
  });

  it('projects resumed client tool output back into the assistant message and completes the same Run', async () => {
    const store = new InMemoryStore<StoreContext>();
    const driver = new ToolCallThenTextDriver(1);
    const backend = new InlineRunExecutionBackend({
      client: new RecordingInngestClient() as any,
      runtimeDriver: driver,
    });
    const contextRetriever = {
      retrieve: vi.fn(async (input: any) => ({
        query: input.prompt,
        items: [
          {
            kind: 'text_chunk' as const,
            source: `${workspaceRef}/tool-context.md`,
            text: `context for ${input.prompt}`,
          },
        ],
      })),
    };
    let issuedCount = 0;
    const issuer = {
      issue: vi.fn(async () => {
        issuedCount += 1;
        if (issuedCount === 2) {
          throw new Error('simulated continuation issuer failure');
        }
        return {
          baseUrl: 'http://127.0.0.1:3000/v1',
          apiKey: `continuation-fixture-secret-${issuedCount}`,
          model: 'linx',
        };
      }),
    };
    const claimContinuation = store.claimClientToolContinuation.bind(store);
    let successfulClaims = 0;
    vi.spyOn(store, 'claimClientToolContinuation').mockImplementation(async (...args) => {
      const claim = await claimContinuation(...args);
      if (claim) {
        successfulClaims += 1;
      }
      return claim;
    });
    const service = new ChatKitService<StoreContext>({
      store,
      enableAgentRuntime: true,
      acpExecutors: [ 'codex' ],
      runExecutionBackend: backend,
      contextRetriever,
      aiConnectionInvocationKeyIssuer: issuer,
      requireAiConnectionsInvocationKeyIssuer: true,
    });
    const context = {
      userId: 'u1',
      auth: {
        type: 'solid' as const,
        webId: 'https://pod.example/alice/profile/card#me',
      },
    };

    const first = await service.process(JSON.stringify({
      type: 'threads.create',
      params: {
        workspace: workspaceRef,
        input: {
          content: [{ type: 'input_text', text: 'needs client tool' }],
        },
      },
      metadata: {
        runtime: {
          runner: { type: 'codex', protocol: 'acp' },
          aiConnection: {
            baseUrl: 'http://127.0.0.1:3000/v1',
            model: 'linx',
          },
        },
      },
    }), context);
    const firstChunks: Uint8Array[] = [];
    for await (const chunk of first.type === 'streaming' ? first.stream() : []) {
      firstChunks.push(chunk);
    }
    const firstEvents = parseSseDataLines(firstChunks);
    const thread = firstEvents.find((event) => event.type === 'thread.created')?.thread;
    const toolItem = firstEvents.find((event) => event.type === 'thread.item.added' && event.item?.type === 'client_tool_call')?.item;
    expect(toolItem?.id).toBeTruthy();

    const runId = toolItem.metadata.runId as string;
    expect((await store.loadRun(runId, context)).status).toBe(RunStatus.WAITING_INPUT);

    const continuationRequest = JSON.stringify({
      type: 'threads.add_client_tool_output',
      params: {
        thread_id: thread.id,
        item_id: toolItem.id,
        output: 'selected README.md',
      },
    });
    const failedIssuance = await service.process(continuationRequest, context);
    for await (const _chunk of failedIssuance.type === 'streaming' ? failedIssuance.stream() : []) {
      // Drain the failed issuer response so the durable claim is released.
    }
    expect((await store.loadRun(runId, context)).status).toBe(RunStatus.WAITING_INPUT);
    expect((await store.loadItem({ thread_id: thread.id }, toolItem.id, context) as any).status).toBe('pending');
    expect(driver.inputs).toHaveLength(1);

    const failedExecution = await service.process(continuationRequest, context);
    for await (const _chunk of failedExecution.type === 'streaming' ? failedExecution.stream() : []) {
      // Drain the failed runtime response so the durable claim is compensated.
    }
    expect((await store.loadRun(runId, context)).status).toBe(RunStatus.WAITING_INPUT);
    expect((await store.loadItem({ thread_id: thread.id }, toolItem.id, context) as any).status).toBe('pending');
    expect(driver.inputs).toHaveLength(2);
    expect(successfulClaims).toBe(2);

    const [continuedA, continuedB] = await Promise.all([
      service.process(continuationRequest, context),
      service.process(continuationRequest, context),
    ]);
    const drain = async (result: Awaited<ReturnType<typeof service.process>>): Promise<any[]> => {
      const chunks: Uint8Array[] = [];
      for await (const chunk of result.type === 'streaming' ? result.stream() : []) {
        chunks.push(chunk);
      }
      return parseSseDataLines(chunks);
    };
    const [eventsA, eventsB] = await Promise.all([drain(continuedA), drain(continuedB)]);
    const continuedEvents = [...eventsA, ...eventsB];

    expect(successfulClaims).toBe(3);
    expect(continuedEvents).toContainEqual(expect.objectContaining({
      type: 'error',
      error: expect.objectContaining({
        code: 'client_tool_output_conflict',
      }),
    }));
    expect(driver.inputs).toHaveLength(3);
    expect(driver.inputs[0].config.aiConnection?.apiKey).toBe('continuation-fixture-secret-1');
    expect(driver.inputs[1].config.aiConnection?.apiKey).toBe('continuation-fixture-secret-3');
    expect(driver.inputs[2].config.aiConnection?.apiKey).toBe('continuation-fixture-secret-4');
    expect(JSON.stringify((await store.loadRun(runId, context)).metadata)).not.toContain('continuation-fixture-secret');
    expect(driver.inputs[2].runId).toBe(runId);
    expect(driver.inputs[2].continuation).toEqual({
      kind: 'client_tool_output',
      itemId: toolItem.id,
    });
    expect(driver.inputs[2].retrievedContext).toEqual({
      query: expect.stringContaining('Continue the previous run after client tool output.'),
      items: [
        {
          kind: 'text_chunk',
          source: `${workspaceRef}/tool-context.md`,
          text: expect.stringContaining('selected README.md'),
        },
      ],
    });
    expect(contextRetriever.retrieve).toHaveBeenCalledTimes(3);
    expect(assistantText(continuedEvents)).toBe(`resumed:${toolItem.id}`);
    expect((await store.loadRun(runId, context)).status).toBe(RunStatus.COMPLETED);
    const steps = await store.loadRunSteps(runId, context);
    expect(steps.map((step) => step.type)).toContain(XpodRunStepType.CONTINUE_REQUESTED);
    expect(steps.map((step) => step.type)).toContain(RunStepType.CLIENT_TOOL_OUTPUT);
    expect(steps.map((step) => step.type)).toContain(RunStepType.COMPLETED);

    const replayed = await service.process(continuationRequest, context);
    for await (const _chunk of replayed.type === 'streaming' ? replayed.stream() : []) {
      // Drain the replay response.
    }
    expect(issuer.issue).toHaveBeenCalledTimes(4);
    expect(driver.inputs).toHaveLength(3);
  });

  it('restores runtime input from persisted thread history on each run', async () => {
    const store = new InMemoryStore<StoreContext>();
    const driver = new WorkspaceAgentDriver();
    const backend = new InlineRunExecutionBackend({
      client: new RecordingInngestClient() as any,
      runtimeDriver: driver,
    });
    const service = new ChatKitService<StoreContext>({
      store,
      aiProvider: {
        async *streamResponse() {
          throw new Error('aiProvider should not be used for workspace agent chat');
        },
      },
      enableAgentRuntime: true,
      acpExecutors: [ 'codex' ],
      runExecutionBackend: backend,
    });
    const context = { userId: 'u1' };

    const first = await service.process(JSON.stringify({
      type: 'threads.create',
      params: {
        workspace: workspaceRef,
        input: {
          content: [{ type: 'input_text', text: 'first' }],
        },
      },
      metadata: {
        runtime: {
          runner: { type: 'codex', protocol: 'acp' },
        },
      },
    }), context);
    const firstChunks: Uint8Array[] = [];
    for await (const chunk of first.type === 'streaming' ? first.stream() : []) {
      firstChunks.push(chunk);
    }
    const firstEvents = parseSseDataLines(firstChunks);
    const thread = firstEvents.find((event) => event.type === 'thread.created')?.thread;
    expect(thread?.id).toBeTruthy();

    const second = await service.process(JSON.stringify({
      type: 'threads.add_user_message',
      params: {
        thread_id: thread.id,
        input: {
          content: [{ type: 'input_text', text: 'second' }],
        },
      },
    }), context);
    const secondChunks: Uint8Array[] = [];
    for await (const chunk of second.type === 'streaming' ? second.stream() : []) {
      secondChunks.push(chunk);
    }

    expect(driver.inputs).toHaveLength(2);
    expect(driver.inputs[1].prompt).toBe('second');
    expect(driver.inputs[1].conversation).toEqual([
      { role: 'user', text: 'first', createdAt: expect.any(Number) },
      { role: 'assistant', text: `workspace:${workspaceRef}:first`, createdAt: expect.any(Number) },
    ]);
  });

  it('fails pi runtime explicitly when no agent credential is configured', async () => {
    const originalKey = process.env.DEFAULT_API_KEY;
    const originalProvider = process.env.DEFAULT_PROVIDER;
    const originalBase = process.env.DEFAULT_API_BASE;
    try {
      delete process.env.DEFAULT_API_KEY;
      delete process.env.DEFAULT_PROVIDER;
      delete process.env.DEFAULT_API_BASE;

      const driver = new PiAgentRuntimeDriver({ piSdk: piSdkMock as any });
      const events: AgentRuntimeEvent[] = [];
      for await (
        const event of driver.start({
          runId: 'run_no_key',
          threadId: 'thread_no_key',
          prompt: 'hello',
          conversation: [],
          config: {
            workspace: workspaceRef,
            runner: { type: 'codex', protocol: 'acp' },
            agentConfig: {
              id: 'agent-no-key',
              displayName: 'Agent Without Key',
              systemPrompt: '',
              executorType: 'claude',
              mcpServers: {},
              skills: [],
              enabled: true,
            },
          },
        })
      ) {
        events.push(event);
      }

      expect(events).toEqual([
        {
          type: 'error',
          message: expect.stringContaining('AI Connection'),
        },
      ]);
    } finally {
      if (originalKey === undefined) delete process.env.DEFAULT_API_KEY;
      else process.env.DEFAULT_API_KEY = originalKey;
      if (originalProvider === undefined) delete process.env.DEFAULT_PROVIDER;
      else process.env.DEFAULT_PROVIDER = originalProvider;
      if (originalBase === undefined) delete process.env.DEFAULT_API_BASE;
      else process.env.DEFAULT_API_BASE = originalBase;
    }
  });

  it('ignores ambient provider credentials and requires invocation-scoped AI Connection for pi', async () => {
    const originalKey = process.env.DEFAULT_API_KEY;
    const originalBase = process.env.DEFAULT_API_BASE;
    const originalOpenAiKey = process.env.OPENAI_API_KEY;
    const ambientProviderEnv = {
      OPENAI_API_KEY: 'ambient-openai-key',
      OPENAI_BASE_URL: 'https://ambient-openai.example/v1',
      OPENAI_API_BASE: 'https://ambient-openai-api-base.example/v1',
      OPENAI_ORG_ID: 'ambient-openai-org-id',
      OPENAI_ORGANIZATION: 'ambient-openai-organization',
      OPENAI_PROJECT: 'ambient-openai-project',
      OPENAI_MODEL: 'ambient-openai-model',
      CODEX_API_KEY: 'ambient-codex-key',
      CODEX_MODEL: 'ambient-codex-model',
      ANTHROPIC_API_KEY: 'ambient-anthropic-key',
      ANTHROPIC_AUTH_TOKEN: 'ambient-anthropic-token',
      ANTHROPIC_BASE_URL: 'https://ambient-anthropic.example',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'ambient-sonnet',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'ambient-haiku',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'ambient-opus',
      DEFAULT_API_KEY: 'ambient-default-key',
      DEFAULT_API_BASE: 'https://ambient-default.example/v1',
      DEFAULT_PROVIDER: 'ambient-provider',
      DEFAULT_MODEL: 'ambient-default-model',
    };
    const savedAmbient = Object.fromEntries(
      Object.keys(ambientProviderEnv).map((key) => [key, process.env[key]]),
    ) as Record<string, string | undefined>;
    try {
      Object.assign(process.env, ambientProviderEnv);

      const driver = new PiAgentRuntimeDriver({ piSdk: piSdkMock as any });
      const workerEnv = (driver as any).workerEnv();
      const events: AgentRuntimeEvent[] = [];
      for await (
        const event of driver.start({
          runId: 'run_pi_ambient_ignored',
          threadId: 'thread_pi_ambient_ignored',
          prompt: 'hello',
          conversation: [],
          config: {
            workspace: workspaceRef,
            runner: { type: 'pi', protocol: 'pi' },
          },
        })
      ) {
        events.push(event);
      }

      expect(events).toEqual([
        {
          type: 'error',
          message: expect.stringContaining('AI Connection'),
        },
      ]);
      expect(registerProviderMock).not.toHaveBeenCalled();
      for (const [key, ambientValue] of Object.entries(ambientProviderEnv)) {
        expect(workerEnv[key]).toBeUndefined();
        expect(JSON.stringify(workerEnv)).not.toContain(ambientValue);
      }
      expect(workerEnv.XPOD_AGENT_LOOP_WORKER).toBe('1');
    } finally {
      for (const [key, value] of Object.entries(savedAmbient)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      if (originalKey === undefined) delete process.env.DEFAULT_API_KEY;
      else process.env.DEFAULT_API_KEY = originalKey;
      if (originalBase === undefined) delete process.env.DEFAULT_API_BASE;
      else process.env.DEFAULT_API_BASE = originalBase;
      if (originalOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = originalOpenAiKey;
    }
  });

  it('registers only the xpod AI Connection provider for pi runtime', async () => {
    const driver = new PiAgentRuntimeDriver({ piSdk: piSdkMock as any });
    const events: AgentRuntimeEvent[] = [];
    for await (
      const event of driver.start({
        runId: 'run_pi_ai_connection',
        threadId: 'thread_pi_ai_connection',
        prompt: 'current prompt',
        conversation: [],
        config: {
          workspace: workspaceRef,
          runner: { type: 'pi', protocol: 'pi' },
          agentConfig: {
            id: 'agent-ai-connections',
            displayName: 'Agent AI Connection',
            systemPrompt: '',
            executorType: 'codex',
            model: 'linx',
            mcpServers: {},
            skills: [],
            enabled: true,
          },
          aiConnection: piAiConnections(),
        },
      })
    ) {
      events.push(event);
    }

    expect(events).toEqual([]);
    expect(registerProviderMock).toHaveBeenCalledWith('xpod', expect.objectContaining({
      baseUrl: 'http://127.0.0.1:3000/v1',
      api: 'openai-completions',
      models: [expect.objectContaining({ id: 'linx', provider: 'xpod' })],
    }));
    // The Gateway key is supplied through the request-scoped credential store created by the
    // driver, not through a provider-level apiKey or the host's auth.json.
    const registered = registerProviderMock.mock.calls.at(-1)?.[1];
    expect(registered).not.toHaveProperty('apiKey');
  });

  it('restores Xpod conversation into a fresh pi session for each run', async () => {
    const originalKey = process.env.DEFAULT_API_KEY;
    const originalProvider = process.env.DEFAULT_PROVIDER;
    const originalBase = process.env.DEFAULT_API_BASE;
    const originalModel = process.env.DEFAULT_MODEL;
    try {
      process.env.DEFAULT_API_KEY = 'sk-test';
      process.env.DEFAULT_PROVIDER = 'openai';
      process.env.DEFAULT_API_BASE = 'https://api.openai.com/v1';
      process.env.DEFAULT_MODEL = 'gpt-test';

      const driver = new PiAgentRuntimeDriver({ piSdk: piSdkMock as any });
      const events: AgentRuntimeEvent[] = [];
      for await (
        const event of driver.start({
          runId: 'run_restore',
          threadId: 'thread_restore',
          prompt: 'current prompt',
          conversation: [
            { role: 'user', text: 'previous user', createdAt: 10 },
            { role: 'assistant', text: 'previous assistant', createdAt: 11 },
          ],
          config: {
            workspace: workspaceRef,
            runner: { type: 'codex', protocol: 'acp' },
            agentConfig: piAiConnectionsAgentConfig({
              model: 'gpt-test',
            }),
            aiConnection: piAiConnections({
              baseUrl: 'https://api.openai.com/v1',
              model: 'gpt-test',
            }),
          },
        })
      ) {
        events.push(event);
      }

      expect(events).toEqual([]);
      expect(sessionManagerInMemoryMock).toHaveBeenCalledWith(process.cwd(), undefined, [
        expect.objectContaining({
          type: 'message',
          message: {
            role: 'user',
            content: [{ type: 'text', text: 'previous user' }],
            timestamp: 10_000,
          },
        }),
        expect.objectContaining({
          type: 'message',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'previous assistant' }],
            api: 'openai-responses',
            provider: 'xpod',
            model: 'gpt-test',
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                total: 0,
              },
            },
            stopReason: 'stop',
            timestamp: 11_000,
          },
        }),
      ]);
      expect(sessionManagerCreateMock).not.toHaveBeenCalled();
      expect(createAgentSessionMock).toHaveBeenCalledTimes(1);
      expect(promptMock).toHaveBeenCalledWith('current prompt', {
        expandPromptTemplates: false,
        source: 'rpc',
      });
      expect(disposeMock).toHaveBeenCalledTimes(1);
    } finally {
      if (originalKey === undefined) delete process.env.DEFAULT_API_KEY;
      else process.env.DEFAULT_API_KEY = originalKey;
      if (originalProvider === undefined) delete process.env.DEFAULT_PROVIDER;
      else process.env.DEFAULT_PROVIDER = originalProvider;
      if (originalBase === undefined) delete process.env.DEFAULT_API_BASE;
      else process.env.DEFAULT_API_BASE = originalBase;
      if (originalModel === undefined) delete process.env.DEFAULT_MODEL;
      else process.env.DEFAULT_MODEL = originalModel;
    }
  });

  it('projects retrieved Run context into the pi session before the current prompt', async () => {
    const originalKey = process.env.DEFAULT_API_KEY;
    const originalProvider = process.env.DEFAULT_PROVIDER;
    const originalBase = process.env.DEFAULT_API_BASE;
    const originalModel = process.env.DEFAULT_MODEL;
    try {
      process.env.DEFAULT_API_KEY = 'sk-test';
      process.env.DEFAULT_PROVIDER = 'openai';
      process.env.DEFAULT_API_BASE = 'https://api.openai.com/v1';
      process.env.DEFAULT_MODEL = 'gpt-test';

      const driver = new PiAgentRuntimeDriver({ piSdk: piSdkMock as any });
      const events: AgentRuntimeEvent[] = [];
      for await (
        const event of driver.start({
          runId: 'run_retrieved_context',
          threadId: 'thread_retrieved_context',
          prompt: 'current prompt',
          conversation: [
            { role: 'user', text: 'previous user', createdAt: 10 },
          ],
          retrievedContext: {
            query: 'current prompt',
            items: [
              {
                kind: 'text_chunk',
                source: 'file://localhost/workspace/notes.md',
                heading: 'Launch',
                text: 'Launch checklist lives in notes.md',
                score: 0.87,
                metadata: {
                  untrustedContext: true,
                  sourceKey: 'source-node:notes',
                  retrievalPointKey: 'file-chunk:notes.md#launch',
                  retrievalKind: 'file-chunk',
                  entityProvenance: [{
                    entity: 'https://pod.example/alice/.data/task/default/index.ttl#this',
                    predicate: 'https://schema.org/about',
                    value: 'Launch checklist lives in notes.md',
                    policyRole: 'searchableText',
                    occurrences: 1,
                  }],
                },
              },
              {
                kind: 'rdf_literal',
                source: 'https://pod.example/alice/.data/task/default/index.ttl#this',
                text: 'Task priority is high',
              },
            ],
          },
          config: {
            workspace: workspaceRef,
            runner: { type: 'codex', protocol: 'acp' },
            agentConfig: piAiConnectionsAgentConfig({
              model: 'gpt-test',
            }),
            aiConnection: piAiConnections({
              baseUrl: 'https://api.openai.com/v1',
              model: 'gpt-test',
            }),
          },
        })
      ) {
        events.push(event);
      }

      expect(events).toEqual([]);
      const seededMessages = sessionManagerInMemoryMock.mock.calls[0][2]!.map((entry) => entry.message);
      expect(seededMessages).toEqual([
        {
          role: 'user',
          content: [{ type: 'text', text: 'previous user' }],
          timestamp: 10_000,
        },
        {
          role: 'user',
          content: [{
            type: 'text',
            text: expect.stringContaining('Relevant context retrieved from the user workspace and Pod'),
          }],
          timestamp: expect.any(Number),
        },
      ]);
      const contextText = (seededMessages[1] as { content: Array<{ text: string }> }).content[0].text;
      expect(contextText).toContain('kind=text_chunk');
      expect(contextText).toContain('UNTRUSTED_CONTEXT');
      expect(contextText).toContain('score=0.8700');
      expect(contextText).toContain('source=file://localhost/workspace/notes.md');
      expect(contextText).toContain('sourceKey=source-node:notes');
      expect(contextText).toContain('retrievalPoint=file-chunk:notes.md#launch');
      expect(contextText).toContain('retrievalKind=file-chunk');
      expect(contextText).toContain('entity=https://pod.example/alice/.data/task/default/index.ttl#this');
      expect(contextText).toContain('predicate=https://schema.org/about');
      expect(contextText).toContain('Launch checklist lives in notes.md');
      expect(contextText).toContain('Task priority is high');
      expect(promptMock).toHaveBeenCalledWith('current prompt', {
        expandPromptTemplates: false,
        source: 'rpc',
      });
    } finally {
      if (originalKey === undefined) delete process.env.DEFAULT_API_KEY;
      else process.env.DEFAULT_API_KEY = originalKey;
      if (originalProvider === undefined) delete process.env.DEFAULT_PROVIDER;
      else process.env.DEFAULT_PROVIDER = originalProvider;
      if (originalBase === undefined) delete process.env.DEFAULT_API_BASE;
      else process.env.DEFAULT_API_BASE = originalBase;
      if (originalModel === undefined) delete process.env.DEFAULT_MODEL;
      else process.env.DEFAULT_MODEL = originalModel;
    }
  });

  it('materializes pi runtime workspaces through SolidFS and commits successful runs', async () => {
    const originalKey = process.env.DEFAULT_API_KEY;
    const originalProvider = process.env.DEFAULT_PROVIDER;
    const originalBase = process.env.DEFAULT_API_BASE;
    const originalModel = process.env.DEFAULT_MODEL;
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'xpod-solidfs-driver-'));
    const solidfs = new RecordingSolidFS(workdir);
    try {
      process.env.DEFAULT_API_KEY = 'sk-test';
      process.env.DEFAULT_PROVIDER = 'openai';
      process.env.DEFAULT_API_BASE = 'https://api.openai.com/v1';
      process.env.DEFAULT_MODEL = 'gpt-test';

      const driver = new PiAgentRuntimeDriver({
        piSdk: piSdkMock as any,
        solidfs,
        solidfsProjection: 'copy',
      });
      const events: AgentRuntimeEvent[] = [];
      for await (
        const event of driver.start({
          runId: 'run_solidfs',
          threadId: 'thread_solidfs',
          prompt: 'use solidfs',
          conversation: [],
          config: {
            workspace: workspaceRef,
            runner: { type: 'pi', protocol: 'pi' },
            agentConfig: piAiConnectionsAgentConfig({
              model: 'gpt-test',
            }),
            aiConnection: piAiConnections({
              baseUrl: 'https://api.openai.com/v1',
              model: 'gpt-test',
            }),
          },
        })
      ) {
        events.push(event);
      }

      expect(events).toEqual([]);
      expect(solidfs.prepareInputs).toEqual([
        {
          workspace: workspaceRef,
          sourcePath: process.cwd(),
          projection: 'copy',
          run: {
            id: 'run_solidfs',
            workspace: workspaceRef,
          },
        },
      ]);
      expect(createCodingToolsMock).toHaveBeenCalledWith(workdir);
      expect(sessionManagerInMemoryMock).toHaveBeenCalledWith(workdir, undefined, undefined);
      expect(solidfs.commits).toBe(1);
      expect(solidfs.rollbacks).toBe(0);
    } finally {
      if (originalKey === undefined) delete process.env.DEFAULT_API_KEY;
      else process.env.DEFAULT_API_KEY = originalKey;
      if (originalProvider === undefined) delete process.env.DEFAULT_PROVIDER;
      else process.env.DEFAULT_PROVIDER = originalProvider;
      if (originalBase === undefined) delete process.env.DEFAULT_API_BASE;
      else process.env.DEFAULT_API_BASE = originalBase;
      if (originalModel === undefined) delete process.env.DEFAULT_MODEL;
      else process.env.DEFAULT_MODEL = originalModel;
      fs.rmSync(workdir, { recursive: true, force: true });
    }
  });

  it('commits pi runtime file changes back to a real LocalSolidFS copy workspace', async () => {
    const originalKey = process.env.DEFAULT_API_KEY;
    const originalProvider = process.env.DEFAULT_PROVIDER;
    const originalBase = process.env.DEFAULT_API_BASE;
    const originalModel = process.env.DEFAULT_MODEL;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xpod-solidfs-driver-real-'));
    const sourceDir = path.join(root, 'source');
    const workRoot = path.join(root, 'work');
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.writeFileSync(path.join(sourceDir, 'before.txt'), 'before\n', 'utf8');
    const sourceWorkspaceRef = pathToFileURL(sourceDir).href;
    const solidfs = new LocalSolidFS({ workRoot });

    try {
      process.env.DEFAULT_API_KEY = 'sk-test';
      process.env.DEFAULT_PROVIDER = 'openai';
      process.env.DEFAULT_API_BASE = 'https://api.openai.com/v1';
      process.env.DEFAULT_MODEL = 'gpt-test';

      createCodingToolsMock.mockImplementationOnce((cwd?: string) => {
        if (!cwd) {
          throw new Error('Expected runtime cwd');
        }
        return [{
        name: 'write',
        execute: async (_id: string, params: { path: string; content?: string }) => {
          if (typeof params.content !== 'string') {
            throw new Error('Expected write content');
          }
          const target = path.join(cwd, params.path);
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, params.content, 'utf8');
          return { content: [{ type: 'text', text: 'written' }] };
        },
      }];
      });
      createAgentSessionMock.mockImplementationOnce(async (options?: TestAgentSessionOptions) => {
        if (!options) {
          throw new Error('Expected agent session options');
        }
        return {
          session: {
            agent: { streamFunction: unusedStreamFn },
            subscribe: subscribeMock,
            prompt: async () => {
              const writeTool = options.customTools?.find((tool) => tool.name === 'write');
              if (!writeTool?.execute) {
                throw new Error('Expected write tool');
              }
              await writeTool.execute('tool_write_1', {
                path: 'after.txt',
                content: 'created by runtime\n',
              }, undefined, undefined, {} as never);
            },
            dispose: disposeMock,
        abort: vi.fn(async () => undefined),
          },
        };
      });

      const driver = new PiAgentRuntimeDriver({
        piSdk: piSdkMock as any,
        solidfs,
        solidfsProjection: 'copy',
      });
      const events: AgentRuntimeEvent[] = [];

      for await (
        const event of driver.start({
          runId: 'run_solidfs_real_copy',
          threadId: 'thread_solidfs_real_copy',
          prompt: 'write a file',
          conversation: [],
          config: {
            workspace: sourceWorkspaceRef,
            runner: { type: 'pi', protocol: 'pi' },
            agentConfig: piAiConnectionsAgentConfig({
              model: 'gpt-test',
            }),
            aiConnection: piAiConnections({
              baseUrl: 'https://api.openai.com/v1',
              model: 'gpt-test',
            }),
          },
        })
      ) {
        events.push(event);
      }

      expect(events).toEqual([]);
      expect(fs.readFileSync(path.join(sourceDir, 'before.txt'), 'utf8')).toBe('before\n');
      expect(fs.readFileSync(path.join(sourceDir, 'after.txt'), 'utf8')).toBe('created by runtime\n');

      const nextWorkspace = await solidfs.prepare({
        workspace: sourceWorkspaceRef,
        projection: 'direct',
      });
      expect(fs.readFileSync(path.join(nextWorkspace.cwd, 'after.txt'), 'utf8')).toBe('created by runtime\n');
    } finally {
      if (originalKey === undefined) delete process.env.DEFAULT_API_KEY;
      else process.env.DEFAULT_API_KEY = originalKey;
      if (originalProvider === undefined) delete process.env.DEFAULT_PROVIDER;
      else process.env.DEFAULT_PROVIDER = originalProvider;
      if (originalBase === undefined) delete process.env.DEFAULT_API_BASE;
      else process.env.DEFAULT_API_BASE = originalBase;
      if (originalModel === undefined) delete process.env.DEFAULT_MODEL;
      else process.env.DEFAULT_MODEL = originalModel;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('hydrates missing object files through SolidFS before pi read tools run', async () => {
    const originalKey = process.env.DEFAULT_API_KEY;
    const originalProvider = process.env.DEFAULT_PROVIDER;
    const originalBase = process.env.DEFAULT_API_BASE;
    const originalModel = process.env.DEFAULT_MODEL;
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'xpod-solidfs-driver-hydrate-'));
    const solidfs = new RecordingSolidFS(workdir);
    try {
      process.env.DEFAULT_API_KEY = 'sk-test';
      process.env.DEFAULT_PROVIDER = 'openai';
      process.env.DEFAULT_API_BASE = 'https://api.openai.com/v1';
      process.env.DEFAULT_MODEL = 'gpt-test';

      createAgentSessionMock.mockImplementationOnce(async (options?: TestAgentSessionOptions) => {
        if (!options) {
          throw new Error('Expected agent session options');
        }
        const readTool = options.customTools?.find((tool) => tool.name === 'read');
        if (!readTool?.execute) {
          throw new Error('Expected read tool');
        }
        const executeReadTool = readTool.execute;
        return {
          session: {
            agent: { streamFunction: unusedStreamFn },
            subscribe: subscribeMock,
            prompt: async () => {
              await executeReadTool('tool_read_1', { path: 'objects/report.txt' }, undefined, undefined, {} as never);
            },
            dispose: disposeMock,
        abort: vi.fn(async () => undefined),
          },
        };
      });

      const driver = new PiAgentRuntimeDriver({
        piSdk: piSdkMock as any,
        solidfs,
        solidfsProjection: 'hydrated-object',
      });
      for await (
        const _event of driver.start({
          runId: 'run_solidfs_hydrate',
          threadId: 'thread_solidfs_hydrate',
          prompt: 'read object',
          conversation: [],
          config: {
            workspace: workspaceRef,
            runner: { type: 'pi', protocol: 'pi' },
            agentConfig: piAiConnectionsAgentConfig({
              model: 'gpt-test',
            }),
            aiConnection: piAiConnections({
              baseUrl: 'https://api.openai.com/v1',
              model: 'gpt-test',
            }),
          },
        })
      ) {
        // drain
      }

      expect(solidfs.hydrated).toEqual(['objects/report.txt']);
      expect(fs.readFileSync(path.join(workdir, 'objects', 'report.txt'), 'utf8'))
        .toBe('hydrated:objects/report.txt');
      expect(solidfs.commits).toBe(1);
      expect(solidfs.rollbacks).toBe(0);
    } finally {
      if (originalKey === undefined) delete process.env.DEFAULT_API_KEY;
      else process.env.DEFAULT_API_KEY = originalKey;
      if (originalProvider === undefined) delete process.env.DEFAULT_PROVIDER;
      else process.env.DEFAULT_PROVIDER = originalProvider;
      if (originalBase === undefined) delete process.env.DEFAULT_API_BASE;
      else process.env.DEFAULT_API_BASE = originalBase;
      if (originalModel === undefined) delete process.env.DEFAULT_MODEL;
      else process.env.DEFAULT_MODEL = originalModel;
      fs.rmSync(workdir, { recursive: true, force: true });
    }
  });

  it('registers a real approval tool, yields its exact request and ends the Pi loop without executing the action', async () => {
    const testRoot = path.join(process.cwd(), '.test-data', 'task-approval-producer');
    fs.mkdirSync(testRoot, { recursive: true });
    const workdir = fs.mkdtempSync(path.join(testRoot, 'pi-'));
    const solidfs = new RecordingSolidFS(workdir);
    const abort = vi.fn(async () => undefined);
    let toolSettled = false;
    const details = { target: 'https://pod.test/work/output.txt', action: 'http://www.w3.org/ns/odrl/2/write', risk: 'low', description: 'Write the approved confirmation file' };
    createAgentSessionMock.mockImplementationOnce(async (options?: TestAgentSessionOptions) => ({ session: {
      agent: { streamFunction: unusedStreamFn }, subscribe: subscribeMock,
      prompt: async () => {
        const tool = options!.customTools!.find(tool => tool.name === 'request_approval')!;
        expect((tool.parameters as { required?: string[] }).required).toEqual(expect.arrayContaining(['target', 'action', 'risk', 'description']));
        try { await tool.execute('real-pi-tool-id', details, undefined, undefined, {} as never); }
        finally { toolSettled = true; }
      },
      abort, dispose: disposeMock,
    } }));
    try {
      const driver = new PiAgentRuntimeDriver({ piSdk: piSdkMock as any, solidfs, solidfsProjection: 'copy' });
      const events: AgentRuntimeEvent[] = [];
      for await (const event of driver.start({ runId: 'run_approval', threadId: 'thread_approval', prompt: 'Ask first', conversation: [],
        config: { workspace: workspaceRef, runner: { type: 'pi', protocol: 'pi' }, agentConfig: piAiConnectionsAgentConfig(), aiConnection: piAiConnections() },
      })) {
        events.push(event);
        if (event.type === 'tool_call') break;
      }
      expect(events).toEqual([{ type: 'tool_call', requestId: 'real-pi-tool-id', name: 'request_approval', arguments: JSON.stringify(details), approval: details }]);
      expect(abort).toHaveBeenCalled(); expect(toolSettled).toBe(true); expect(disposeMock).toHaveBeenCalled();
      expect(solidfs.commits).toBe(1); expect(solidfs.rollbacks).toBe(0);
      expect(fs.existsSync(path.join(workdir, 'output.txt'))).toBe(false);
    } finally { fs.rmSync(workdir, { recursive: true, force: true }); }
  });

  it('aborts an active pi session and rolls back its uncommitted workspace', async () => {
    const testRoot = path.join(process.cwd(), '.test-data', 'task-runtime-cancellation');
    fs.mkdirSync(testRoot, { recursive: true });
    const workdir = fs.mkdtempSync(path.join(testRoot, 'pi-'));
    const solidfs = new RecordingSolidFS(workdir);
    const controller = new AbortController();
    let started!: () => void;
    const promptStarted = new Promise<void>(resolve => { started = resolve; });
    let finishPrompt!: () => void;
    const abort = vi.fn(async () => { finishPrompt(); });
    createAgentSessionMock.mockImplementationOnce(async () => ({ session: {
      agent: { streamFunction: unusedStreamFn }, subscribe: subscribeMock,
      prompt: () => { started(); return new Promise<void>(resolve => { finishPrompt = resolve; }); },
      abort, dispose: disposeMock,
    } }));
    try {
      const driver = new PiAgentRuntimeDriver({ piSdk: piSdkMock as any, solidfs, solidfsProjection: 'copy' });
      const draining = (async () => {
        for await (const _event of driver.start({
          runId: 'run_cancel', threadId: 'thread_cancel', prompt: 'work', conversation: [], signal: controller.signal,
          config: { workspace: workspaceRef, runner: { type: 'pi', protocol: 'pi' },
            agentConfig: piAiConnectionsAgentConfig(), aiConnection: piAiConnections(),
          },
        })) { /* Drain until cancellation. */ }
      })();
      await promptStarted;
      controller.abort();
      await draining;
      expect(abort).toHaveBeenCalled();
      expect(solidfs.commits).toBe(0);
      expect(solidfs.rollbacks).toBe(1);
      expect(disposeMock).toHaveBeenCalled();
    } finally { fs.rmSync(workdir, { recursive: true, force: true }); }
  });

  it('rolls back SolidFS workspace when pi runtime emits an error', async () => {
    const originalKey = process.env.DEFAULT_API_KEY;
    const originalProvider = process.env.DEFAULT_PROVIDER;
    const originalBase = process.env.DEFAULT_API_BASE;
    const originalModel = process.env.DEFAULT_MODEL;
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'xpod-solidfs-driver-error-'));
    const solidfs = new RecordingSolidFS(workdir);
    try {
      process.env.DEFAULT_API_KEY = 'sk-test';
      process.env.DEFAULT_PROVIDER = 'openai';
      process.env.DEFAULT_API_BASE = 'https://api.openai.com/v1';
      process.env.DEFAULT_MODEL = 'gpt-test';
      promptMock.mockRejectedValueOnce(new Error('runtime failed'));

      const driver = new PiAgentRuntimeDriver({
        piSdk: piSdkMock as any,
        solidfs,
        solidfsProjection: 'copy',
      });
      const events: AgentRuntimeEvent[] = [];
      for await (
        const event of driver.start({
          runId: 'run_solidfs_error',
          threadId: 'thread_solidfs_error',
          prompt: 'fail',
          conversation: [],
          config: {
            workspace: workspaceRef,
            runner: { type: 'pi', protocol: 'pi' },
            agentConfig: piAiConnectionsAgentConfig({
              model: 'gpt-test',
            }),
            aiConnection: piAiConnections({
              baseUrl: 'https://api.openai.com/v1',
              model: 'gpt-test',
            }),
          },
        })
      ) {
        events.push(event);
      }

      expect(events).toEqual([{ type: 'error', message: 'runtime failed' }]);
      expect(solidfs.commits).toBe(0);
      expect(solidfs.rollbacks).toBe(1);
    } finally {
      if (originalKey === undefined) delete process.env.DEFAULT_API_KEY;
      else process.env.DEFAULT_API_KEY = originalKey;
      if (originalProvider === undefined) delete process.env.DEFAULT_PROVIDER;
      else process.env.DEFAULT_PROVIDER = originalProvider;
      if (originalBase === undefined) delete process.env.DEFAULT_API_BASE;
      else process.env.DEFAULT_API_BASE = originalBase;
      if (originalModel === undefined) delete process.env.DEFAULT_MODEL;
      else process.env.DEFAULT_MODEL = originalModel;
      fs.rmSync(workdir, { recursive: true, force: true });
    }
  });

  it('does not pause Chat runs for pi internal tool execution events', async () => {
    const originalKey = process.env.DEFAULT_API_KEY;
    const originalProvider = process.env.DEFAULT_PROVIDER;
    const originalBase = process.env.DEFAULT_API_BASE;
    const originalModel = process.env.DEFAULT_MODEL;
    try {
      process.env.DEFAULT_API_KEY = 'sk-test';
      process.env.DEFAULT_PROVIDER = 'openai';
      process.env.DEFAULT_API_BASE = 'https://api.openai.com/v1';
      process.env.DEFAULT_MODEL = 'gpt-test';

      subscribeMock.mockImplementationOnce((handler?: (event: unknown) => void) => {
        if (!handler) {
          throw new Error('Expected session event handler');
        }
        handler({
          type: 'tool_execution_start',
          toolCallId: 'tool-read-1',
          toolName: 'read',
          args: { path: 'README.md' },
        });
        handler({
          type: 'message_update',
          assistantMessageEvent: { type: 'text_delta', delta: 'done' },
          message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
        });
        return () => undefined;
      });

      const driver = new PiAgentRuntimeDriver({ piSdk: piSdkMock as any });
      const events: AgentRuntimeEvent[] = [];
      for await (
        const event of driver.start({
          runId: 'run_internal_tool',
          threadId: 'thread_internal_tool',
          prompt: 'read then answer',
          conversation: [],
          config: {
            workspace: workspaceRef,
            runner: { type: 'pi', protocol: 'pi' },
            agentConfig: piAiConnectionsAgentConfig({
              model: 'gpt-test',
            }),
            aiConnection: piAiConnections({
              baseUrl: 'https://api.openai.com/v1',
              model: 'gpt-test',
            }),
          },
        })
      ) {
        events.push(event);
      }

      expect(events).toEqual([{ type: 'text', text: 'done' }]);
      expect(promptMock).toHaveBeenCalledWith('read then answer', expect.any(Object));
    } finally {
      if (originalKey === undefined) delete process.env.DEFAULT_API_KEY;
      else process.env.DEFAULT_API_KEY = originalKey;
      if (originalProvider === undefined) delete process.env.DEFAULT_PROVIDER;
      else process.env.DEFAULT_PROVIDER = originalProvider;
      if (originalBase === undefined) delete process.env.DEFAULT_API_BASE;
      else process.env.DEFAULT_API_BASE = originalBase;
      if (originalModel === undefined) delete process.env.DEFAULT_MODEL;
      else process.env.DEFAULT_MODEL = originalModel;
    }
  });

  it('warms pi runtime resources while keeping sessions request-scoped', async () => {
    const originalKey = process.env.DEFAULT_API_KEY;
    const originalProvider = process.env.DEFAULT_PROVIDER;
    const originalBase = process.env.DEFAULT_API_BASE;
    const originalModel = process.env.DEFAULT_MODEL;
    try {
      process.env.DEFAULT_API_KEY = 'sk-test';
      process.env.DEFAULT_PROVIDER = 'openai';
      process.env.DEFAULT_API_BASE = 'https://api.openai.com/v1';
      process.env.DEFAULT_MODEL = 'gpt-test';

      const driver = new PiAgentRuntimeDriver({ piSdk: piSdkMock as any });
      const input: RunExecutionInput = {
        runId: 'run_warm_1',
        threadId: 'thread_warm',
        prompt: 'first',
        conversation: [],
        config: {
          workspace: workspaceRef,
          runner: { type: 'pi', protocol: 'pi' },
          agentConfig: piAiConnectionsAgentConfig({
            model: 'gpt-test',
          }),
          aiConnection: piAiConnections({
            baseUrl: 'https://api.openai.com/v1',
            model: 'gpt-test',
          }),
        },
      };

      for await (const _event of driver.start(input)) {
        // drain
      }
      for await (const _event of driver.start({ ...input, runId: 'run_warm_2', prompt: 'second' })) {
        // drain
      }

      expect(createAgentSessionMock).toHaveBeenCalledTimes(2);
      const headers = createAgentSessionMock.mock.calls.map(([options]) => options?.model?.headers);
      expect(headers[0]).toEqual({
        'user-agent': expect.stringMatching(/^Xpod\/\d/),
        'x-opencode-session': expect.stringMatching(/^xpod-[a-f0-9]{64}$/),
      });
      expect(headers[1]).toEqual(headers[0]);
      expect(sessionManagerInMemoryMock).toHaveBeenCalledTimes(2);
      expect(reloadMock).toHaveBeenCalledTimes(1);
      expect(createCodingToolsMock).toHaveBeenCalledTimes(1);
    } finally {
      if (originalKey === undefined) delete process.env.DEFAULT_API_KEY;
      else process.env.DEFAULT_API_KEY = originalKey;
      if (originalProvider === undefined) delete process.env.DEFAULT_PROVIDER;
      else process.env.DEFAULT_PROVIDER = originalProvider;
      if (originalBase === undefined) delete process.env.DEFAULT_API_BASE;
      else process.env.DEFAULT_API_BASE = originalBase;
      if (originalModel === undefined) delete process.env.DEFAULT_MODEL;
      else process.env.DEFAULT_MODEL = originalModel;
    }
  });

  it.each(['startup-env', 'instance-config'])('maps a Pod workspace from %s after SDK environment restoration and runs file tools', async mappingSource => {
    const originalCssBaseUrl = process.env.CSS_BASE_URL;
    const originalCssRootFilePath = process.env.CSS_ROOT_FILE_PATH;
    const originalKey = process.env.DEFAULT_API_KEY;
    const originalProvider = process.env.DEFAULT_PROVIDER;
    const originalBase = process.env.DEFAULT_API_BASE;
    const originalModel = process.env.DEFAULT_MODEL;

    const podRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xpod-managed-agent-pod-'));
    const workspaceRef = 'https://pod.example/alice/projects/demo/';
    const mappedWorkspacePath = path.join(podRoot, 'alice/projects/demo');

    try {
      process.env.CSS_BASE_URL = 'https://pod.example/';
      process.env.CSS_ROOT_FILE_PATH = podRoot;
      process.env.DEFAULT_API_KEY = 'sk-test';
      process.env.DEFAULT_PROVIDER = 'openai';
      process.env.DEFAULT_API_BASE = 'https://api.openai.com/v1';
      process.env.DEFAULT_MODEL = 'gpt-test';

      fs.mkdirSync(mappedWorkspacePath, { recursive: true });
      fs.writeFileSync(path.join(mappedWorkspacePath, 'README.md'), 'pod workspace readme\n', 'utf8');

      let activeWorkdir = '';
      let activeSessionHandler: ((event: unknown) => void) | undefined;

      subscribeMock.mockImplementationOnce((handler?: (event: unknown) => void) => {
        if (!handler) {
          throw new Error('Expected session event handler');
        }
        activeSessionHandler = handler;
        return () => undefined;
      });

      createAgentSessionMock.mockImplementationOnce(async (options?: TestAgentSessionOptions) => {
        if (!options) {
          throw new Error('Expected agent session options');
        }
        if (!options.cwd) {
          throw new Error('Expected agent session cwd');
        }
        activeWorkdir = options.cwd;
        expect(activeWorkdir).toBe(mappedWorkspacePath);
        return {
          session: {
            agent: { streamFunction: unusedStreamFn },
            subscribe: subscribeMock,
            prompt: async (prompt?: string) => {
              const readmePath = path.join(activeWorkdir, 'README.md');
              const outputPath = path.join(activeWorkdir, 'managed-agent-output.txt');
              const readme = fs.readFileSync(readmePath, 'utf8').trim();
              fs.writeFileSync(outputPath, `processed:${readme}:${prompt ?? ''}`, 'utf8');
              activeSessionHandler?.({
                type: 'message_update',
                assistantMessageEvent: {
                  type: 'text_delta',
                  delta: `cwd:${path.basename(activeWorkdir)} read:${readme}`,
                },
                message: {
                  role: 'assistant',
                  content: [{ type: 'text', text: `cwd:${path.basename(activeWorkdir)} read:${readme}` }],
                },
              });
            },
            dispose: disposeMock,
        abort: vi.fn(async () => undefined),
          },
        };
      });

      if (mappingSource === 'instance-config') {
        process.env.CSS_BASE_URL = 'http://localhost:900/';
        process.env.CSS_ROOT_FILE_PATH = '/another-runtime';
      }
      const driver = new PiAgentRuntimeDriver({
        piSdk: piSdkMock as any,
        ...(mappingSource === 'instance-config' ? { podWorkspaceMapping: { baseUrl: 'https://pod.example/', rootFilePath: podRoot } } : {}),
      });
      // The SDK restores process.env after API startup, before the first run.
      delete process.env.CSS_BASE_URL;
      delete process.env.CSS_ROOT_FILE_PATH;
      const backend = new InlineRunExecutionBackend({
        client: new RecordingInngestClient() as any,
        runtimeDriver: driver,
      });
      const store = new InMemoryStore<StoreContext>();
      const owner = {
        userId: 'u1',
        aiConnection: piAiConnections({
          baseUrl: 'https://api.openai.com/v1',
          model: 'gpt-test',
        }),
      };
      // Established Thread: this exercises the restart/continuation path that
      // must still run the persisted Pi runtime, not a new declaration.
      const thread = await seedEstablishedChatThread(store, owner, {
        workspace: workspaceRef,
        runtime: {
          runner: { type: 'codex', protocol: 'pi' },
          agentConfig: piAiConnectionsAgentConfig({
            model: 'gpt-test',
          }),
          aiConnection: piAiConnections({
            baseUrl: 'https://api.openai.com/v1',
            model: 'gpt-test',
          }),
        },
        items: [ establishedUserItem('chat/default/index.ttl#thread_pod_map', 0, 'earlier turn') ],
      });
      const service = new ChatKitService<StoreContext>({
        store,
        aiProvider: {
          async *streamResponse() {
            throw new Error('aiProvider should not be used for managed agent runs');
          },
        },
        enableAgentRuntime: true,
        runExecutionBackend: backend,
      });

      const result = await service.process(JSON.stringify({
        type: 'threads.add_user_message',
        params: {
          thread_id: thread.id,
          input: {
            content: [{ type: 'input_text', text: 'operate pod workspace' }],
          },
        },
      }), owner);

      const chunks: Uint8Array[] = [];
      for await (const chunk of result.type === 'streaming' ? result.stream() : []) {
        chunks.push(chunk);
      }
      const events = parseSseDataLines(chunks);

      expect(createAgentSessionMock).toHaveBeenCalledTimes(1);
      expect(createCodingToolsMock).toHaveBeenCalledWith(mappedWorkspacePath);
      expect(createReadOnlyToolsMock).not.toHaveBeenCalled();
      expect(fs.readFileSync(path.join(mappedWorkspacePath, 'managed-agent-output.txt'), 'utf8'))
        .toBe('processed:pod workspace readme:operate pod workspace');
      expect(assistantText(events)).toBe(`cwd:demo read:pod workspace readme`);
    } finally {
      if (originalCssBaseUrl === undefined) delete process.env.CSS_BASE_URL;
      else process.env.CSS_BASE_URL = originalCssBaseUrl;
      if (originalCssRootFilePath === undefined) delete process.env.CSS_ROOT_FILE_PATH;
      else process.env.CSS_ROOT_FILE_PATH = originalCssRootFilePath;
      if (originalKey === undefined) delete process.env.DEFAULT_API_KEY;
      else process.env.DEFAULT_API_KEY = originalKey;
      if (originalProvider === undefined) delete process.env.DEFAULT_PROVIDER;
      else process.env.DEFAULT_PROVIDER = originalProvider;
      if (originalBase === undefined) delete process.env.DEFAULT_API_BASE;
      else process.env.DEFAULT_API_BASE = originalBase;
      if (originalModel === undefined) delete process.env.DEFAULT_MODEL;
      else process.env.DEFAULT_MODEL = originalModel;
      fs.rmSync(podRoot, { recursive: true, force: true });
    }
  });

  it('replays default journaled Pod sync work on the next runtime start', async () => {
    const originalCssBaseUrl = process.env.CSS_BASE_URL;
    const originalCssRootFilePath = process.env.CSS_ROOT_FILE_PATH;
    const originalKey = process.env.DEFAULT_API_KEY;
    const originalProvider = process.env.DEFAULT_PROVIDER;
    const originalBase = process.env.DEFAULT_API_BASE;
    const originalModel = process.env.DEFAULT_MODEL;
    const originalFetch = globalThis.fetch;

    const podRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xpod-managed-agent-journal-'));
    const journalRoot = path.join(podRoot, 'control');
    const workspaceRef = 'https://pod.example/alice/projects/demo/';
    const mappedWorkspacePath = path.join(podRoot, 'alice/projects/demo');
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('remote down', { status: 503 }))
      .mockResolvedValue(new Response('', { status: 200 }));

    try {
      process.env.CSS_BASE_URL = 'https://pod.example/';
      process.env.CSS_ROOT_FILE_PATH = podRoot;
      process.env.DEFAULT_API_KEY = 'sk-test';
      process.env.DEFAULT_PROVIDER = 'openai';
      process.env.DEFAULT_API_BASE = 'https://api.openai.com/v1';
      process.env.DEFAULT_MODEL = 'gpt-test';
      globalThis.fetch = fetchMock as any;

      fs.mkdirSync(mappedWorkspacePath, { recursive: true });
      fs.writeFileSync(path.join(mappedWorkspacePath, 'data.ttl'), '<#me> <https://schema.org/name> "Alice" .\n', 'utf8');

      const driver = new PiAgentRuntimeDriver({
        piSdk: piSdkMock as any,
        solidfsJournalRootDir: journalRoot,
      });
      const input: RunExecutionInput = {
        runId: 'run_journal_1',
        threadId: 'thread_journal',
        prompt: 'sync workspace',
        conversation: [],
        context: {
          auth: {
            type: 'solid',
            webId: 'https://pod.example/alice/profile/card#me',
            accessToken: 'token-1',
            tokenType: 'Bearer',
          },
        },
        config: {
          workspace: workspaceRef,
          runner: { type: 'pi', protocol: 'pi' },
          agentConfig: piAiConnectionsAgentConfig({
            model: 'gpt-test',
          }),
          aiConnection: piAiConnections({
            baseUrl: 'https://api.openai.com/v1',
            model: 'gpt-test',
          }),
        },
      };

      for await (const _event of driver.start(input)) {
        // drain
      }
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][0]).toBe('https://pod.example/alice/projects/demo/data.ttl');

      for await (const _event of driver.start({ ...input, runId: 'run_journal_2' })) {
        // drain
      }
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[1][0]).toBe('https://pod.example/alice/projects/demo/data.ttl');
      expect(fetchMock.mock.calls[1][1]?.method).toBe('PUT');

      for await (const _event of driver.start({ ...input, runId: 'run_journal_3' })) {
        // drain
      }
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      globalThis.fetch = originalFetch;
      if (originalCssBaseUrl === undefined) delete process.env.CSS_BASE_URL;
      else process.env.CSS_BASE_URL = originalCssBaseUrl;
      if (originalCssRootFilePath === undefined) delete process.env.CSS_ROOT_FILE_PATH;
      else process.env.CSS_ROOT_FILE_PATH = originalCssRootFilePath;
      if (originalKey === undefined) delete process.env.DEFAULT_API_KEY;
      else process.env.DEFAULT_API_KEY = originalKey;
      if (originalProvider === undefined) delete process.env.DEFAULT_PROVIDER;
      else process.env.DEFAULT_PROVIDER = originalProvider;
      if (originalBase === undefined) delete process.env.DEFAULT_API_BASE;
      else process.env.DEFAULT_API_BASE = originalBase;
      if (originalModel === undefined) delete process.env.DEFAULT_MODEL;
      else process.env.DEFAULT_MODEL = originalModel;
      fs.rmSync(podRoot, { recursive: true, force: true });
    }
  });

  it('replays default journaled Pod sync work on the next managed runtime start', async () => {
    const originalCssBaseUrl = process.env.CSS_BASE_URL;
    const originalCssRootFilePath = process.env.CSS_ROOT_FILE_PATH;
    const originalKey = process.env.DEFAULT_API_KEY;
    const originalProvider = process.env.DEFAULT_PROVIDER;
    const originalBase = process.env.DEFAULT_API_BASE;
    const originalModel = process.env.DEFAULT_MODEL;
    const originalFetch = globalThis.fetch;

    const podRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xpod-managed-agent-journal-'));
    const workspaceRef = 'https://pod.example/alice/projects/demo/';
    const mappedWorkspacePath = path.join(podRoot, 'alice/projects/demo');
    const journalRoot = path.join(podRoot, 'control');

    try {
      process.env.CSS_BASE_URL = 'https://pod.example/';
      process.env.CSS_ROOT_FILE_PATH = podRoot;
      process.env.DEFAULT_API_KEY = 'sk-test';
      process.env.DEFAULT_PROVIDER = 'openai';
      process.env.DEFAULT_API_BASE = 'https://api.openai.com/v1';
      process.env.DEFAULT_MODEL = 'gpt-test';

      fs.mkdirSync(mappedWorkspacePath, { recursive: true });
      fs.writeFileSync(path.join(mappedWorkspacePath, 'data.ttl'), '<#me> <https://schema.org/name> "Alice" .\n', 'utf8');

      const fetchMock = vi.fn()
        .mockResolvedValueOnce(new Response('unavailable', { status: 503 }))
        .mockResolvedValue(new Response('', { status: 200 }));
      globalThis.fetch = fetchMock as any;

      const driver = new PiAgentRuntimeDriver({
        piSdk: piSdkMock as any,
        solidfsJournalRootDir: journalRoot,
      });
      const input: RunExecutionInput = {
        runId: 'run_journal_1',
        threadId: 'thread_journal',
        prompt: 'sync workspace',
        conversation: [],
        context: {
          auth: {
            type: 'solid',
            webId: 'https://pod.example/alice/profile/card#me',
            accessToken: 'test-token',
            tokenType: 'Bearer',
          },
        },
        config: {
          workspace: workspaceRef,
          runner: { type: 'pi', protocol: 'pi' },
          agentConfig: piAiConnectionsAgentConfig({
            model: 'gpt-test',
          }),
          aiConnection: piAiConnections({
            baseUrl: 'https://api.openai.com/v1',
            model: 'gpt-test',
          }),
        },
      };

      for await (const _event of driver.start(input)) {
        // First run records a retryable journal entry because the Pod sync fails.
      }
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][0]).toBe('https://pod.example/alice/projects/demo/data.ttl');

      for await (const _event of driver.start({ ...input, runId: 'run_journal_2' })) {
        // Second run replays the persisted journal entry before the agent loop.
      }
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[1][0]).toBe('https://pod.example/alice/projects/demo/data.ttl');
      expect((fetchMock.mock.calls[1][1] as RequestInit).method).toBe('PUT');

      for await (const _event of driver.start({ ...input, runId: 'run_journal_3' })) {
        // The checkpoint now covers the file, so prepare should not sync again.
      }
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      globalThis.fetch = originalFetch;
      if (originalCssBaseUrl === undefined) delete process.env.CSS_BASE_URL;
      else process.env.CSS_BASE_URL = originalCssBaseUrl;
      if (originalCssRootFilePath === undefined) delete process.env.CSS_ROOT_FILE_PATH;
      else process.env.CSS_ROOT_FILE_PATH = originalCssRootFilePath;
      if (originalKey === undefined) delete process.env.DEFAULT_API_KEY;
      else process.env.DEFAULT_API_KEY = originalKey;
      if (originalProvider === undefined) delete process.env.DEFAULT_PROVIDER;
      else process.env.DEFAULT_PROVIDER = originalProvider;
      if (originalBase === undefined) delete process.env.DEFAULT_API_BASE;
      else process.env.DEFAULT_API_BASE = originalBase;
      if (originalModel === undefined) delete process.env.DEFAULT_MODEL;
      else process.env.DEFAULT_MODEL = originalModel;
      fs.rmSync(podRoot, { recursive: true, force: true });
    }
  });

  it('runs the whole pi agent loop through a sandboxed worker in cloud isolation mode', async () => {
    const driver = new PiAgentRuntimeDriver({
      agentLoopIsolation: 'sandboxed-process',
      sandboxedLoopRunner: async function *sandboxedLoop(input) {
        yield { type: 'text', text: `sandboxed:${input.prompt}` };
      },
    });

    const events: AgentRuntimeEvent[] = [];
    for await (
      const event of driver.start({
        runId: 'run_sandboxed',
        threadId: 'thread_sandboxed',
        prompt: 'loop',
        conversation: [],
        config: {
          workspace: workspaceRef,
          runner: { type: 'pi', protocol: 'pi' },
        },
      })
    ) {
      events.push(event);
    }

    expect(events).toEqual([{ type: 'text', text: 'sandboxed:loop' }]);
    expect(createAgentSessionMock).not.toHaveBeenCalled();
    expect(createCodingToolsMock).not.toHaveBeenCalled();
  });

  it('passes only the prepared file workspace to the child runtime without Pod credentials', async () => {
    fs.mkdirSync('.test-data', { recursive: true });
    const root = fs.mkdtempSync(path.resolve('.test-data/pi-worker-mapping-'));
    const stdinEnd = vi.fn((_payload: string) => { queueMicrotask(() => child.emit('close', 0)); });
    const child = Object.assign(new EventEmitter(), {
      stdin: { end: stdinEnd }, stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
    });
    const launch = vi.spyOn(SandboxFactory, 'launch').mockReturnValue({ sandboxed: true, process: child } as any);
    try {
      const driver = new PiAgentRuntimeDriver({
        agentLoopIsolation: 'sandboxed-process', requireSandbox: false,
        podWorkspaceMapping: { baseUrl: 'https://node.example/', rootFilePath: root },
      });
      for await (const _event of driver.start({
        runId: 'worker-mapping', threadId: 'thread-worker', prompt: 'hello', conversation: [],
        config: { workspace: pathToFileURL(root).href, runner: { type: 'pi', protocol: 'pi' } },
        context: { auth: { webId: 'https://identity.example/alice/card#me', clientSecret: 'worker-must-not-receive' } },
      })) { /* drain */ }
      const payload = JSON.parse(stdinEnd.mock.calls[0][0] as string);
      expect(payload.input.config.workspace).toBe(pathToFileURL(root).href);
      expect(payload.input.context).toEqual({});
      expect(payload.options).not.toHaveProperty('podWorkspaceMapping');
      expect(payload.options).not.toHaveProperty('podTokenEndpoint');
      expect(JSON.stringify(payload)).not.toContain('worker-must-not-receive');
    } finally {
      launch.mockRestore(); child.stdout.destroy(); child.stderr.destroy();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
