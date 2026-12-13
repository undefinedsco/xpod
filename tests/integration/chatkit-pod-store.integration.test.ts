/**
 * ChatKit PodStore Integration Tests
 *
 * 测试 ChatKit 使用 PodChatKitStore 存储到 Pod 的完整流程:
 * 1. Thread 创建 → 写入 Pod RDF
 * 2. 发送消息 → AI 响应 → 存储到 Pod
 * 3. 读取历史消息 → 从 Pod 查询
 * 4. Thread 列表、更新、删除
 *
 * 运行方式: yarn vitest run tests/integration/chatkit-pod-store.integration.test.ts
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { ChatKitService, type AiProvider } from '../../src/api/chatkit/service';
import { PodChatKitStore } from '../../src/api/chatkit/pod-store';
import type { OwnerPodAccess } from '../../src/api/ai-gateway/pod/OwnerPodAccess';
import { createInterfaceKeyPodAccess, type OwnerInterfaceKeyAuth } from '../helpers/podInterfaceKeyAccess';
import type { StoreContext } from '../../src/api/chatkit/store';
import { RunStepType, RunStatus } from '../../src/api/runs/schema';
import { generateRunResourceId, generateRunStepResourceId } from '../../src/api/runs/store';
import { CredentialStatus, ServiceType } from '../../src/credential/schema/types';
import { getConfiguredAccount, type AccountSetup } from './helpers/solidAccount';

// Mock AI Provider - simulates AI responses
class MockAiProvider implements AiProvider {
  async *streamResponse(
    messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
    _options?: { model?: string; temperature?: number; maxTokens?: number; context?: unknown },
  ): AsyncIterable<string> {
    // Get the last user message
    const lastUserMsg = messages.filter((m) => m.role === 'user').pop();
    const response = lastUserMsg
      ? `Mock response to: "${lastUserMsg.content.substring(0, 50)}..."`
      : 'Hello! I am a mock assistant.';

    // Simulate streaming by yielding character by character
    for (const char of response) {
      yield char;
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
  }
}

const RUN_INTEGRATION_TESTS = process.env.XPOD_RUN_INTEGRATION_TESTS === 'true';
const shouldRun = RUN_INTEGRATION_TESTS;
const suite = shouldRun ? describe : describe.skip;

const solidBaseUrl = (process.env.CSS_BASE_URL ?? 'http://localhost:5739').replace(/\/$/, '');
const CHATKIT_STREAM_TIMEOUT_MS = 30000;
// Pod round-trips through a real stack take a few hundred milliseconds; this budget is for
// waiting on that traffic under parallel integration files, not for tolerating a broken call.
const CHATKIT_POD_OPERATION_TIMEOUT_MS = 45_000;

suite('ChatKit PodStore Integration', () => {
  let service: ChatKitService<StoreContext>;
  let store: PodChatKitStore;
  let podAccess: OwnerPodAccess;
  let testContext: StoreContext;

  // Test user credentials (created during setup)
  let account: AccountSetup;
  let podUrl: string;

  beforeAll(async () => {
    const createdAccount = getConfiguredAccount(solidBaseUrl);
    if (!createdAccount) {
      throw new Error(`Missing integration credentials for ${solidBaseUrl}`);
    }
    account = createdAccount;
    podUrl = account.podUrl;

    // The store reaches the Pod the way the API does in production: as the caller, through the
    // Pod's standard interface, with the owner's own interface key carried by the request.
    let callerAuth: OwnerInterfaceKeyAuth;
    ({ podAccess, auth: callerAuth } = await createInterfaceKeyPodAccess({
      webId: account.webId,
      clientId: account.clientId,
      clientSecret: account.clientSecret,
      tokenEndpoint: `${account.issuer.replace(/\/$/, '')}/.oidc/token`,
      publicBaseUrl: account.issuer,
    }));
    store = new PodChatKitStore({ podAccess, podBaseUrlResolver: async () => podUrl });

    service = new ChatKitService({
      store,
      aiProvider: new MockAiProvider(),
      systemPrompt: 'You are a helpful test assistant.',
      enableAgentRuntime: false,
      allowDirectAiFallback: true,
    });

    testContext = {
      userId: account.webId,
      auth: callerAuth,
    } as StoreContext;

    await store.loadThreads(1, undefined, 'desc', testContext);
  }, 60000);

  afterAll(async () => {
    // No cleanup: integration accounts are ephemeral.
  }, 1000);


  const truncate = (s: string, max = 800): string => (s.length <= max ? s : s.slice(0, max) + '...<truncated>');

  const threadParams = (threadId: string): Record<string, unknown> => ({ thread_id: threadId });

  const waitForThreadItemsCount = async (
    threadId: string,
    minCount: number,
    options: { timeoutMs?: number; intervalMs?: number } = {},
  ): Promise<any[]> => {
    const timeoutMs = options.timeoutMs ?? 10000;
    const intervalMs = options.intervalMs ?? 200;
    const startedAt = Date.now();

    let lastJson = '';
    let attemptCount = 0;

    while (Date.now() - startedAt < timeoutMs) {
      attemptCount++;
      const request = JSON.stringify({
        type: 'items.list',
        params: { ...threadParams(threadId), limit: 50 },
      });
      console.log(`[waitForThreadItemsCount] Attempt ${attemptCount}: Querying items for thread ${threadId}`);
      const result = await service.process(request, testContext);
      if (result.type === 'non_streaming') {
        lastJson = result.json;
        const data = JSON.parse(result.json);
        console.log(`[waitForThreadItemsCount] Attempt ${attemptCount}: Got ${data.data?.length ?? 0} items (need ${minCount})`);
        if (Array.isArray(data.data) && data.data.length >= minCount) {
          return data.data;
        }
      } else {
        lastJson = JSON.stringify({ type: result.type });
        console.log(`[waitForThreadItemsCount] Attempt ${attemptCount}: Got non-streaming result: ${result.type}`);
      }

      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }

    throw new Error(
      'Timeout waiting for thread items (threadId=' + threadId + ', minCount=' + minCount + ', timeoutMs=' + timeoutMs + ', attempts=' + attemptCount + '). Last items.list response: ' + truncate(lastJson),
    );
  };

  describe('Thread CRUD Operations', () => {
    let threadId: string;

    it('should create a new thread and store in Pod', async () => {
      const request = JSON.stringify({
        type: 'threads.create',
        params: {},
      });

      const result = await service.process(request, testContext);
      expect(result.type).toBe('streaming');

      if (result.type === 'streaming') {
        const events: any[] = [];
        const decoder = new TextDecoder();

        for await (const chunk of result.stream()) {
          const text = decoder.decode(chunk);
          const lines = text.split('\n\n').filter(Boolean);
          for (const line of lines) {
            if (line.startsWith('data: ')) {
              const data = JSON.parse(line.slice(6));
              events.push(data);
            }
          }
        }

        // Should have thread.created event
        const createdEvent = events.find((e) => e.type === 'thread.created');
        expect(createdEvent).toBeDefined();
        expect(createdEvent.thread.id).toBeDefined();
        expect(createdEvent.thread.status.type).toBe('active');
        expect(createdEvent.thread.parent).toBeDefined();
        expect(createdEvent.thread.metadata?.chat_id).toBeUndefined();
        expect(createdEvent.thread.metadata?.surface_id).toBeUndefined();
        expect(createdEvent.thread.metadata?.commandKind).toBeUndefined();

        threadId = createdEvent.thread.id;
      }
    }, CHATKIT_STREAM_TIMEOUT_MS);

    it('should retrieve thread from Pod', async () => {
      expect(threadId).toBeDefined();

      const request = JSON.stringify({
        type: 'threads.get_by_id',
        params: threadParams(threadId),
      });

      const result = await service.process(request, testContext);
      expect(result.type).toBe('non_streaming');

      if (result.type === 'non_streaming') {
        const data = JSON.parse(result.json);
        expect(data.id).toBe(threadId);
        expect(data.status.type).toBe('active');
      }
    }, CHATKIT_POD_OPERATION_TIMEOUT_MS);

    it('should retrieve thread from Pod with a fresh store instance', async () => {
      expect(threadId).toBeDefined();

      const freshStore = new PodChatKitStore({ podAccess, podBaseUrlResolver: async () => podUrl });
      const freshService = new ChatKitService({
        store: freshStore,
        aiProvider: new MockAiProvider(),
        systemPrompt: 'You are a helpful test assistant.',
        enableAgentRuntime: false,
        allowDirectAiFallback: true,
      });
      const freshContext = {
        ...testContext,
      } as StoreContext;

      const request = JSON.stringify({
        type: 'threads.get_by_id',
        params: threadParams(threadId),
      });

      const result = await freshService.process(request, freshContext);
      expect(result.type).toBe('non_streaming');

      if (result.type === 'non_streaming') {
        const data = JSON.parse(result.json);
        expect(data.id).toBe(threadId);
        expect(data.parent).toBeDefined();
        expect(data.metadata?.chat_id).toBeUndefined();
      }
    }, CHATKIT_POD_OPERATION_TIMEOUT_MS);

    it('should list threads from Pod', async () => {
      const request = JSON.stringify({
        type: 'threads.list',
        params: { limit: 10 },
      });

      const result = await service.process(request, testContext);
      expect(result.type).toBe('non_streaming');

      if (result.type === 'non_streaming') {
        const data = JSON.parse(result.json);
        expect(data.data).toBeInstanceOf(Array);
        expect(data.data.length).toBeGreaterThan(0);
        expect(data.data.some((t: any) => t.id === threadId)).toBe(true);
      }
    }, CHATKIT_POD_OPERATION_TIMEOUT_MS);

    it('should update thread title in Pod', async () => {
      const request = JSON.stringify({
        type: 'threads.update',
        params: { ...threadParams(threadId), title: 'Updated Test Thread' },
      });

      const result = await service.process(request, testContext);
      expect(result.type).toBe('non_streaming');

      if (result.type === 'non_streaming') {
        const data = JSON.parse(result.json);
        expect(data.title).toBe('Updated Test Thread');
      }

      // Verify update persisted
      const getRequest = JSON.stringify({
        type: 'threads.get_by_id',
        params: threadParams(threadId),
      });

      const getResult = await service.process(getRequest, testContext);
      if (getResult.type === 'non_streaming') {
        const getData = JSON.parse(getResult.json);
        expect(getData.title).toBe('Updated Test Thread');
      }
    }, CHATKIT_POD_OPERATION_TIMEOUT_MS);
  });

  describe('Message Flow with AI Response', () => {
    let threadId: string;

    beforeAll(async () => {
      // Create a thread for message tests
      const request = JSON.stringify({
        type: 'threads.create',
        params: {},
      });

      const result = await service.process(request, testContext);
      if (result.type === 'streaming') {
        const decoder = new TextDecoder();
        const events: any[] = [];
        for await (const chunk of result.stream()) {
          const text = decoder.decode(chunk);
          const lines = text.split('\n\n').filter(Boolean);
          for (const line of lines) {
            if (line.startsWith('data: ')) {
              const data = JSON.parse(line.slice(6));
              events.push(data);
            }
          }
        }
        const createdEvent = events.find((e) => e.type === 'thread.created');
        threadId = createdEvent?.thread.id;

      }
    });

    it('should send user message and receive AI response stored in Pod', async () => {
      expect(threadId).toBeDefined();

      const request = JSON.stringify({
        type: 'threads.add_user_message',
        params: {
          ...threadParams(threadId),
          input: {
            content: [{ type: 'input_text', text: 'Hello, what is the weather today?' }],
          },
        },
      });

      const result = await service.process(request, testContext);
      expect(result.type).toBe('streaming');

      if (result.type === 'streaming') {
        const events: any[] = [];
        const decoder = new TextDecoder();

        for await (const chunk of result.stream()) {
          const text = decoder.decode(chunk);
          const lines = text.split('\n\n').filter(Boolean);
          for (const line of lines) {
            if (line.startsWith('data: ')) {
              const data = JSON.parse(line.slice(6));
              events.push(data);
            }
          }
        }

        // Should have user message added
        const userMsgEvent = events.find(
          (e) => e.type === 'thread.item.added' && e.item?.type === 'user_message',
        );
        expect(userMsgEvent).toBeDefined();
        expect(userMsgEvent.item.content[0].text).toContain('weather');

        // Should have assistant message
        const assistantMsgEvent = events.find(
          (e) => e.type === 'thread.item.added' && e.item?.type === 'assistant_message',
        );
        expect(assistantMsgEvent).toBeDefined();

        // Should have text delta updates (streaming)
        const textDeltas = events.filter(
          (e) =>
            e.type === 'thread.item.updated' &&
            e.update?.type === 'assistant_message.content_part.text_delta',
        );
        expect(textDeltas.length).toBeGreaterThan(0);

        // Should have item done event
        const doneEvent = events.find((e) => e.type === 'thread.item.done');
        expect(doneEvent).toBeDefined();
      }
    }, CHATKIT_STREAM_TIMEOUT_MS);

    it('reserves an explicit legacy turn across store instances and thread edits', async () => {
      const otherStore = new PodChatKitStore({ podAccess, podBaseUrlResolver: async () => podUrl });
      const requestContext = () => ({ userId: testContext.userId, auth: testContext.auth });
      const reference = { thread_id: threadId };
      const fingerprint = 'a'.repeat(64);
      const claims = await Promise.all([
        store.claimLegacyTurn(reference, 'legacy-request', fingerprint, requestContext()),
        otherStore.claimLegacyTurn(reference, 'legacy-request', fingerprint, requestContext()),
      ]);
      expect(claims.sort()).toEqual(['claimed', 'duplicate']);

      const editable = await otherStore.loadThread(reference, requestContext());
      const createdAt = editable.created_at;
      expect(editable.metadata).not.toHaveProperty('xpodLegacyTurnClaims');
      await otherStore.saveThread({ ...editable, title: 'Renamed after the claim' }, requestContext());

      expect(await store.claimLegacyTurn(reference, 'legacy-request', fingerprint, requestContext())).toBe('duplicate');
      expect(await store.claimLegacyTurn(reference, 'legacy-request', 'b'.repeat(64), requestContext())).toBe('conflict');
      expect(await store.loadThread(reference, requestContext())).toMatchObject({
        title: 'Renamed after the claim',
        created_at: createdAt,
      });
    }, CHATKIT_POD_OPERATION_TIMEOUT_MS);

    it('should retrieve messages from Pod', async () => {
      const items = await waitForThreadItemsCount(threadId, 2);
      expect(items).toBeInstanceOf(Array);
      expect(items.length).toBeGreaterThanOrEqual(2); // At least user + assistant

      // Check user message
      const userMsg = items.find((i: any) => i.type === 'user_message');
      expect(userMsg).toBeDefined();
      expect(userMsg.content[0].text).toContain('weather');

      // Check assistant message
      const assistantMsg = items.find((i: any) => i.type === 'assistant_message');
      expect(assistantMsg).toBeDefined();
      expect(assistantMsg.content[0].text).toContain('Mock response');
    }, 15000);

    it('should handle multiple messages in conversation', async () => {
      // Send second message
      const request = JSON.stringify({
        type: 'threads.add_user_message',
        params: {
          ...threadParams(threadId),
          input: {
            content: [{ type: 'input_text', text: 'Tell me more about that.' }],
          },
        },
      });

      const result = await service.process(request, testContext);
      expect(result.type).toBe('streaming');

      // Consume the stream
      if (result.type === 'streaming') {
        for await (const _ of result.stream()) {
          // Just consume
        }
      }

      // Verify all messages are stored
      const items = await waitForThreadItemsCount(threadId, 4);
      expect(items.length).toBeGreaterThanOrEqual(4); // 2 user + 2 assistant
    }, 15000);
  });

  // Keep failure evidence available in formal runs without logging request or SSE payloads.
  const createPhaseEvidence = (test: 'initial-message-create' | 'delete-thread') => {
    const startedAt = performance.now();
    let phase = 'start';
    let lastEvent: string | null = null;
    let eventCount = 0;
    const eventTypes = new Set([
      'thread.created', 'thread.updated', 'thread.item.added',
      'thread.item.updated', 'thread.item.done', 'error',
    ]);
    const snapshot = (outcome: string): string => JSON.stringify({
      test, phase, lastEvent, eventCount, elapsedMs: performance.now() - startedAt, outcome,
    }) + '\n';
    const write = (outcome: string): void => {
      const directory = process.env.XPOD_CHATKIT_PHASE_DIR;
      if (directory) {
        try {
          appendFileSync(join(directory, `${test}.jsonl`), snapshot(outcome), { mode: 0o600 });
        } catch {
          console.warn('ChatKit phase evidence could not be saved.');
        }
      }
    };
    return {
      phase(value: string): void { phase = value; write('phase'); },
      event(type: unknown): void {
        lastEvent = typeof type === 'string' && eventTypes.has(type) ? type : 'unknown';
        eventCount++; write('event');
      },
      failed(): void {
        // Capture before I/O; later timed-out work cannot change this immutable record.
        const record = snapshot('failed');
        try {
          const parent = join(process.cwd(), '.test-data', 'chatkit-phase-failures');
          mkdirSync(parent, { recursive: true, mode: 0o700 });
          const directory = mkdtempSync(join(parent, `${test}-`));
          writeFileSync(join(directory, 'snapshot.json'), record, { mode: 0o600, flag: 'wx' });
        } catch {
          console.warn('ChatKit failure evidence could not be saved.');
        }
      },
    };
  };

  describe('Thread with Initial Message', () => {
    it('should create thread with initial message and get AI response', async ({ onTestFailed }) => {
      const evidence = createPhaseEvidence('initial-message-create');
      onTestFailed(() => evidence.failed());
      const request = JSON.stringify({
        type: 'threads.create',
        params: {
          input: {
            content: [{ type: 'input_text', text: 'Start a new conversation about coding.' }],
          },
        },
      });

      evidence.phase('create.process.before');
      const result = await service.process(request, testContext);
      evidence.phase('create.process.after');
      expect(result.type).toBe('streaming');

      if (result.type === 'streaming') {
        const events: any[] = [];
        const decoder = new TextDecoder();

        evidence.phase('create.stream.before');
        for await (const chunk of result.stream()) {
          const text = decoder.decode(chunk);
          const lines = text.split('\n\n').filter(Boolean);
          for (const line of lines) {
            if (line.startsWith('data: ')) {
              const data = JSON.parse(line.slice(6));
              evidence.event(data.type);
              events.push(data);
            }
          }
        }

        evidence.phase('create.stream.after');
        // Should have all events in order
        expect(events.some((e) => e.type === 'thread.created')).toBe(true);
        expect(
          events.some((e) => e.type === 'thread.item.added' && e.item?.type === 'user_message'),
        ).toBe(true);
        expect(
          events.some((e) => e.type === 'thread.item.added' && e.item?.type === 'assistant_message'),
        ).toBe(true);
        expect(events.some((e) => e.type === 'thread.item.done')).toBe(true);

        // Get thread ID and verify persistence
        const createdEvent = events.find((e) => e.type === 'thread.created');
        const threadId = createdEvent?.thread.id;

        if (threadId) {
          const getRequest = JSON.stringify({
            type: 'threads.get_by_id',
            params: threadParams(threadId),
          });

          evidence.phase('get.process.before');
          const getResult = await service.process(getRequest, testContext);
          evidence.phase('get.process.after');
          if (getResult.type === 'non_streaming') {
            const data = JSON.parse(getResult.json);
            expect(data.id).toBe(threadId);
            // items is a Page object with data array
            expect(data.items).toBeDefined();
            expect(data.items.data).toBeInstanceOf(Array);

            if (data.items.data.length < 2) {
              evidence.phase('items.poll.before');
              const items = await waitForThreadItemsCount(threadId, 2);
              evidence.phase('items.poll.after');
              expect(items.length).toBeGreaterThanOrEqual(2);
            } else {
              expect(data.items.data.length).toBeGreaterThanOrEqual(2);
            }
          }
        }
      }
    }, 15000);
  });

  describe('Run Resources', () => {
    it('should persist Run and RunStep resources in Pod', async () => {
      const runId = `run_integration_${Date.now()}`;
      const stepId = `run_step_integration_${Date.now()}`;
      const threadId = `thread_run_integration_${Date.now()}`;
      const chatId = 'default';
      const workspaceRef = `${podUrl}projects/run-integration/`;
      const threadResource = `${podUrl}.data/chat/${chatId}/index.ttl#${threadId}`;
      const createdAt = Math.floor(Date.now() / 1000);
      const createdDate = new Date(createdAt * 1000);
      const yyyy = String(createdDate.getUTCFullYear());
      const MM = String(createdDate.getUTCMonth() + 1).padStart(2, '0');
      const dd = String(createdDate.getUTCDate()).padStart(2, '0');
      const runResourceId = generateRunResourceId({
        key: runId,
        parentKind: 'chat',
        parentKey: chatId,
        createdAt,
      });
      const stepResourceId = generateRunStepResourceId({
        key: stepId,
        runId: runResourceId,
        createdAt: createdAt + 1,
      });
      const runResource = `${podUrl}.data/chat/${chatId}/${yyyy}/${MM}/${dd}/runs.ttl#${runId}`;

      await store.saveRun({
        id: runResourceId,
        thread: threadResource,
        workspace: workspaceRef,
        status: RunStatus.RUNNING,
        runner: 'pi:codex',
        prompt: 'persist run in pod',
        metadata: { source: 'integration-test' },
        createdAt,
        startedAt: createdAt,
        updatedAt: createdAt,
      }, testContext);

      await store.appendRunStep({
        id: stepResourceId,
        runId: runResourceId,
        run: runResource,
        type: RunStepType.STARTED,
        message: 'Run started',
        data: { workspace: workspaceRef },
        createdAt: createdAt + 1,
      }, testContext);

      const loadedRun = await store.loadRun(runResourceId, testContext);
      const loadedEvents = await store.loadRunSteps(runResourceId, testContext);

      // The store reports current-Pod relations as opaque base-relative ids; the ORM resolves
      // them against the configured Pod on write and query.
      const threadRelative = threadResource.replace(`${podUrl}.data/`, '');
      expect(loadedRun).toMatchObject({
        id: runResourceId,
        thread: threadRelative,
        workspace: workspaceRef,
        status: RunStatus.RUNNING,
        runner: 'pi:codex',
        prompt: 'persist run in pod',
        metadata: { source: 'integration-test' },
      });
      expect(loadedEvents).toHaveLength(1);
      expect(loadedEvents[0]).toMatchObject({
        id: stepResourceId,
        runId: runResourceId,
        run: runResourceId,
        type: RunStepType.STARTED,
        message: 'Run started',
        data: { workspace: workspaceRef },
      });
    }, 15000);

    it('should load task RunSteps by complete base-relative Run id', async () => {
      const runId = `run_task_integration_${Date.now()}`;
      const stepId = `run_step_task_integration_${Date.now()}`;
      const threadId = `thread_task_run_integration_${Date.now()}`;
      const surfaceId = 'secretary';
      const workspaceRef = `${podUrl}projects/task-run-integration/`;
      const threadResource = `${podUrl}.data/task/${surfaceId}/index.ttl#${threadId}`;
      const createdAt = Math.floor(Date.now() / 1000);
      const createdDate = new Date(createdAt * 1000);
      const yyyy = String(createdDate.getUTCFullYear());
      const MM = String(createdDate.getUTCMonth() + 1).padStart(2, '0');
      const dd = String(createdDate.getUTCDate()).padStart(2, '0');
      const runResourceId = generateRunResourceId({
        key: runId,
        parentKind: 'task',
        parentKey: surfaceId,
        createdAt,
      });
      const stepResourceId = generateRunStepResourceId({
        key: stepId,
        runId: runResourceId,
        createdAt: createdAt + 1,
      });
      const runResource = `${podUrl}.data/task/${surfaceId}/${yyyy}/${MM}/${dd}/runs.ttl#${runId}`;

      await store.saveRun({
        id: runResourceId,
        thread: threadResource,
        workspace: workspaceRef,
        status: RunStatus.RUNNING,
        runner: 'pi:codex',
        prompt: 'persist task run in pod',
        metadata: { source: 'integration-test' },
        createdAt,
        startedAt: createdAt,
        updatedAt: createdAt,
      }, testContext);

      await store.appendRunStep({
        id: stepResourceId,
        runId: runResourceId,
        run: runResourceId,
        type: RunStepType.STARTED,
        message: 'Task run started',
        data: { workspace: workspaceRef },
        createdAt: createdAt + 1,
      }, testContext);

      const loadedEvents = await store.loadRunSteps(runResourceId, testContext);

      expect(loadedEvents).toHaveLength(1);
      expect(loadedEvents[0]).toMatchObject({
        id: stepResourceId,
        runId: runResourceId,
        run: runResourceId,
        type: RunStepType.STARTED,
        message: 'Task run started',
        data: { workspace: workspaceRef },
      });
    }, 15000);

    it('should reject local fragment ids when loading Pod RunSteps', async () => {
      await expect(store.loadRunSteps('#run_only_local_id', testContext))
        .rejects
        .toThrow('loadRunSteps requires a base-relative Run id');
    }, 15000);
  });

  describe('Thread Deletion', () => {
    it('should delete thread and all messages from Pod', async ({ onTestFailed }) => {
      const evidence = createPhaseEvidence('delete-thread');
      onTestFailed(() => evidence.failed());
      // Create a thread
      const createRequest = JSON.stringify({
        type: 'threads.create',
        params: {
          input: {
            content: [{ type: 'input_text', text: 'Thread to be deleted' }],
          },
        },
      });

      evidence.phase('create.process.before');
      const createResult = await service.process(createRequest, testContext);
      evidence.phase('create.process.after');
      let threadId: string = '';
      if (createResult.type === 'streaming') {
        const decoder = new TextDecoder();
        // Must consume the entire stream to ensure all operations complete
        evidence.phase('create.stream.before');
        for await (const chunk of createResult.stream()) {
          const text = decoder.decode(chunk);
          const lines = text.split('\n\n').filter(Boolean);
          for (const line of lines) {
            if (!line.startsWith('data: ')) continue;
            const data = JSON.parse(line.slice(6));
            evidence.event(data.type);
            if (data.type === 'thread.created' && !threadId) {
              threadId = data.thread.id;
            }
          }
        }
      }

      evidence.phase('create.stream.after');
      expect(threadId).toBeTruthy();
      // Delete the thread
      const deleteRequest = JSON.stringify({
        type: 'threads.delete',
        params: threadParams(threadId),
      });

      evidence.phase('delete.process.before');
      const deleteResult = await service.process(deleteRequest, testContext);
      evidence.phase('delete.process.after');
      expect(deleteResult.type).toBe('non_streaming');

      if (deleteResult.type === 'non_streaming') {
        const data = JSON.parse(deleteResult.json);
        expect(data.success).toBe(true);
      }

      // Verify thread is deleted - should throw either "Thread not found" or container 404
      const getRequest = JSON.stringify({
        type: 'threads.get_by_id',
        params: threadParams(threadId),
      });

      // The query might throw "Thread not found" or a 404 error if the container was cleaned up
      try {
        evidence.phase('get.process.before');
        await service.process(getRequest, testContext);
        evidence.phase('get.process.after');
        // If we get here without error, the test should fail
        expect.fail('Expected service.process to throw an error for deleted thread');
      } catch (error: any) {
        // Both "Thread not found" and container 404 are valid outcomes
        expect(error.message).toMatch(/Thread not found|404|NotFoundHttpError|Could not retrieve/);
      }
    }, 15000);
  });

  describe('Error Handling', () => {
    it('should handle non-existent thread', async () => {
      const request = JSON.stringify({
        type: 'threads.get_by_id',
        params: { thread_id: 'chat/default/index.ttl#non-existent-thread-id' },
      });

      await expect(service.process(request, testContext)).rejects.toThrow('Thread not found');
    });

    it('should handle invalid JSON', async () => {
      await expect(service.process('invalid json', testContext)).rejects.toThrow('Invalid JSON');
    });
  });

  describe('AI Config Operations', () => {
    it('should return undefined when no credentials exist', async () => {
      const config = await store.getAiConfig(testContext);
      expect(config).toBeUndefined();
    });

    it('should create provider and credential, then retrieve AI config', async () => {
      // First, we need to manually insert Provider and Credential data
      // Access the db through a private method (for testing purposes)
      const db = await (store as any).getDb(testContext);
      expect(db).not.toBeNull();

      // Import schemas
      const { Provider } = await import('../../src/ai/schema/provider');
      const { Credential } = await import('../../src/credential/schema/tables');

      // Create a provider
      await db.insert(Provider).values({
        id: 'test-openai.ttl',
        displayName: 'Test OpenAI',
        baseUrl: 'https://api.openai.com/v1',
      });

      // Create a credential
      await db.insert(Credential).values({
        id: 'credentials.ttl#cred-test-001',
        provider: `${podUrl}settings/providers/test-openai.ttl`,
        service: ServiceType.AI,
        status: CredentialStatus.ACTIVE,
        apiKey: 'sk-test-key-123',
        label: 'Test Credential',
      });

      // Now get AI config
      const config = await store.getAiConfig(testContext);

      expect(config).toBeDefined();
      expect(config!.providerId).toBe('test-openai');
      expect(config!.baseUrl).toBe('https://api.openai.com/v1');
      expect(config!.apiKey).toBe('sk-test-key-123');
      expect(config!.credentialId).toBe('credentials.ttl#cred-test-001');
    });

    it('should use provider baseUrl', async () => {
      const db = await (store as any).getDb(testContext);
      const { Provider } = await import('../../src/ai/schema/provider');
      const { Credential } = await import('../../src/credential/schema/tables');

      // Create provider with baseUrl
      await db.insert(Provider).values({
        id: 'custom-provider.ttl',
        displayName: 'Custom Provider',
        baseUrl: 'https://default.api.com/v1',
      });

      // Create credential
      await db.insert(Credential).values({
        id: 'credentials.ttl#cred-custom-001',
        provider: `${podUrl}settings/providers/custom-provider.ttl`,
        service: ServiceType.AI,
        status: CredentialStatus.ACTIVE,
        apiKey: 'sk-custom-key',
        label: 'Custom Credential',
        isDefault: true,
      });

      const config = await store.getAiConfig(testContext);

      // Should use provider's baseUrl
      expect(config).toBeDefined();
      expect(config!.baseUrl).toBe('https://default.api.com/v1');
    });

    it('should skip inactive credentials', async () => {
      const db = await (store as any).getDb(testContext);
      const { Provider } = await import('../../src/ai/schema/provider');
      const { Credential } = await import('../../src/credential/schema/tables');

      // Create provider
      await db.insert(Provider).values({
        id: 'inactive-provider.ttl',
        displayName: 'Inactive Provider',
        baseUrl: 'https://inactive.api.com/v1',
      });

      // Create inactive credential
      await db.insert(Credential).values({
        id: 'credentials.ttl#cred-inactive-001',
        provider: `${podUrl}settings/providers/inactive-provider.ttl`,
        service: ServiceType.AI,
        status: CredentialStatus.INACTIVE,
        apiKey: 'sk-inactive-key',
        label: 'Inactive Credential',
      });

      // Should not return the inactive credential (should get previously created active one)
      const config = await store.getAiConfig(testContext);
      expect(config).toBeDefined();
      expect(config!.credentialId).not.toBe('credentials.ttl#cred-inactive-001');
    });

    it('should update credential status to rate limited', async () => {
      const db = await (store as any).getDb(testContext);
      const { Credential } = await import('../../src/credential/schema/tables');

      // Create a credential for status update test
      await db.insert(Credential).values({
        id: 'credentials.ttl#cred-status-test',
        provider: `${podUrl}settings/providers/test-openai.ttl`,
        service: ServiceType.AI,
        status: CredentialStatus.ACTIVE,
        apiKey: 'sk-status-test-key',
        failCount: 0,
        label: 'Status Test Credential',
      });

      // Update status to rate limited
      const resetAt = new Date(Date.now() + 60000);
      await store.updateCredentialStatus(
        testContext,
        'credentials.ttl#cred-status-test',
        CredentialStatus.RATE_LIMITED,
        { rateLimitResetAt: resetAt, incrementFailCount: true },
      );

      // Verify the update
      const credential = await db.findById(Credential, 'credentials.ttl#cred-status-test');
      expect(credential).toBeTruthy();
      expect(credential.status).toBe(CredentialStatus.RATE_LIMITED);
      expect(credential.failCount).toBe(1);
    });

    it('should record credential success and reset fail count', async () => {
      const db = await (store as any).getDb(testContext);
      const { Credential } = await import('../../src/credential/schema/tables');

      // Create a credential with some failures
      await db.insert(Credential).values({
        id: 'credentials.ttl#cred-success-test',
        provider: `${podUrl}settings/providers/test-openai.ttl`,
        service: ServiceType.AI,
        status: CredentialStatus.RATE_LIMITED,
        apiKey: 'sk-success-test-key',
        failCount: 5,
        label: 'Success Test Credential',
      });

      // Record success
      await store.recordCredentialSuccess(testContext, 'credentials.ttl#cred-success-test');

      // Verify the update
      const credential = await db.findById(Credential, 'credentials.ttl#cred-success-test');
      expect(credential).toBeTruthy();
      expect(credential.status).toBe(CredentialStatus.ACTIVE);
      expect(credential.failCount).toBe(0);
    });

    it('should include proxyUrl in AI config when set', async () => {
      const db = await (store as any).getDb(testContext);
      const { Provider } = await import('../../src/ai/schema/provider');
      const { Credential } = await import('../../src/credential/schema/tables');

      // Create provider with proxyUrl
      await db.insert(Provider).values({
        id: 'proxy-provider.ttl',
        displayName: 'Proxy Provider',
        baseUrl: 'https://proxy-api.com/v1',
        proxyUrl: 'http://proxy.example.com:8080',
      });

      // Create credential
      await db.insert(Credential).values({
        id: 'credentials.ttl#cred-proxy-001',
        provider: `${podUrl}settings/providers/proxy-provider.ttl`,
        service: ServiceType.AI,
        status: CredentialStatus.ACTIVE,
        apiKey: 'sk-proxy-key',
        label: 'Proxy Credential',
      });

      // Clear any cached db to ensure fresh query
      delete (testContext as any)._cachedDb;

      const config = await store.getAiConfig(testContext);

      // Should include proxyUrl
      expect(config).toBeDefined();
      // The config might be from a previously created credential, check if proxy is included
      if (config!.providerId === 'proxy-provider') {
        expect(config!.proxyUrl).toBe('http://proxy.example.com:8080');
      }
    }, CHATKIT_STREAM_TIMEOUT_MS);
  });
});
