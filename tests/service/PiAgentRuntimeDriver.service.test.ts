import * as fs from 'node:fs';
import { createServer } from 'node:http';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import { createAssistantMessageEventStream, streamSimple, type AssistantMessage } from '@earendil-works/pi-ai/compat';
import * as pi from '@earendil-works/pi-coding-agent';
import { approvalResource, sessionResource, type ApprovalInsert, type SessionInsert } from '@undefineds.co/models';
import { PiAgentRuntimeDriver, classifyAssistantFailure, GATEWAY_ONLY_SANDBOX_LIMITS, type PiAgentRuntimeDriverOptions } from '../../src/api/runs/PiAgentRuntimeDriver';
import type { AgentRuntimeEvent } from '../../src/api/runs/AgentRuntimeTypes';
import type { RunExecutionInput } from '../../src/api/runs/RunExecutionBackend';
import { InMemoryStore, type StoreContext } from '../../src/api/chatkit/store';
import { TaskService } from '../../src/api/tasks/TaskService';
import { cancelRun } from '../../src/api/runs/RunCancellation';
import { LocalSolidFS, PodSolidFsHydrator, PodSolidFsSyncer, type SolidFS } from '../../src/solidfs';
import { registerSocketOriginShims } from '../../src/runtime/socket-shim';
import { SandboxFactory } from '../../src/terminal/sandbox';
import { PACKAGE_ROOT } from '../../src/runtime/package-root';

const diagnosticLogger = vi.hoisted(() => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }));
vi.mock('global-logger-factory', async importOriginal => ({
  ...await importOriginal<typeof import('global-logger-factory')>(),
  getLoggerFor: () => diagnosticLogger,
}));
beforeEach(() => { vi.clearAllMocks(); });
function receipts() {
  return diagnosticLogger.error.mock.calls
    .filter(([line]) => typeof line === 'string' && line.startsWith('{"event":"xpod.task-model-diagnostic"'))
    .map(([line]) => JSON.parse(line));
}

const privateProviderError = 'Synthetic upstream refusal; credential=fixture-only';
const owner = 'https://pod.test/alice/profile/card#me';

class ApprovalStore extends InMemoryStore<StoreContext> {
  approvals: ApprovalInsert[] = [];
  approvalSessions: SessionInsert[] = [];
  async writeTaskApproval(approval: ApprovalInsert) {
    this.approvals.push(approval);
    return approvalResource.buildIri(owner, { id: approval.id! });
  }
  async saveRunApprovalSession(session: SessionInsert) {
    this.approvalSessions.push(session);
    return sessionResource.buildIri(owner, { id: session.id! });
  }
}

function response(stopReason: Extract<AssistantMessage['stopReason'], 'stop' | 'toolUse' | 'error' | 'aborted'>,
  text = '', errorMessage?: string,
  content: AssistantMessage['content'] = [{ type: 'text', text }]): StreamFn {
  return (model, _context, options) => {
    const reason = options?.signal?.aborted ? 'aborted' : stopReason;
    const message: AssistantMessage = {
      role: 'assistant', content: options?.signal?.aborted ? [] : content,
      api: model.api, provider: model.provider, model: model.id,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: reason, errorMessage, timestamp: Date.now(),
    };
    const stream = createAssistantMessageEventStream();
    stream.push({ type: 'start', partial: message });
    if (reason === 'error' || reason === 'aborted') {
      stream.push({ type: 'error', reason, error: message });
    } else {
      stream.push({ type: 'done', reason, message });
    }
    return stream;
  };
}

async function fixture(streamFn: StreamFn, configureSession?: (session: pi.AgentSession) => void,
  driverOptions: PiAgentRuntimeDriverOptions = {}) {
  const root = path.join(process.cwd(), '.test-data', 'pi-terminal-error');
  fs.mkdirSync(root, { recursive: true });
  const workdir = fs.mkdtempSync(path.join(root, 'session-'));
  const workspace = pathToFileURL(workdir).href;
  const manifest = { workspace, cwd: workdir, projection: 'copy' as const, entries: [] };
  const commit = vi.fn(async () => manifest);
  const rollback = vi.fn(async () => undefined);
  const solidfs: SolidFS = { prepare: async () => ({ cwd: workdir, manifest, commit, rollback }) };
  const lifecycle: string[] = [];
  const sessions: pi.AgentSession[] = [];
  let resolvedPrompts = 0;
  let resolvePrompt!: () => void;
  const promptResolved = new Promise<void>(resolve => { resolvePrompt = resolve; });
  let streamCalls = 0;
  // Use the installed SDK lifecycle without reading developer Pi configuration or making HTTP calls.
  class IsolatedResourceLoader extends pi.DefaultResourceLoader {
    constructor(options: NonNullable<ConstructorParameters<typeof pi.DefaultResourceLoader>[0]>) {
      super({ ...options, agentDir: workdir, agentsFilesOverride: () => ({ agentsFiles: [] }) });
    }
  }
  const sdk: typeof pi = { ...pi,
    DefaultResourceLoader: IsolatedResourceLoader,
    createAgentSession: async options => {
      const result = await pi.createAgentSession({ ...options, settingsManager: pi.SettingsManager.inMemory({
        retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 }, compaction: { enabled: false },
      }) });
      sessions.push(result.session);
      // 1.6 resolves auth inside ModelRuntime; a replaced low-level stream function still needs
      // the request-scoped Gateway key, which the runtime would otherwise inject.
      result.session.agent.streamFunction = (model, context, options) => (++streamCalls > 4
        ? response('aborted') : streamFn)(model, context, { ...options, apiKey: options?.apiKey ?? 'fixture-only' });
      configureSession?.(result.session);
      result.session.subscribe(event => lifecycle.push(event.type));
      const prompt = result.session.prompt.bind(result.session);
      result.session.prompt = async (...args) => { await prompt(...args); resolvedPrompts += 1; resolvePrompt(); };
      return result;
    },
  };
  const driver = new PiAgentRuntimeDriver({ ...driverOptions, piSdk: sdk, solidfs: driverOptions.solidfs ?? solidfs, solidfsProjection: 'copy' });
  const input: RunExecutionInput = { runId: 'run_pi_terminal', threadId: 'thread_pi_terminal',
    prompt: 'Complete the task', conversation: [], config: { workspace,
      runner: { type: 'pi', protocol: 'pi' },
      aiConnection: { baseUrl: 'https://gateway.invalid/v1', apiKey: 'fixture-only', model: 'fixture-model' },
    } };
  return { driver, input, commit, rollback, lifecycle, sessions,
    resolvedPrompts: () => resolvedPrompts, promptResolved,
    cleanup: async () => {
      for (const session of sessions) { await session.abort(); session.dispose(); }
      fs.rmSync(workdir, { recursive: true, force: true });
      expect(streamCalls).toBeLessThanOrEqual(4);
    },
  };
}

async function drain(app: Awaited<ReturnType<typeof fixture>>) {
  const events: AgentRuntimeEvent[] = [];
  for await (const event of app.driver.start(app.input)) events.push(event);
  return events;
}

async function runTask(app: Awaited<ReturnType<typeof fixture>>) {
  const store = new ApprovalStore();
  const context: StoreContext = { userId: owner,
    auth: { type: 'solid', webId: owner }, aiConnection: app.input.config.aiConnection };
  const service = new TaskService({ store, executionBackend: app.driver });
  const { task } = await service.createTask({ prompt: 'Ask approval before writing', workspace: app.input.config.workspace,
    runner: 'pi:pi', triggerKind: 'interval', intervalSeconds: 3600,
    authBinding: { id: 'fixture-credential', kind: 'solid-client-credentials', webId: owner,
      clientId: 'fixture-client', status: 'active', createdAt: 1 },
  }, context);
  const { run } = await service.runNow(task.id, context);
  return { store, context, run };
}

describe('Pi assistant terminal status', () => {
  describe('provider failure classification', () => {
    it.each([
      ['{"error":{"message":"Unauthorized","status":401}}', 'auth'],
      ['openai-completions 403 Forbidden: invalid api key', 'auth'],
      ['429 Too Many Requests: rate limit exceeded', 'rate_limited'],
      ['model_not_found: unknown model xpod-gateway/model', 'model_unavailable'],
      ['400 Bad Request: malformed tool schema', 'client_400'],
      ['502 Bad Gateway from upstream', 'server_502'],
      ['request timed out after 30000ms', 'timeout'],
      ['fetch failed', 'transport'],
      ['upstream produced an unexpected stop', 'provider_error'],
      ['', 'unclassified'],
      [undefined, 'unclassified'],
    ])('classifies %j as %s without returning message text', (message, expected) => {
      expect(classifyAssistantFailure(message)).toBe(expected);
    });
  });

  it.each(['error', 'aborted'] as const)('fails a resolved SDK prompt with final stopReason %s without exposing upstream prose', async stopReason => {
    const app = await fixture(response(stopReason, '', privateProviderError));
    try {
      const events = await drain(app);
      expect(app.resolvedPrompts()).toBe(1);
      expect(app.lifecycle).toEqual(expect.arrayContaining(['message_end', 'turn_end', 'agent_end']));
      expect(events).toEqual([{ type: 'error', message: expect.stringContaining(`Pi assistant ended with ${stopReason}`) }]);
      expect(JSON.stringify(events)).not.toContain(privateProviderError);
      const header = `xpod-${createHash('sha256').update(app.input.threadId).digest('hex')}`;
      expect(receipts()).toEqual([{ event: 'xpod.task-model-diagnostic', schemaVersion: 1,
        scope: 'session', stage: 'stream_open', api: 'openai-completions', stopReason, retryCount: 0,
        correlationHash: createHash('sha256').update(header).digest('hex'), httpStatus: null, credentialPresent: true,
        sdkErrorHint: { kind: 'unknown' } }]);
      expect(JSON.stringify(diagnosticLogger.error.mock.calls)).not.toContain(privateProviderError);
      expect(JSON.stringify(receipts())).not.toContain(app.input.config.aiConnection!.apiKey);
      expect(JSON.stringify(receipts())).not.toContain(app.input.prompt);
      expect(app.commit).not.toHaveBeenCalled();
      expect(app.rollback).toHaveBeenCalledOnce();
    } finally { await app.cleanup(); }
  });

  it('fails the SDK catch path that resolves with only agent_end for its error assistant', async () => {
    const app = await fixture(response('stop'), session => {
      session.agent.subscribe(event => {
        if (event.type === 'message_end' && event.message.role === 'user') throw new Error(privateProviderError);
      });
    });
    try {
      expect(await drain(app)).toEqual([{ type: 'error', message: expect.stringContaining('Pi assistant ended with error') }]);
      expect(app.resolvedPrompts()).toBe(1);
      expect(app.lifecycle).toContain('agent_end');
      // The user message ends normally; the SDK catch path never emits an assistant message_end.
      expect(app.sessions[0].messages.slice(-1)[0]).toMatchObject({ role: 'assistant', stopReason: 'error' });
      // 1.6 emits message_end for the user message, the throwing listener still lets the
      // assistant error message end, and turn_end follows.
      expect(app.lifecycle.filter(type => type === 'message_end').length).toBeGreaterThanOrEqual(1);
      expect(receipts()).toEqual([expect.objectContaining({ stopReason: 'error', httpStatus: null })]);
      expect(app.commit).not.toHaveBeenCalled();
      expect(app.rollback).toHaveBeenCalledOnce();
    } finally { await app.cleanup(); }
  });

  it('keeps terminal failure and cleanup intact when the diagnostic sink throws', async () => {
    const app = await fixture(response('error', '', privateProviderError));
    diagnosticLogger.error.mockImplementationOnce(() => { throw new Error(privateProviderError); });
    try {
      const events = await drain(app);
      expect(events).toEqual([{ type: 'error',
        message: 'Pi assistant ended with error (class=provider_error, api=openai-completions, provider=xpod, model=fixture-model)' }]);
      expect(JSON.stringify(events)).not.toContain(privateProviderError);
      expect(app.commit).not.toHaveBeenCalled();
      expect(app.rollback).toHaveBeenCalledOnce();
    } finally { await app.cleanup(); }
  });

  it('records existing runtime key validation failure before creating or invoking the SDK', async () => {
    const streamFn = vi.fn(response('stop'));
    const app = await fixture(streamFn);
    app.input.config.aiConnection!.apiKey = '';
    try {
      expect(await drain(app)).toEqual([expect.objectContaining({ type: 'error' })]);
      expect(app.sessions).toHaveLength(0);
      expect(streamFn).not.toHaveBeenCalled();
      expect(receipts()).toEqual([expect.objectContaining({ stage: 'not_invoked', api: 'other',
        stopReason: 'unknown', httpStatus: null, credentialPresent: false })]);
      expect(JSON.stringify(diagnosticLogger.error.mock.calls)).not.toContain(privateProviderError);
    } finally { await app.cleanup(); }
  });

  it('records payload preparation without claiming a request or exposing a synthetic 503 error body', async () => {
    const app = await fixture((model, _context, options) => {
      options?.onPayload?.({ model: model.id, secret: privateProviderError }, model);
      const message: AssistantMessage = { role: 'assistant', content: [], api: model.api,
        provider: model.provider, model: model.id, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
          totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: 'error', errorMessage: `503 ${privateProviderError}`, timestamp: Date.now() };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: 'error', reason: 'error', error: message });
      return stream;
    }, session => session.setAutoRetryEnabled(false));
    try {
      const events = await drain(app);
      expect(events).toEqual([{ type: 'error',
        message: 'Pi assistant ended with error (class=server_503, api=openai-completions, provider=xpod, model=fixture-model)' }]);
      expect(JSON.stringify(events)).not.toContain(privateProviderError);
      expect(receipts()).toEqual([expect.objectContaining({ stage: 'payload_prepared', stopReason: 'error', retryCount: 0,
        httpStatus: null, sdkErrorHint: { kind: 'http_status', status: 503 } })]);
      expect(JSON.stringify(diagnosticLogger.error.mock.calls)).not.toContain(privateProviderError);
    } finally { await app.cleanup(); }
  });

  it.each([false, true])('preserves the public SDK stream object, result, payload callback and cancellation signal (async=%s)', async asyncStream => {
    const streams: ReturnType<typeof createAssistantMessageEventStream>[] = [];
    const calls: Parameters<StreamFn>[] = [];
    const payload = Object.freeze({ private: privateProviderError });
    const app = await fixture((...args) => {
      calls.push(args);
      args[2]?.onPayload?.(payload, args[0]);
      const stream = response('stop', 'Safe result')(...args) as ReturnType<typeof createAssistantMessageEventStream>;
      streams.push(stream);
      return asyncStream ? Promise.resolve(stream) : stream;
    });
    try {
      expect(await drain(app)).toEqual([{ type: 'text', text: 'Safe result' }]);
      const onPayload = vi.fn();
      const controller = new AbortController();
      const [model, context] = calls[0];
      const options = { apiKey: privateProviderError, onPayload, signal: controller.signal };
      const responseStream = app.sessions[0].agent.streamFunction(model, context, options);
      expect(responseStream instanceof Promise).toBe(asyncStream);
      const stream = await responseStream;
      expect(stream).toBe(streams[1]);
      expect(calls[1][2]?.signal).toBe(controller.signal);
      expect(calls[1][2]?.apiKey).toBe(privateProviderError);
      expect(onPayload).toHaveBeenCalledOnce();
      expect(onPayload).toHaveBeenCalledWith(payload, expect.objectContaining({ id: 'fixture-model' }));
      const events = [];
      for await (const event of stream) events.push(event.type);
      expect(events).toEqual(['start', 'done']);
      expect(await stream.result()).toBe(await streams[1].result());
      const callbackError = new Error(privateProviderError);
      expect(() => app.sessions[0].agent.streamFunction(model, context, {
        ...options, onPayload: () => { throw callbackError; },
      })).toThrow(callbackError);
      expect(receipts()).toEqual([]);
    } finally { await app.cleanup(); }
  });

  it('keeps a real SDK automatic retry that recovers to normal assistant text successful', async () => {
    let calls = 0;
    const app = await fixture((...args) => ++calls === 1
      ? response('error', '', '429 synthetic refusal')(...args)
      : response('stop', 'Recovered successfully')(...args));
    try {
      expect(await drain(app)).toEqual([{ type: 'text', text: 'Recovered successfully' }]);
      expect(calls).toBe(2);
      expect(receipts()).toEqual([]);
      expect(app.lifecycle).toEqual(expect.arrayContaining(['auto_retry_start', 'auto_retry_end']));
      expect(app.resolvedPrompts()).toBe(1);
      expect(app.commit).toHaveBeenCalledOnce();
      expect(app.rollback).not.toHaveBeenCalled();
    } finally { await app.cleanup(); }
  });

  it('reports one safe failure after the real SDK exhausts its internal retry', async () => {
    const app = await fixture(response('error', '', '429 synthetic refusal; credential=fixture-only'));
    try {
      expect(await drain(app)).toEqual([{ type: 'error', message: expect.stringContaining('Pi assistant ended with error') }]);
      expect(app.lifecycle.filter(type => type === 'agent_end')).toHaveLength(2);
      expect(app.lifecycle).toContain('auto_retry_end');
      expect(receipts()).toEqual([expect.objectContaining({ stage: 'stream_open', stopReason: 'error', retryCount: 1,
        httpStatus: null, sdkErrorHint: { kind: 'http_status', status: 429 } })]);
      expect(app.commit).not.toHaveBeenCalled();
      expect(app.rollback).toHaveBeenCalledOnce();
    } finally { await app.cleanup(); }
  });

  it('keeps the real SDK approval tool paused without executing its requested action', async () => {
    const approval = { target: 'https://pod.test/work/output.txt', action: 'http://www.w3.org/ns/odrl/2/write',
      risk: 'low' as const, description: 'Write the approved confirmation file' };
    const app = await fixture(response('toolUse', '', undefined,
      [{ type: 'toolCall', id: 'approval-fixture', name: 'request_approval', arguments: approval }]));
    try {
      const { store, context, run } = await runTask(app);
      await vi.waitFor(async () => expect((await store.loadRun(run.id, context)).status).toBe('waiting_input'));
      expect(await store.loadRun(run.id, context)).toMatchObject({ status: 'waiting_input', metadata: { waitingTool: { requestId: 'approval-fixture' } } });
      expect(store.approvals).toEqual([expect.objectContaining({ status: 'pending', target: approval.target,
        action: approval.action, toolName: 'request_approval', toolCallId: 'approval-fixture' })]);
      expect(store.approvalSessions).toEqual(expect.arrayContaining([expect.objectContaining({ status: 'paused' })]));
      await vi.waitFor(() => expect(app.sessions[0].isStreaming).toBe(false));
      expect(app.commit).not.toHaveBeenCalled();
      expect(app.rollback).toHaveBeenCalledOnce();
      expect(fs.existsSync(path.join(new URL(app.input.config.workspace).pathname, 'output.txt'))).toBe(false);
      expect(receipts()).toEqual([]);
    } finally { await app.cleanup(); }
  });

  it('preserves caller cancellation while the real SDK produces an aborted assistant', async () => {
    let calls = 0;
    let started!: () => void;
    const streaming = new Promise<void>(resolve => { started = resolve; });
    const app = await fixture((model, context, options) => {
      if (++calls === 1) return response('error', '', '429 synthetic refusal')(model, context, options);
      if (calls === 2) return response('toolUse', '', undefined,
        [{ type: 'toolCall', id: 'read-before-cancel', name: 'read', arguments: { path: 'README.md' } }])(model, context, options);
      const stream = createAssistantMessageEventStream();
      options?.signal?.addEventListener('abort', async () => {
        for await (const event of await response('aborted', '', privateProviderError)(model, context, options)) stream.push(event);
      }, { once: true });
      started();
      return stream;
    });
    fs.writeFileSync(path.join(new URL(app.input.config.workspace).pathname, 'README.md'), 'Read fixture only');
    try {
      const { store, context, run } = await runTask(app);
      await streaming;
      await cancelRun({ store, context, runId: run.id, resourceIri: () => 'https://pod.test/run' });
      await vi.waitFor(async () => expect((await store.loadRun(run.id, context)).status).toBe('cancelled'));
      await vi.waitFor(() => expect(app.rollback).toHaveBeenCalledOnce());
      expect((await store.loadRun(run.id, context)).error).not.toBe('Pi assistant ended with aborted');
      expect(app.commit).not.toHaveBeenCalled();
      expect(app.rollback).toHaveBeenCalledOnce();
      expect(calls).toBe(3);
      expect(receipts()).toEqual([]);
    } finally { await app.cleanup(); }
  });

  it('persists an actual Task producer failure instead of completed when the SDK resolves an assistant error', async () => {
    const app = await fixture(response('error', '', privateProviderError));
    try {
      const { store, context, run } = await runTask(app);
      await vi.waitFor(async () => expect((await store.loadRun(run.id, context)).status).toBe('failed'));
      expect(await store.loadRun(run.id, context)).toMatchObject({ status: 'failed', error: expect.stringContaining('Pi assistant ended with error') });
      expect(app.commit).not.toHaveBeenCalled();
      expect(app.rollback).toHaveBeenCalledOnce();
    } finally { await app.cleanup(); }
  });

  it('persists completed for a Task after the SDK recovers from its first assistant error', async () => {
    let calls = 0;
    const app = await fixture((...args) => ++calls === 1
      ? response('error', '', '429 synthetic refusal')(...args)
      : response('stop', 'Recovered successfully')(...args));
    try {
      const { store, context, run } = await runTask(app);
      await vi.waitFor(async () => expect((await store.loadRun(run.id, context)).status).toBe('completed'));
      expect(calls).toBe(2);
      expect((await store.loadRun(run.id, context)).error).toBeUndefined();
      expect(app.commit).toHaveBeenCalledOnce();
      expect(app.rollback).not.toHaveBeenCalled();
    } finally { await app.cleanup(); }
  });

  it('waits for a retry tool and subsequent assistant error before finalizing the actual Task', async () => {
    let calls = 0;
    let enteredFinalStream!: () => void;
    const finalStreamStarted = new Promise<void>(resolve => { enteredFinalStream = resolve; });
    let finishFinalStream!: () => Promise<void>;
    const app = await fixture((model, context, options) => {
      if (++calls === 1) return response('error', '', '429 synthetic refusal')(model, context, options);
      if (calls === 2) return response('toolUse', '', undefined,
        [{ type: 'toolCall', id: 'read-after-retry', name: 'read', arguments: { path: 'README.md' } }])(model, context, options);
      const stream = createAssistantMessageEventStream();
      const finish = async (reason: 'error' | 'aborted') => {
        for await (const event of await response(reason, '', privateProviderError)(model, context, options)) stream.push(event);
      };
      finishFinalStream = () => finish('error');
      options?.signal?.addEventListener('abort', () => { void finish('aborted'); }, { once: true });
      enteredFinalStream();
      return stream;
    });
    fs.writeFileSync(path.join(new URL(app.input.config.workspace).pathname, 'README.md'), 'Read fixture only');
    try {
      const { store, context, run } = await runTask(app);
      await finalStreamStarted;
      expect(app.sessions[0].isStreaming).toBe(true);
      await finishFinalStream();
      await vi.waitFor(async () => expect((await store.loadRun(run.id, context)).status).toBe('failed'));
      expect(await store.loadRun(run.id, context)).toMatchObject({ status: 'failed', error: expect.stringContaining('Pi assistant ended with error') });
      expect(calls).toBe(3);
      expect(app.commit).not.toHaveBeenCalled();
      expect(app.rollback).toHaveBeenCalledOnce();
    } finally { await app.cleanup(); }
  });

  it('keeps the approval requested after an SDK retry instead of closing the Task as completed', async () => {
    let calls = 0;
    const approval = { target: 'https://pod.test/work/output.txt', action: 'http://www.w3.org/ns/odrl/2/write',
      risk: 'low' as const, description: 'Write the approved confirmation file' };
    const app = await fixture((...args) => ++calls === 1
      ? response('error', '', '429 synthetic refusal')(...args)
      : response('toolUse', '', undefined,
        [{ type: 'toolCall', id: 'approval-after-retry', name: 'request_approval', arguments: approval }])(...args));
    try {
      const { store, context, run } = await runTask(app);
      await vi.waitFor(async () => expect((await store.loadRun(run.id, context)).status).toBe('waiting_input'));
      expect(store.approvals).toEqual([expect.objectContaining({ toolCallId: 'approval-after-retry', status: 'pending' })]);
      expect(app.commit).not.toHaveBeenCalled();
      expect(app.rollback).toHaveBeenCalledOnce();
    } finally { await app.cleanup(); }
  });

  it('waits through another retry after a real tool until the SDK exhausts that retry', async () => {
    let calls = 0;
    const app = await fixture((...args) => ++calls === 2
      ? response('toolUse', '', undefined,
        [{ type: 'toolCall', id: 'read-before-exhaustion', name: 'read', arguments: { path: 'README.md' } }])(...args)
      : response('error', '', '429 synthetic refusal')(...args));
    fs.writeFileSync(path.join(new URL(app.input.config.workspace).pathname, 'README.md'), 'Read fixture only');
    try {
      const { store, context, run } = await runTask(app);
      await vi.waitFor(async () => expect((await store.loadRun(run.id, context)).status).toBe('failed'));
      expect((await store.loadRun(run.id, context)).error).toContain('Pi assistant ended with error');
      expect(calls).toBe(4);
      expect(app.lifecycle.filter(type => type === 'auto_retry_start')).toHaveLength(2);
      expect(receipts()).toEqual([expect.objectContaining({ retryCount: 2, stopReason: 'error', httpStatus: null,
        sdkErrorHint: { kind: 'http_status', status: 429 } })]);
      expect(app.commit).not.toHaveBeenCalled();
      expect(app.rollback).toHaveBeenCalledOnce();
    } finally { await app.cleanup(); }
  });

  it('releases the SDK lifecycle wait when its owner cancels during the retry gap after a tool', async () => {
    let calls = 0;
    let retries = 0;
    const controller = new AbortController();
    const gaps: Array<{ streaming: boolean; retrying: boolean }> = [];
    const app = await fixture((...args) => ++calls === 2
      ? response('toolUse', '', undefined,
        [{ type: 'toolCall', id: 'read-before-gap-cancel', name: 'read', arguments: { path: 'README.md' } }])(...args)
      : response('error', '', '429 synthetic refusal')(...args), session => {
      session.subscribe(event => {
        if (event.type === 'auto_retry_start' && ++retries === 2) {
          // Cancel after the SDK installs its retry abort controller, before its delay completes.
          queueMicrotask(() => {
            gaps.push({ streaming: session.isStreaming, retrying: session.isRetrying });
            controller.abort();
          });
        }
      });
    });
    fs.writeFileSync(path.join(new URL(app.input.config.workspace).pathname, 'README.md'), 'Read fixture only');
    app.input.signal = controller.signal;
    try {
      expect(await drain(app)).toEqual([]);
      expect(gaps).toEqual([{ streaming: true, retrying: true }]);
      expect(calls).toBe(3);
      expect(app.commit).not.toHaveBeenCalled();
      expect(app.rollback).toHaveBeenCalledOnce();
    } finally { await app.cleanup(); }
  });
});


async function transportFixture(mode: 'tcp' | 'socket' | 'external', sandbox = false,
  scenario?: { kind: 'approval' | 'stop'; controller: AbortController; solidfs: SolidFS },
  driverOptions: Partial<PiAgentRuntimeDriverOptions> = {}) {
  const requests: Array<{ url: string; authorization?: string; model: string }> = [];
  const gateway = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk.toString();
    requests.push({ url: request.url!, authorization: request.headers.authorization, model: JSON.parse(body).model });
    if (scenario?.kind === 'stop' && requests.length === 2) { scenario.controller.abort(); return; }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const chunk = (delta: object, finish_reason: string | null) => ({ id: 'fixture', object: 'chat.completion.chunk',
      created: 1, model: 'fixture-model', choices: [{ index: 0, delta, finish_reason }] });
    if (scenario) {
      const tool = requests.length === 1 ? { name: 'write', arguments: JSON.stringify({ path: 'seed.ttl', content: 'sandbox bytes' }) }
        : { name: 'request_approval', arguments: JSON.stringify({ target: 'https://pod.example/alice/guarded.ttl',
          action: 'http://www.w3.org/ns/odrl/2/write', risk: 'low', description: 'Ask before guarded write' }) };
      response.end(`data: ${JSON.stringify(chunk({ role: 'assistant', tool_calls: [{ index: 0, id: `call-${requests.length}`, type: 'function', function: tool }] }, null))}\n\n`
        + `data: ${JSON.stringify(chunk({}, 'tool_calls'))}\n\ndata: [DONE]\n\n`);
      return;
    }
    response.end(`data: ${JSON.stringify(chunk({ role: 'assistant', content: 'Bound transport succeeded' }, null))}\n\n`
      + `data: ${JSON.stringify(chunk({}, 'stop'))}\n\ndata: [DONE]\n\n`);
  });
  const socketDir = fs.mkdtempSync(path.join(process.cwd(), '.test-data', 'pi-sock-'));
  const socketPath = path.join(socketDir, 'g.sock');
  await new Promise<void>(resolve => mode === 'socket' ? gateway.listen(socketPath, resolve) : gateway.listen(0, '127.0.0.1', resolve));
  const canonicalBaseUrl = 'https://gateway.invalid/v1';
  const endpoint = mode === 'socket' ? canonicalBaseUrl : `http://127.0.0.1:${(gateway.address() as { port: number }).port}/v1`;
  const binding = { canonicalBaseUrl, baseUrl: mode === 'external' ? 'http://127.0.0.1:1/v1' : endpoint,
    ...(mode === 'socket' ? { socketPath } : {}) };
  const unregisterSocket = mode === 'socket' && !sandbox ? registerSocketOriginShims(canonicalBaseUrl, socketPath) : undefined;
  const app = await fixture(streamSimple, undefined, { gatewayTransport: binding,
    ...(scenario ? { solidfs: scenario.solidfs } : {}),
    ...(sandbox ? { agentLoopIsolation: 'sandboxed-process' as const, requireSandbox: true,
      workerPath: path.join(process.cwd(), 'dist', 'api', 'runs', 'PiAgentRuntimeWorker.js') } : {}),
    ...driverOptions,
  });
  if (mode === 'external') app.input.config.aiConnection!.baseUrl = endpoint;
  app.input.signal = scenario ? AbortSignal.any([scenario.controller.signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000);
  const originalConnection = app.input.config.aiConnection;
  return { app, requests, originalConnection, canonicalBaseUrl, endpoint, socketPath, cleanup: async () => {
    await app.cleanup();
    await unregisterSocket?.();
    await new Promise<void>((resolve, reject) => gateway.close(error => error ? reject(error) : resolve()));
    fs.rmSync(socketDir, { recursive: true, force: true });
  } };
}

describe('Pi Gateway transport binding', () => {
  it.each(['tcp', 'socket', 'external'] as const)('runs the installed SDK through %s without changing the client configuration', async mode => {
    const transport = await transportFixture(mode);
    const { app, requests, originalConnection, canonicalBaseUrl, endpoint } = transport;
    try {
      expect(await drain(app)).toEqual([{ type: 'text', text: 'Bound transport succeeded' }]);
      expect(requests).toEqual([{ url: '/v1/chat/completions', authorization: 'Bearer fixture-only', model: 'fixture-model' }]);
      expect(app.input.config.aiConnection).toBe(originalConnection);
      expect(originalConnection?.baseUrl).toBe(mode === 'external' ? endpoint : canonicalBaseUrl);
      expect(app.commit).toHaveBeenCalledOnce();
      expect(app.rollback).not.toHaveBeenCalled();
    } finally { await transport.cleanup(); }
  });

  it('passes the same bound transport to the sandboxed worker without modifying the durable input', async () => {
    const inputs: RunExecutionInput[] = [];
    const app = await fixture(response('stop'), undefined, { gatewayTransport: {
      canonicalBaseUrl: 'https://gateway.invalid/v1', baseUrl: 'http://127.0.0.1:3000/v1' },
      agentLoopIsolation: 'sandboxed-process', sandboxedLoopRunner: async function* (input) {
        inputs.push(input);
        yield { type: 'text', text: 'Sandbox transport received' };
      },
    });
    try {
      expect(await drain(app)).toEqual([{ type: 'text', text: 'Sandbox transport received' }]);
      expect(inputs[0].config.aiConnection).toEqual({ ...app.input.config.aiConnection, baseUrl: 'http://127.0.0.1:3000/v1' });
      expect(app.input.config.aiConnection?.baseUrl).toBe('https://gateway.invalid/v1');
      expect(app.commit).toHaveBeenCalledOnce();
    } finally { await app.cleanup(); }
  });

  it.runIf(process.platform === 'darwin').each(['tcp', 'socket'] as const)('executes the actual OS sandbox worker over %s with a valid SDK response', async mode => {
    const transport = await transportFixture(mode, true);
    const launch = vi.spyOn(SandboxFactory, 'launch');
    const agentDir = path.join(new URL(transport.app.input.config.workspace).pathname, 'isolated-pi');
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      expect(await drain(transport.app)).toEqual([{ type: 'text', text: 'Bound transport succeeded' }]);
      expect(transport.requests).toHaveLength(1);
      expect(launch).toHaveBeenCalledOnce();
      expect(launch.mock.results[0].value).toMatchObject({ sandboxed: true, technology: 'sandbox-exec' });
      const readable = launch.mock.calls[0][0].readonlyPaths!;
      expect(readable).toContain(path.join(PACKAGE_ROOT, 'dist'));
      expect(readable).toContain(path.join(PACKAGE_ROOT, 'node_modules'));
      expect(readable).toContain(path.join(PACKAGE_ROOT, 'package.json'));
      for (const excluded of [PACKAGE_ROOT, path.join(PACKAGE_ROOT, '.env'), path.join(PACKAGE_ROOT, '.git'),
        path.join(PACKAGE_ROOT, 'local'), path.join(PACKAGE_ROOT, 'data'), path.join(PACKAGE_ROOT, 'packages')]) {
        expect(readable.some(allowed => excluded === allowed || excluded.startsWith(`${allowed}${path.sep}`))).toBe(false);
      }
      expect(transport.app.input.config.aiConnection?.baseUrl).toBe(transport.canonicalBaseUrl);
      expect(transport.app.commit).toHaveBeenCalledOnce();
    } finally {
      launch.mockRestore();
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      await transport.cleanup();
    }
  });
  it.runIf(process.platform === 'darwin').each(['tcp', 'socket'] as const)(
    'reaches only the inference gateway from a network-isolated sandbox over %s', async mode => {
      const transport = await transportFixture(mode, true, undefined, { sandboxNetwork: 'gateway-only' });
      const launch = vi.spyOn(SandboxFactory, 'launch');
      const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
      process.env.PI_CODING_AGENT_DIR = path.join(new URL(transport.app.input.config.workspace).pathname, 'isolated-pi');
      try {
        expect(await drain(transport.app)).toEqual([{ type: 'text', text: 'Bound transport succeeded' }]);
        expect(transport.requests.map(request => request.url)).toEqual(['/v1/chat/completions']);
        const config = launch.mock.calls[0][0];
        expect(config.isolateNetwork).toBe(true);
        expect(config.limits).toEqual(GATEWAY_ONLY_SANDBOX_LIMITS);
        expect(config.allowUnixSockets).toHaveLength(1);
        // The gateway's own socket never enters the sandbox; only this Run's bridge does.
        expect(config.readonlyPaths).not.toContain(transport.socketPath);
        expect(config.allowUnixSockets).not.toContain(transport.socketPath);
        // The per-Run bridge directory is gone once the Run ends.
        expect(fs.existsSync(path.dirname(config.allowUnixSockets![0]!))).toBe(false);
      } finally {
        launch.mockRestore();
        if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
        await transport.cleanup();
      }
    });

  it('refuses a gateway-only Run when the host cannot prove network isolation', async () => {
    const probe = vi.spyOn(SandboxFactory, 'probeNetworkIsolation').mockResolvedValue(false);
    const available = vi.spyOn(SandboxFactory, 'isAvailable').mockReturnValue(true);
    const launch = vi.spyOn(SandboxFactory, 'launch');
    const transport = await transportFixture('tcp', true, undefined, { sandboxNetwork: 'gateway-only' });
    try {
      expect(await drain(transport.app)).toEqual([{ type: 'error', message: 'Cloud Agent Runtime refused to run without network isolation' }]);
      expect(launch).not.toHaveBeenCalled();
      expect(transport.requests).toEqual([]);
      expect(transport.app.commit).not.toHaveBeenCalled();
    } finally {
      probe.mockRestore();
      available.mockRestore();
      launch.mockRestore();
      await transport.cleanup();
    }
  });

  it.runIf(process.platform === 'darwin').each(['approval', 'stop'] as const)(
    'keeps Pod hydration/sync in the parent during actual sandbox tools (%s)', async kind => {
      const wire: Array<{ method: string; body?: string }> = [];
      const authenticated: typeof fetch = async (_input, init) => {
        const method = init?.method ?? 'GET';
        wire.push({ method, ...(init?.body ? { body: String(init.body) } : {}) });
        return new Response(method === 'GET' ? 'initial bytes' : null, { status: 200, headers: { etag: '"seed-version"' } });
      };
      const podAccess = { getPodFetch: vi.fn(async () => authenticated) };
      const parent = new LocalSolidFS({ syncer: new PodSolidFsSyncer({ podAccess }) });
      const hydrator = new PodSolidFsHydrator({ podAccess });
      const commits = vi.fn();
      const rollbacks = vi.fn();
      const prepare = vi.fn(async (input: Parameters<SolidFS['prepare']>[0]) => {
        const workspace = 'https://pod.example/alice/';
        const context = { auth: { type: 'solid', webId: owner, clientSecret: 'parent-only-secret' },
          taskCredential: { credentialRef: 'fixture-grant', version: 3 } };
        await hydrator.hydrate({ path: 'seed.ttl', targetPath: path.join(input.sourcePath!, 'seed.ttl'),
          workspace: { workspace, cwd: input.sourcePath!, projection: 'copy', entries: [] }, context });
        const prepared = await parent.prepare({ ...input, workspace, context });
        const commit = prepared.commit.bind(prepared);
        const rollback = prepared.rollback.bind(prepared);
        prepared.commit = async () => { commits(); return commit(); };
        prepared.rollback = async () => { rollbacks(); return rollback(); };
        return prepared;
      });
      const transport = await transportFixture('tcp', true, { kind, controller: new AbortController(), solidfs: { prepare } });
      const launch = vi.spyOn(SandboxFactory, 'launch');
      const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
      process.env.PI_CODING_AGENT_DIR = path.join(new URL(transport.app.input.config.workspace).pathname, 'isolated-pi');
      const originalWorkspace = transport.app.input.config.workspace;
      try {
        const events = await drain(transport.app);
        expect(prepare).toHaveBeenCalledOnce();
        expect(launch.mock.results[0].value).toMatchObject({ sandboxed: true, technology: 'sandbox-exec' });
        expect(transport.app.input.config.workspace).toBe(originalWorkspace);
        expect(transport.requests).toHaveLength(2);
        // Neither approval pause nor abort may commit unapproved workspace edits to the Pod.
        expect(wire).toEqual([{ method: 'GET' }]);
        expect(podAccess.getPodFetch).toHaveBeenCalledTimes(1);
        expect(commits).not.toHaveBeenCalled();
        expect(rollbacks).toHaveBeenCalledTimes(1);
        if (kind === 'approval') expect(events).toContainEqual(expect.objectContaining({ type: 'tool_call', name: 'request_approval' }));
      } finally {
        launch.mockRestore();
        if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
        await transport.cleanup();
      }
    });

});

describe('PiAgentRuntimeDriver security and tool-resolution hardening', () => {
  it('does not commit workspace changes before approval in sandboxed-process mode and rolls back instead', async () => {
    const app = await fixture(response('stop'), undefined, {
      agentLoopIsolation: 'sandboxed-process',
      sandboxedLoopRunner: async function* () {
        yield {
          type: 'tool_call',
          requestId: 'sandbox-approval-1',
          name: 'request_approval',
          arguments: '{}',
          approval: {
            target: 'https://pod.test/alice/doc.ttl',
            action: 'http://www.w3.org/ns/odrl/2/write',
            risk: 'high',
            description: 'Modify doc.ttl',
          },
        };
      },
    });
    try {
      const events = await drain(app);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ type: 'tool_call', name: 'request_approval' });
      expect(app.commit).not.toHaveBeenCalled();
      expect(app.rollback).toHaveBeenCalledOnce();
    } finally {
      await app.cleanup();
    }
  });

  it('uses an explicit allowlist for sandboxed worker environment and drops host secrets', async () => {
    const { buildSandboxedWorkerEnv } = await import('../../src/runtime/safe-env');
    const env = buildSandboxedWorkerEnv({
      PATH: '/usr/bin:/bin',
      HOME: '/Users/alice',
      TMPDIR: '/tmp',
      LC_ALL: 'en_US.UTF-8',
      PI_CODING_AGENT_DIR: '/tmp/pi-agent',
      XPOD_SECRET_CELL_KEY: 'super-secret-root-key',
      DATABASE_URL: 'postgres://user:pass@db.internal/xpod',
      XPOD_SERVICE_TOKEN: 'svc-secret-token',
      INNGEST_SIGNING_KEY: 'signkey-prod-secret',
      AWS_SECRET_ACCESS_KEY: 'aws-secret',
      OPENAI_API_KEY: 'sk-ambient-key',
    });

    expect(env).toEqual({
      PATH: '/usr/bin:/bin',
      HOME: '/Users/alice',
      TMPDIR: '/tmp',
      LC_ALL: 'en_US.UTF-8',
      PI_CODING_AGENT_DIR: '/tmp/pi-agent',
      XPOD_AGENT_LOOP_WORKER: '1',
    });
    expect(env).not.toHaveProperty('XPOD_SECRET_CELL_KEY');
    expect(env).not.toHaveProperty('DATABASE_URL');
    expect(env).not.toHaveProperty('XPOD_SERVICE_TOKEN');
    expect(env).not.toHaveProperty('INNGEST_SIGNING_KEY');
    expect(env).not.toHaveProperty('AWS_SECRET_ACCESS_KEY');
    expect(env).not.toHaveProperty('OPENAI_API_KEY');
  });

  it('rejects SolidFS paths escaping the workspace root instead of returning them unchecked', async () => {
    const root = path.join(process.cwd(), '.test-data', 'pi-solidfs-escape');
    fs.mkdirSync(root, { recursive: true });
    const workdir = fs.mkdtempSync(path.join(root, 'ws-'));
    const outsideFile = path.join(root, 'outside-secret.txt');
    fs.writeFileSync(outsideFile, 'host secret', 'utf8');
    const hydrate = vi.fn(async () => ({
      path: 'inside.txt',
      source: 'object' as const,
      sourcePath: path.join(workdir, 'inside.txt'),
      projection: 'hydrated-object' as const,
      state: 'clean' as const,
    }));
    const workspace = {
      cwd: workdir,
      manifest: { workspace: 'https://pod.test/alice/', cwd: workdir, projection: 'hydrated-object' as const, entries: [] },
      hydrate,
      commit: vi.fn(async () => ({ workspace: 'https://pod.test/alice/', cwd: workdir, projection: 'hydrated-object' as const, entries: [] })),
      rollback: vi.fn(async () => undefined),
    };
    const driver = new PiAgentRuntimeDriver();
    const readOps = (driver as any).createSolidFsReadOperations(workspace);
    const editOps = (driver as any).createSolidFsEditOperations(workspace);
    const writeOps = (driver as any).createSolidFsWriteOperations(workspace);

    try {
      await expect(readOps.readFile(outsideFile)).rejects.toThrow(/escapes workspace root/);
      await expect(readOps.access(path.join(workdir, '..', 'outside-secret.txt'))).rejects.toThrow(/escapes workspace root/);
      await expect(editOps.writeFile(outsideFile, 'pwned')).rejects.toThrow(/escapes workspace root/);
      await expect(writeOps.writeFile(outsideFile, 'pwned')).rejects.toThrow(/escapes workspace root/);
      await expect(writeOps.mkdir(path.join(root, 'escaped-dir'))).rejects.toThrow(/escapes workspace root/);
      expect(hydrate).not.toHaveBeenCalled();
      expect(fs.readFileSync(outsideFile, 'utf8')).toBe('host secret');
    } finally {
      fs.rmSync(workdir, { recursive: true, force: true });
      fs.rmSync(outsideFile, { force: true });
      fs.rmSync(path.join(root, 'escaped-dir'), { recursive: true, force: true });
    }
  });

  it('defaults sandboxed Pod HTTP(S) workspaces to copy projection instead of direct', async () => {
    const root = path.join(process.cwd(), '.test-data', 'pi-default-projection');
    fs.mkdirSync(root, { recursive: true });
    const podDir = fs.mkdtempSync(path.join(root, 'pod-'));
    const prepare = vi.fn(async (input: Parameters<SolidFS['prepare']>[0]) => ({
      cwd: podDir,
      manifest: { workspace: input.workspace, cwd: podDir, projection: input.projection ?? 'direct', entries: [] },
      commit: vi.fn(async () => ({ workspace: input.workspace, cwd: podDir, projection: input.projection ?? 'direct', entries: [] })),
      rollback: vi.fn(async () => undefined),
    }));
    const driver = new PiAgentRuntimeDriver({
      agentLoopIsolation: 'sandboxed-process',
      podWorkspaceMapping: { baseUrl: 'https://pod.test/', rootFilePath: root },
      solidfs: { prepare },
      sandboxedLoopRunner: async function* () {
        yield { type: 'text', text: 'ok' };
      },
    });
    const relName = path.basename(podDir);
    try {
      const events: AgentRuntimeEvent[] = [];
      for await (const event of driver.start({
        runId: 'run-default-proj',
        threadId: 'thread-default-proj',
        prompt: 'check',
        conversation: [],
        config: {
          workspace: `https://pod.test/${relName}/`,
          runner: { type: 'pi', protocol: 'pi' },
          aiConnection: { baseUrl: 'https://gateway.invalid/v1', apiKey: 'fixture-only', model: 'fixture-model' },
        },
      })) {
        events.push(event);
      }
      expect(events).toEqual([{ type: 'text', text: 'ok' }]);
      expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ projection: 'copy' }));
    } finally {
      fs.rmSync(podDir, { recursive: true, force: true });
    }
  });

  it('keeps write/edit/bash tools when allowedTools is set outside plan mode, while keeping plan mode strictly read-only', () => {
    const driver = new PiAgentRuntimeDriver();
    const workspace = {
      cwd: process.cwd(),
      manifest: { workspace: pathToFileURL(process.cwd()).href, cwd: process.cwd(), projection: 'direct' as const, entries: [] },
      commit: vi.fn(),
      rollback: vi.fn(),
    };
    const resolveNames = (agentConfig?: Partial<NonNullable<RunExecutionInput['config']['agentConfig']>>) =>
      ((driver as any).resolveTools(pi, workspace, {
        workspace: workspace.manifest.workspace,
        runner: { type: 'pi', protocol: 'pi' },
        agentConfig: agentConfig as RunExecutionInput['config']['agentConfig'],
      }) as Array<{ name: string }>).map((tool) => tool.name);

    expect(resolveNames({ allowedTools: ['read', 'edit', 'write'] })).toEqual(['read', 'edit', 'write']);
    expect(resolveNames({ allowedTools: ['read', 'grep', 'bash'], disallowedTools: ['bash'] })).toEqual(['read', 'grep']);
    expect(resolveNames({ permissionMode: 'plan', allowedTools: ['read', 'write', 'bash'] })).toEqual(['read']);
    expect(resolveNames({ permissionMode: 'plan' })).toEqual(['read', 'grep', 'find', 'ls']);
    expect(resolveNames(undefined)).toEqual(['read', 'bash', 'edit', 'write']);
  });

  it('prefers explicit agentConfig.model over fallback aiConnection.model and falls back when agentConfig.model is absent', () => {
    const driver = new PiAgentRuntimeDriver();
    const withAgentModel = (driver as any).resolvePiConfig({
      workspace: pathToFileURL(process.cwd()).href,
      runner: { type: 'pi', protocol: 'pi' },
      aiConnection: { baseUrl: 'http://127.0.0.1:3000/v1', apiKey: 'xpod_inv_v1.test', model: 'default-first-model' },
      agentConfig: { id: 'superagent', model: 'kimi-k3', permissionMode: 'plan' },
    });
    expect(withAgentModel.model.id).toBe('kimi-k3');

    const withoutAgentModel = (driver as any).resolvePiConfig({
      workspace: pathToFileURL(process.cwd()).href,
      runner: { type: 'pi', protocol: 'pi' },
      aiConnection: { baseUrl: 'http://127.0.0.1:3000/v1', apiKey: 'xpod_inv_v1.test', model: 'default-first-model' },
      agentConfig: { id: 'worker' },
    });
    expect(withoutAgentModel.model.id).toBe('default-first-model');
  });
});
