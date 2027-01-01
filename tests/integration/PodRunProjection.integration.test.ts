import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { Parser } from 'n3';
import { expect, it, vi } from 'vitest';
import { drizzle, eq } from '@undefineds.co/drizzle-solid';
import { approvalResource, reportResource, runResource, sessionResource } from '@undefineds.co/models';
import { listHandoffReports, saveHandoffReport } from '../../ui/src/pages/tasks/run-handoff-reports';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai';
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import { createRegistry, type Conversation } from '@earendil-works/pi-durable';
import { ApiServer } from '../../src/api/ApiServer';
import { SolidTokenAuthenticator } from '../../src/api/auth/SolidTokenAuthenticator';
import { createLocalPiChatStart, createLocalPiChatTurn, createLocalPiThreadHistory } from '../../src/api/chatkit/LocalPiThreadHistory';
import { PodChatKitStore } from '../../src/api/chatkit/pod-store';
import { ChatKitService } from '../../src/api/chatkit/service';
import type { StoreContext } from '../../src/api/chatkit/store';
import type { ThreadRef } from '../../src/api/chatkit/types';
import { registerChatKitRoutes } from '../../src/api/handlers/ChatKitHandler';
import { registerChatKitV1Routes } from '../../src/api/handlers/ChatKitV1Handler';
import { registerLocalRunDeliveryRoute, type LocalRunDeliveryHandlerOptions } from '../../src/api/handlers/LocalRunDeliveryHandler';
import { AuthMiddleware } from '../../src/api/middleware/AuthMiddleware';
import { createLocalRunHttpTransport, createScheduledRunHttpTransport, LocalRunDelivery } from '../../src/api/runs/LocalRunDelivery';
import { LocalAcpRunDevice } from '../../src/api/runs/LocalAcpRunDevice';
import type { RunExecutionInput } from '../../src/api/runs/RunExecutionBackend';
import type { LocalPiRunDevice } from '../../src/api/runs/LocalPiRunDevice';
import { LocalRunDispatchStore } from '../../src/api/runs/LocalRunDispatchStore';
import { openLocalPiDevice } from '../../src/api/runs/openLocalPiDevice';
import { PiDurableHarnessHost } from '../../src/api/runs/PiDurableHarnessHost';
import { RunProjectionOutbox } from '../../src/api/runs/RunProjectionOutbox';
import { cancelRun } from '../../src/api/runs/RunCancellation';
import { Run } from '../../src/api/runs/schema';
import { resolveDataResource } from '../../src/api/runs/store';
import { TaskService } from '../../src/api/tasks/TaskService';
import { getSqliteRuntime } from '../../src/storage/SqliteRuntime';
import { XpodTestStack } from '../helpers/XpodTestStack';
import { loginWithClientCredentials, setupAccount } from './helpers/solidAccount';

async function testRoot(): Promise<string> {
  const fixtureDir = path.resolve('.test-data', 'pi-d2');
  await mkdir(fixtureDir, { recursive: true });
  return mkdtemp(path.join(fixtureDir, 'real-pod-'));
}

async function documentSubjects(authenticatedFetch: typeof globalThis.fetch, documentUrl: string): Promise<Set<string>> {
  const response = await authenticatedFetch(documentUrl, { headers: { accept: 'text/turtle' }, cache: 'no-store' });
  if (response.status === 404) return new Set();
  expect(response.ok).toBe(true);
  const body = await response.text();
  return new Set(new Parser({ baseIRI: documentUrl }).parse(body).map(quad => quad.subject.value));
}

/**
 * Both projection entry points must publish the Run authority before any
 * visible Thread. The controlled transport fails only the exact new Run
 * document write, so a Thread-first implementation leaves the Thread visible
 * and fails here while every other Pod write still succeeds.
 */
async function verifyProjectionPublicationOrder(baseUrl: string, root: string): Promise<void> {
  const account = await setupAccount(baseUrl, 'projection-order');
  expect(account).toBeTruthy();
  const session = await loginWithClientCredentials(account!);
  const scope = { webId: account!.webId, podIri: account!.podUrl, deviceId: 'fixture-order-device' };
  let unavailableDocument: string | undefined;
  const controlledFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.method === 'PUT' && request.url === unavailableDocument &&
        (request.headers.has('if-match') || request.headers.get('if-none-match') === '*')) {
      return new Response(null, { status: 503 });
    }
    return session.fetch(input, init);
  };
  const store = new PodChatKitStore({});
  const context = await store.createTrustedContext({
    webId: scope.webId, podUrl: scope.podIri, fetch: controlledFetch,
  });
  const workspace = new URL('work/', scope.podIri).href;

  // Origin publication of a pending first turn.
  const pendingRunId = 'chat/projection-pending/2026/11/26/runs.ttl#run_pending';
  const pendingRunIri = resolveDataResource(scope.podIri, pendingRunId);
  const pendingRunDocument = pendingRunIri.split('#')[0];
  const pendingThread = new URL('.data/chat/projection-pending/index.ttl#thread_pending', scope.podIri).href;
  const pendingThreadDocument = pendingThread.split('#')[0];
  const pending = {
    requestId: 'fixture-order-pending', runId: pendingRunId, targetDeviceId: scope.deviceId,
    projection: { thread: pendingThread, workspace, runner: 'pi:pi', createdAt: 100, createThread: true as const },
  };
  unavailableDocument = pendingRunDocument;
  await expect(store.publishPendingLocalRun(pending, scope, context))
    .rejects.toThrow('Run document update failed: HTTP 503');
  expect(await documentSubjects(session.fetch, pendingRunDocument)).not.toContain(pendingRunIri);
  expect(await documentSubjects(session.fetch, pendingThreadDocument)).not.toContain(pendingThread);
  expect(await store.hasLocalRunForThread({ thread_id: pendingThread }, context)).toBe(false);

  // Replaying the same identities repairs exactly the Run and its Thread.
  unavailableDocument = undefined;
  await store.publishPendingLocalRun(pending, scope, context);
  expect(await store.loadRun(pendingRunId, context)).toMatchObject({
    id: pendingRunId, status: 'queued', thread: 'chat/projection-pending/index.ttl#thread_pending', workspace,
    deliveryState: 'pending', metadata: { xpodRunPendingDelivery: {
      requestId: pending.requestId, targetDeviceId: scope.deviceId,
    } },
  });
  expect(await store.loadThread({ thread_id: pendingThread }, context)).toMatchObject({ workspace, status: { type: 'active' } });
  expect(await store.hasLocalRunForThread({ thread_id: pendingThread }, context)).toBe(true);

  // The device confirms projection only after the Run and Thread are present.
  const sqlite = getSqliteRuntime();
  const database = sqlite.openDatabase(path.join(root, 'projection-order.sqlite'));
  try {
    const target = new LocalRunDispatchStore(database, scope);
    const acceptedRunId = 'chat/projection-accepted/2026/11/26/runs.ttl#run_accepted';
    const acceptedRunIri = resolveDataResource(scope.podIri, acceptedRunId);
    const acceptedRunDocument = acceptedRunIri.split('#')[0];
    const acceptedThread = new URL('.data/chat/projection-accepted/index.ttl#thread_accepted', scope.podIri).href;
    const acceptedThreadDocument = acceptedThread.split('#')[0];
    const request = {
      requestId: 'fixture-order-accepted', runId: acceptedRunId, targetDeviceId: scope.deviceId,
      body: 'private accepted input stays local',
      projection: { thread: acceptedThread, workspace, runner: 'pi:pi', createdAt: 101, createThread: true as const },
    };
    const receipt = target.accept(request, scope);
    unavailableDocument = acceptedRunDocument;
    await expect(store.initializeAcceptedRun(target, acceptedRunId, scope, context))
      .rejects.toThrow('Run document update failed: HTTP 503');
    expect(target.nextUnprojectedRun()).toBe(acceptedRunId);
    expect(await documentSubjects(session.fetch, acceptedRunDocument)).not.toContain(acceptedRunIri);
    expect(await documentSubjects(session.fetch, acceptedThreadDocument)).not.toContain(acceptedThread);
    expect(await store.hasLocalRunForThread({ thread_id: acceptedThread }, context)).toBe(false);

    // If the Thread write fails next, the authoritative Run still prevents a
    // second device from routing this input through legacy ChatKit.
    unavailableDocument = acceptedThreadDocument;
    await expect(store.initializeAcceptedRun(target, acceptedRunId, scope, context))
      .rejects.toThrow('Thread document update failed: HTTP 503');
    expect(target.nextUnprojectedRun()).toBe(acceptedRunId);
    expect(await documentSubjects(session.fetch, acceptedThreadDocument)).not.toContain(acceptedThread);
    expect(await store.hasLocalRunForThread({ thread_id: acceptedThread }, context)).toBe(true);

    unavailableDocument = undefined;
    await expect(store.initializeAcceptedRun(target, acceptedRunId, scope, context)).resolves.toEqual(receipt);
    expect(target.nextUnprojectedRun()).toBeUndefined();
    expect(await store.loadRun(acceptedRunId, context)).toMatchObject({
      id: acceptedRunId, status: 'queued', thread: 'chat/projection-accepted/index.ttl#thread_accepted', workspace,
      deliveryState: 'accepted', executionDeviceId: scope.deviceId,
    });
    expect(await documentSubjects(session.fetch, acceptedThreadDocument)).toContain(acceptedThread);
    expect(await store.hasLocalRunForThread({ thread_id: acceptedThread }, context)).toBe(true);
    const reader = new PodChatKitStore({});
    const readContext = await reader.createTrustedContext({
      webId: scope.webId, podUrl: scope.podIri, fetch: session.fetch,
    });
    await vi.waitFor(async () => {
      expect(await reader.loadThread({ thread_id: acceptedThread }, readContext))
        .toMatchObject({ workspace, status: { type: 'active' } });
    }, { timeout: 3_000, interval: 100 });
    const writes = vi.spyOn(reader, 'addThreadItem');
    const continuation = await new ChatKitService({ store: reader }).process(JSON.stringify({
      type: 'threads.add_user_message',
      params: {
        thread_id: acceptedThread,
        input: { content: [{ type: 'input_text', text: 'private follow-up from another device' }] },
      },
    }), readContext);
    expect(continuation.type).toBe('streaming');
    if (continuation.type !== 'streaming') throw new Error('Expected a ChatKit event stream');
    let events = '';
    for await (const chunk of continuation.stream()) events += new TextDecoder().decode(chunk);
    expect(events).toContain('local_execution_required');
    expect(writes).not.toHaveBeenCalled();
  } finally {
    database.close();
  }
}

/**
 * Seed an ordinary legacy queued Run surface with no device projection marker.
 *
 * A dedicated Task surface per fixture keeps this document away from the
 * ChatKit projection writers that own the chat date documents.
 */
async function seedLegacyQueuedRun(
  store: PodChatKitStore, context: StoreContext, workspace: string, key: string,
) {
  const surface = `legacy_${key}`;
  const thread = {
    id: `task/${surface}/index.ttl#thread_${surface}`, status: { type: 'active' as const }, workspace,
    created_at: 100, updated_at: 100,
  };
  await store.saveThread(thread, context);
  const threadRef = { thread_id: thread.id };
  const userItem = {
    id: store.generateItemId('user_message', thread, context), thread_id: thread.id,
    type: 'user_message' as const, content: [{ type: 'input_text' as const, text: `legacy prompt ${key}` }], created_at: 101,
  };
  await store.addThreadItem(threadRef, userItem, context);
  const runId = `task/${surface}/2026/11/25/runs.ttl#run_${key}`;
  await store.saveRun({
    id: runId, thread: thread.id, workspace, runner: 'pi:pi', status: 'queued',
    prompt: `legacy prompt ${key}`,
    metadata: { userMessageId: userItem.id }, createdAt: 102, updatedAt: 102,
  }, context);
  return { thread, threadRef, userItem, runId };
}

/** The scheduled start must reread the committed device marker after claiming. */
async function verifyProjectionCommittedAfterClaim(
  store: PodChatKitStore,
  context: StoreContext,
  options: {
    sessionFetch: typeof globalThis.fetch;
    scope: { webId: string; podIri: string };
    runId: string;
    threadRef: ThreadRef;
    metadata: Record<string, unknown>;
  },
): Promise<void> {
  const runIri = resolveDataResource(options.scope.podIri, options.runId);
  const runDb = drizzle({
    fetch: options.sessionFetch, info: { webId: options.scope.webId, isLoggedIn: true },
  }, { podUrl: options.scope.podIri, schema: { runResource } });
  const now = Math.floor(Date.now() / 1000);
  const leaseOwner = crypto.randomUUID();
  const claimed = await store.claimRun({ runId: options.runId, leaseOwner, now, leaseExpiresAt: now + 60 }, context);
  expect(claimed).toMatchObject({ status: 'queued', leaseOwner });
  await runDb.updateByIri(runResource, runIri, { metadata: options.metadata });

  await expect(store.startClaimedRun({ runId: options.runId, leaseOwner, now }, context)).resolves.toBeUndefined();
  const after = await store.loadCommittedRun(options.runId, context);
  expect(after).toMatchObject({
    status: 'queued',
    deliveryState: options.metadata.xpodRunProjection ? 'accepted' : 'pending',
  });
  expect(await store.loadRunSteps(options.runId, context)).toEqual([]);
  const items = await store.loadThreadItems(options.threadRef, undefined, 100, 'asc', context);
  expect(items.data.filter(item => item.type === 'assistant_message')).toEqual([]);
}

async function verifySelectedHandoffReport(fetch: typeof globalThis.fetch, scope: { webId: string; podIri: string }, runId: string, privateBody: string): Promise<void> {
  const reportsDb = () => drizzle({
    fetch, info: { webId: scope.webId, isLoggedIn: true },
  }, { podUrl: scope.podIri, schema: { reportResource, runResource } });
  const draft = { key: crypto.randomUUID(), createdAt: Date.now(), summary: 'Three reviewed items are ready for handoff.' };
  await expect(saveHandoffReport(reportsDb(), scope.podIri, scope.webId, 'https://another.example/run#other', draft)).rejects.toThrow();
  expect(await listHandoffReports(reportsDb(), scope.podIri, runId)).toEqual([]);
  const writer = reportsDb();
  // A write can reach the Pod even though its caller loses the confirmation.
  vi.spyOn(writer, 'findById').mockRejectedValueOnce(new Error('Acknowledgement lost'));
  await expect(saveHandoffReport(writer, scope.podIri, scope.webId, runId, draft)).rejects.toThrow('Acknowledgement lost');
  const saved = await saveHandoffReport(reportsDb(), scope.podIri, scope.webId, runId, draft);
  expect(await listHandoffReports(reportsDb(), scope.podIri, runId)).toEqual([saved]);
  const raw = await fetch(saved.iri.split('#')[0], { headers: { accept: 'text/turtle' } });
  expect(raw.status).toBe(200);
  const turtle = await raw.text();
  expect(turtle).toContain(draft.summary);
  expect(turtle).not.toContain(privateBody);
  await expect(saveHandoffReport(reportsDb(), scope.podIri, scope.webId, runId, { ...draft, summary: 'Changed draft' }))
    .rejects.toThrow('could not be confirmed');
}

async function verifyLostProjection(baseUrl: string, root: string, hasSibling: boolean): Promise<void> {
  const sqlite = getSqliteRuntime();
  const sqlitePath = path.join(root, 'projection.sqlite');
  let db = sqlite.openDatabase(sqlitePath);
  const originPath = path.join(root, 'origin.sqlite');
  let originDb = sqlite.openDatabase(originPath);
  let native: PiDurableHarnessHost | undefined;
  let acpDevice: LocalAcpRunDevice | undefined;
  let deliveryServer: ApiServer | undefined;
  try {
    const account = await setupAccount(baseUrl, 'projection');
    expect(account).toBeTruthy();
    const session = await loginWithClientCredentials(account!);
    const scope = { webId: account!.webId, podIri: account!.podUrl, deviceId: 'fixture-device' };
    const runId = 'task/work/2026/11/25/runs.ttl#run_one';
    const iri = new URL(`.data/${runId}`, scope.podIri).href;
    const documentUrl = iri.slice(0, iri.indexOf('#'));
    const statusPredicate = Run.columns.status.options.predicate!;
    if (hasSibling) {
      const seed = await session.fetch(documentUrl, {
        method: 'PUT', headers: { 'content-type': 'text/turtle' },
        body: '<#peer> <urn:test:keep> "unrelated".\n',
      });
      expect(seed.ok).toBe(true);
      await seed.arrayBuffer();
    } else {
      const missing = await session.fetch(documentUrl);
      expect(missing.status).toBe(404);
      await missing.arrayBuffer();
    }
    const originScope = { ...scope, deviceId: 'fixture-origin' };
    let source = new LocalRunDispatchStore(originDb, originScope);
    const target = new LocalRunDispatchStore(db, scope);
    const request = {
      requestId: 'fixture-first-dispatch', runId, targetDeviceId: scope.deviceId, body: 'local dispatch fixture text',
      projection: {
        thread: new URL('.data/task/work/index.ttl#thread', scope.podIri).href,
        workspace: new URL('work/', scope.podIri).href, runner: 'pi:pi', createdAt: 99,
      },
    };
    deliveryServer = new ApiServer({
      host: '127.0.0.1', port: 0,
      authMiddleware: new AuthMiddleware({
        authenticator: new SolidTokenAuthenticator(),
      }),
    });
    let activeDevice: Pick<LocalPiRunDevice, 'accept' | 'scheduledReceiptForScope'> = target;
    let loadScheduledTask: NonNullable<LocalRunDeliveryHandlerOptions['loadScheduledTask']> = async () => {
      throw new Error('Fixture has not bound a scheduled task');
    };
    const eventPayload = { status: 'fixture event context' };
    let eventReads = 0;
    let historyDevice: LocalPiRunDevice | undefined;
    const chatStore = new PodChatKitStore({});
    const podItemReads = vi.spyOn(chatStore, 'loadThreadItems');
    const podItemWrites = vi.spyOn(chatStore, 'addThreadItem');
    const resolveLocalChat = async (thread: ThreadRef, context: StoreContext) => {
      if (!historyDevice || context.userId !== scope.webId) return undefined;
      return { threadIri: resolveDataResource(scope.podIri, thread.thread_id), scope, device: historyDevice };
    };
    const chatKitService = new ChatKitService({
      store: chatStore,
      localHistory: createLocalPiThreadHistory(resolveLocalChat),
      localTurn: createLocalPiChatTurn(resolveLocalChat),
      localStart: createLocalPiChatStart(async (workspace, context) => {
        if (!historyDevice || context.userId !== scope.webId || workspace !== request.projection.workspace) return undefined;
        return { workspace, runner: request.projection.runner, scope, open: async () => historyDevice };
      }),
    });
    registerChatKitRoutes(deliveryServer, { chatKitService });
    registerChatKitV1Routes(deliveryServer, {
      store: chatStore, loadItemsForThread: (...args) => chatKitService.loadItemsForThread(...args),
    });
    registerLocalRunDeliveryRoute(deliveryServer, {
      podBaseUrlResolver: async (owner, requested) =>
        owner === scope.webId && (!requested || requested === scope.podIri) ? scope.podIri : undefined,
      resolveDevice: async candidate => candidate.deviceId === scope.deviceId ? activeDevice : undefined,
      resolveAcpDevice: async (candidate, type) => candidate.deviceId === scope.deviceId && type === 'claude' ? acpDevice : undefined,
      findScheduledReceipt: async (requestId, trusted) => activeDevice?.scheduledReceiptForScope(requestId, trusted)
        ?? acpDevice?.scheduledReceiptForScope(requestId, trusted),
      loadScheduledTask: (...args) => loadScheduledTask(...args),
      verifyAssignedTask: async (_task, trusted) =>
        trusted.webId === scope.webId && trusted.podIri === scope.podIri && trusted.deviceId === scope.deviceId,
      loadEventPayload: async (reference, trusted) => {
        expect(trusted).toEqual(scope);
        expect(reference.eventId).toBe('fixture-event-instance');
        eventReads += 1;
        return eventPayload;
      },
    });
    await deliveryServer.start();
    const address = deliveryServer.address();
    if (!address || typeof address === 'string') throw new Error('Missing execution device address');
    const deviceUrl = new URL(`http://127.0.0.1:${address.port}/`);
    const send = createLocalRunHttpTransport(deviceUrl, session.fetch);
    const offline = new LocalRunDelivery(source, async () => { throw new Error('Execution device is offline'); });
    const pending = offline.stage(request)!;
    expect(pending).not.toHaveProperty('body');
    expect(await offline.resumePending()).toEqual([scope.deviceId]);
    const originContext = await chatStore.createTrustedContext({
      webId: scope.webId, podUrl: scope.podIri, fetch: session.fetch,
    });
    if (hasSibling) {
      await chatStore.publishPendingLocalRun(pending, originScope, originContext);
      await chatStore.publishPendingLocalRun(pending, originScope, originContext);
      await expect(chatStore.publishPendingLocalRun({ ...pending, requestId: 'wrong-delivery' }, originScope, originContext))
        .rejects.toThrow('belongs to another delivery');
      const pendingRun = await chatStore.loadRun(runId, originContext);
      expect(pendingRun).toMatchObject({
        status: 'queued', deliveryState: 'pending',
        metadata: { xpodRunPendingDelivery: { requestId: pending.requestId, targetDeviceId: scope.deviceId } },
      });
      expect(pendingRun.prompt).toBeUndefined();
      expect(target.receipt(request.requestId)).toBeUndefined();
      await expect(chatStore.claimRun({ runId, leaseOwner: 'legacy-worker', now: 110, leaseExpiresAt: 120 }, originContext))
        .resolves.toBeUndefined();
      expect(await chatStore.loadRunSteps(runId, originContext)).toEqual([]);
    }
    const missed = new LocalRunDelivery(source, () => async (envelope, signal) => {
      await send(envelope, signal);
      throw new Error('Fixture dropped the committed execution-device reply');
    });
    await expect(missed.dispatch(request)).rejects.toThrow('dropped the committed execution-device reply');
    expect(source.pendingTo(scope.deviceId)).toEqual(request);
    originDb.close();
    originDb = sqlite.openDatabase(originPath);
    source = new LocalRunDispatchStore(originDb, originScope);
    expect(await new LocalRunDelivery(source, deviceId => deviceId === scope.deviceId ? send : undefined).resumePending()).toEqual([]);
    const accepted = source.outgoingReceipt(request.requestId)!;
    expect(accepted).toBeDefined();
    expect(target.receipt(request.requestId)).toEqual(accepted);
    expect(source.pendingTo(scope.deviceId)).toBeUndefined();
    db.close();
    db = sqlite.openDatabase(sqlitePath);
    const recoveredTarget = new LocalRunDispatchStore(db, scope);
    const binding = { ...scope, attemptId: accepted.attemptId };
    let outbox = new RunProjectionOutbox(db, binding);
    let puts = 0;
    let creates = 0;
    let dropReply = false;
    let available = true;
    const initializationWrites = hasSibling ? 1 : 0;
    const transport: typeof fetch = async (input, init) => {
      if (!available) throw new Error('Fixture interrupted the Pod transport');
      const response = await session.fetch(input, init);
      if (init?.method === 'PUT' && String(input) === documentUrl && new Headers(init.headers).get('if-none-match') === '*') {
        creates += 1;
      }
      if (init?.method === 'PUT' && String(input) === documentUrl && new Headers(init.headers).has('if-match')) {
        puts += 1;
        if (response.ok && dropReply && puts > initializationWrites) {
          dropReply = false;
          await response.arrayBuffer();
          throw new Error('Fixture dropped the successful Pod response');
        }
      }
      return response;
    };
    const first = new PodChatKitStore({});
    const firstContext = await first.createTrustedContext({ webId: binding.webId, podUrl: binding.podIri, fetch: transport });
    available = false;
    await expect(first.syncNextLocalRunProjection(outbox, recoveredTarget, scope, firstContext))
      .rejects.toThrow('interrupted the Pod transport');
    expect(outbox.cursor()).toBe(0);
    expect(puts).toBe(0);
    expect(creates).toBe(0);
    expect(recoveredTarget.nextUnprojectedRun()).toBe(runId);
    available = true;
    expect(await first.syncNextLocalRunProjection(outbox, recoveredTarget, scope, firstContext)).toBe(true);
    expect(creates).toBe(hasSibling ? 0 : 1);
    expect(puts).toBe(initializationWrites);
    expect(outbox.cursor()).toBe(0);
    expect(recoveredTarget.nextUnprojectedRun()).toBeUndefined();

    await verifySelectedHandoffReport(session.fetch, scope, runId, request.body);

    // The writer starts from an already accepted local delivery and completes
    // the native submission even though Pod synchronization is offline.
    available = false;
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    const model = faux.getModel();
    const options = () => ({ storageDir: path.join(root, 'native'), models, registry: createRegistry() });
    const configureConversation = async (conversation: Conversation) => {
      await conversation.configure({ model: { provider: model.provider, modelId: model.id } }, BACKGROUND_CONTEXT);
    };
    faux.setResponses([fauxAssistantMessage('native result stays on the device')]);
    const writer = await PiDurableHarnessHost.open({
      ...options(),
      localRunDevice: () => ({
        dispatch: recoveredTarget, outbox, configureConversation,
        syncNextProjection: () => first.syncNextLocalRunProjection(outbox, recoveredTarget, scope, firstContext),
      }),
    }, BACKGROUND_CONTEXT);
    native = writer.host;
    expect(writer.localRuns).toBeDefined();
    expect(() => writer.localRuns!.accept({
      ...request,
      requestId: 'fixture-wrong-executor',
      runId: 'task/work/2026/11/25/runs.ttl#run_wrong_executor',
      projection: { ...request.projection, runner: 'acp:claude' },
    }, scope)).toThrow('requires a Pi Run');
    expect(recoveredTarget.receipt('fixture-wrong-executor')).toBeUndefined();
    const conversation = await native.conversationForLocalThread(recoveredTarget.localConversationBinding(accepted));
    const submission = await native.findSubmission(conversation.id, request.requestId);
    expect(submission).toBeDefined();
    expect((await native.waitForSubmission(submission!)).status).toBe('done');
    expect(faux.state.callCount).toBe(1);
    expect(outbox.cursor()).toBe(0);
    await native.close();
    native = undefined;

    db.close();
    db = sqlite.openDatabase(sqlitePath);
    outbox = new RunProjectionOutbox(db, scope);
    const projectionTarget = new LocalRunDispatchStore(db, scope);
    const reopen = await PiDurableHarnessHost.open({
      ...options(),
      localRunDevice: () => ({
        dispatch: projectionTarget, outbox,
        configureConversation: async () => { throw new Error('Unexpected second conversation'); },
        syncNextProjection: () => first.syncNextLocalRunProjection(outbox, projectionTarget, scope, firstContext),
      }),
    }, BACKGROUND_CONTEXT);
    native = reopen.host;
    expect(reopen.localRuns).toBeDefined();
    await expect(reopen.localRuns!.syncProjection()).rejects.toThrow('interrupted the Pod transport');
    expect(projectionTarget.pendingNativeProjections()).toEqual([]);
    expect(faux.state.callCount).toBe(1);

    available = true;
    dropReply = true;
    await expect(reopen.localRuns!.syncProjection())
      .rejects.toThrow('dropped the successful Pod response');
    expect(outbox.cursor()).toBe(0);
    expect(creates).toBe(hasSibling ? 0 : 1);
    expect(puts).toBe(initializationWrites + 1);

    await native.close();
    native = undefined;
    db.close();
    db = sqlite.openDatabase(sqlitePath);
    outbox = new RunProjectionOutbox(db, binding);
    const next = new PodChatKitStore({});
    const nextContext = await next.createTrustedContext({ webId: binding.webId, podUrl: binding.podIri, fetch: transport });
    const nextTarget = new LocalRunDispatchStore(db, scope);
    if (!hasSibling) available = false;
    const recovered = await PiDurableHarnessHost.open({
      ...options(),
      localRunDevice: () => ({
        dispatch: nextTarget, outbox,
        configureConversation: async (conversation, receipt) => {
          if (receipt.requestId === request.requestId) throw new Error('Unexpected replay after Pod read-back');
          await configureConversation(conversation);
        },
        syncNextProjection: () => next.syncNextLocalRunProjection(outbox, nextTarget, scope, nextContext),
      }),
    }, BACKGROUND_CONTEXT);
    native = recovered.host;
    if (hasSibling) {
      await recovered.localRuns!.syncProjection();
      await chatStore.publishPendingLocalRun(pending, originScope, originContext);
      const readback = await chatStore.createTrustedContext({
        webId: scope.webId, podUrl: scope.podIri, fetch: session.fetch,
      });
      expect(await chatStore.loadRun(runId, readback)).toMatchObject({ status: 'completed', deliveryState: 'accepted' });
    } else {
      await expect(recovered.localRuns!.syncProjection()).rejects.toThrow('interrupted the Pod transport');
      expect(outbox.cursor()).toBe(0);
      available = true;
      await vi.waitFor(() => expect(outbox.cursor()).toBeGreaterThan(0), { timeout: 10_000 });
    }
    expect(recovered.localRuns!.accept(request, scope)).toEqual(accepted);
    await recovered.localRuns!.recoverLocal();
    await recovered.localRuns!.syncProjection();
    expect(faux.state.callCount).toBe(1);
    // This database has one scope and no earlier sequences. The live observer
    // may have recorded intermediate states as well as completion. Every
    // confirmed sequence must have exactly one PUT, even after the lost reply.
    expect(outbox.cursor()).toBeGreaterThan(0);
    expect(puts).toBe(initializationWrites + outbox.cursor());
    const readback = await session.fetch(documentUrl, { headers: { accept: 'text/turtle' } });
    expect(readback.ok).toBe(true);
    const persisted = await readback.text();
    expect(persisted).not.toContain(request.body);
    expect(persisted).not.toContain('native result stays on the device');
    const quads = new Parser({ baseIRI: documentUrl }).parse(persisted);
    expect(quads.some(q => q.subject.value === iri && q.predicate.value === Run.columns.thread.options.predicate &&
      q.object.value === request.projection.thread)).toBe(true);
    expect(quads.filter(q => q.subject.value === iri && q.predicate.value === statusPredicate).map(q => q.object.value))
      .toEqual(['completed']);
    if (hasSibling) expect(quads.some(q => q.predicate.value === 'urn:test:keep' && q.object.value === 'unrelated')).toBe(true);

    activeDevice = recovered.localRuns!;
    historyDevice = recovered.localRuns!;
    const threadId = request.projection.thread;
    const transcriptPath = new URL(`/v1/chatkit/threads/${encodeURIComponent(threadId)}/items?limit=1`, deviceUrl);
    const transcriptResponse = await session.fetch(transcriptPath);
    expect(transcriptResponse.status).toBe(200);
    const transcript = await transcriptResponse.json();
    expect(transcript).toMatchObject({
      has_more: true,
      after: expect.any(String),
      data: [{ type: 'user_message', content: [{ type: 'input_text', text: request.body }] }],
    });
    const nextResponse = await session.fetch(new URL('/v1/chatkit', deviceUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'items.list', params: { thread_id: threadId, after: transcript.after, limit: 1 } }),
    });
    expect(nextResponse.status).toBe(200);
    expect(await nextResponse.json()).toMatchObject({
      has_more: false,
      data: [{ type: 'assistant_message', content: [{ type: 'output_text', text: 'native result stays on the device' }] }],
    });
    expect(podItemReads).not.toHaveBeenCalled();
    expect(faux.state.callCount).toBe(1);
    let taskReads = 0;
    loadScheduledTask = async (taskId, trusted) => {
      expect(trusted).toEqual(scope);
      taskReads += 1;
      return next.loadTask(taskId, nextContext);
    };
    const tasks = new TaskService({
      store: next, executeRuns: false,
      bindExecutionDevice: async assignment => assignment.deviceId === scope.deviceId && assignment.authBinding?.webId === scope.webId,
    });
    const deliverScheduled = createScheduledRunHttpTransport(deviceUrl, session.fetch);
    const eventName = 'fixture.event';
    for (const schedule of ['interval', 'event'] as const) {
      const taskBody = `${schedule} input is only in the Task definition and native session`;
      const { task } = await tasks.createTask({
        title: 'Scheduled device acceptance',
        prompt: taskBody,
        workspace: request.projection.workspace,
        ...(schedule === 'event'
          ? { triggerKind: 'event', eventName } as const
          : { triggerKind: 'interval', intervalSeconds: 60, startAt: 200, executionDeviceId: scope.deviceId } as const),
        authBinding: {
          id: 'fixture-task-grant', kind: 'solid-client-credentials', webId: scope.webId,
          clientId: account!.clientId, status: 'active', createdAt: 99,
        },
      }, nextContext);
      faux.setResponses([fauxAssistantMessage('scheduled input completed')]);
      const target = { kind: 'scheduled-task', taskId: task.id, targetDeviceId: scope.deviceId } as const;
      const reference = schedule === 'event'
        ? { ...target, schedule, eventId: 'fixture-event-instance', eventName, scheduledFor: 201, hasPayload: true }
        : { ...target, schedule, scheduledFor: 200 };
      if (reference.schedule === 'interval') {
        const claim = await next.claimScheduledTaskOccurrence({
          taskId: task.id, schedule: reference.schedule, scheduledFor: reference.scheduledFor,
          owner: { kind: 'device', deviceId: scope.deviceId },
        }, nextContext);
        expect(claim.status).toBe('claimed');
      }
      const scheduled = await deliverScheduled(reference);
      expect(await deliverScheduled(reference)).toEqual(scheduled);
      await recovered.localRuns!.recoverLocal();
      const scheduledConversation = await native.conversationForLocalThread(nextTarget.localConversationBinding(scheduled));
      const scheduledSubmission = await native.findSubmission(scheduledConversation.id, scheduled.requestId);
      expect((await native.waitForSubmission(scheduledSubmission!)).status).toBe('done');
      await recovered.localRuns!.recoverLocal();
      await recovered.localRuns!.syncProjection();
      const scheduledItems = await scheduledConversation.entries({ order: 'ascending' }, 20, undefined, BACKGROUND_CONTEXT);
      expect(JSON.stringify(scheduledItems.items)).toContain(taskBody);
      if (schedule === 'event') expect(JSON.stringify(scheduledItems.items)).toContain(eventPayload.status);
      const scheduledProjection = await next.loadRun(scheduled.runId, nextContext);
      expect(scheduledProjection.status).toBe('completed');
      expect(JSON.stringify(scheduledProjection)).not.toContain(taskBody);
      expect(JSON.stringify(scheduledProjection)).not.toContain(eventPayload.status);
    }
    expect(faux.state.callCount).toBe(3);
    expect(taskReads).toBe(2);
    expect(eventReads).toBe(1);

    faux.setResponses([fauxAssistantMessage('continued from ChatKit')]);
    const continueChat = async () => {
      const response = await session.fetch(new URL('/v1/chatkit', deviceUrl), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'threads.add_user_message',
          params: {
            thread_id: threadId,
            input: { request_id: 'fixture-chat-follow-up', content: [{ type: 'input_text', text: 'ChatKit local follow-up' }] },
          },
        }),
      });
      expect(response.status).toBe(200);
      return response.text();
    };
    const followUp = await continueChat();
    expect(followUp).toContain('continued from ChatKit');
    expect(await continueChat()).toEqual(followUp);
    expect(faux.state.callCount).toBe(4);
    expect(podItemWrites).not.toHaveBeenCalled();
    await recovered.localRuns!.syncProjection();

    // The first ChatKit message settles while its Pod is unreachable. Pod
    // recovery publishes the Thread and Run from the accepted local receipt.
    available = false;
    faux.setResponses([fauxAssistantMessage('first local answer')]);
    const startChat = async () => {
      const response = await session.fetch(new URL('/v1/chatkit', deviceUrl), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'threads.create',
          metadata: { privateNote: 'do not persist this note' },
          params: {
            workspace: request.projection.workspace,
            input: { request_id: 'fixture-native-start', content: [{ type: 'input_text', text: 'first private input' }] },
          },
        }),
      });
      expect(response.status).toBe(200);
      return response.text();
    };
    const initialChat = await startChat();
    expect(initialChat).toContain('first local answer');
    const createdThread = JSON.parse(initialChat.split('\n')[0].slice('data: '.length)).thread.id as string;
    expect(createdThread).toMatch(/^chat\/default\/index\.ttl#thread_/);
    const initialRunId = nextTarget.nextUnprojectedRun()!;
    expect(initialRunId).toMatch(/^chat\/default\//);
    const newThreadIri = resolveDataResource(scope.podIri, createdThread);
    const newDocument = newThreadIri.split('#')[0];
    const beforePublication = await session.fetch(newDocument, { headers: { Accept: 'text/turtle' } });
    expect([200, 404]).toContain(beforePublication.status);
    const beforeBody = await beforePublication.text();
    if (beforePublication.ok) {
      const beforeQuads = new Parser({ baseIRI: newDocument }).parse(beforeBody);
      expect(beforeQuads.some(quad => quad.subject.value === newThreadIri)).toBe(false);
    }

    available = true;
    await recovered.localRuns!.syncProjection();
    const published = await next.loadThread({ thread_id: createdThread }, nextContext);
    expect(published).toMatchObject({ workspace: request.projection.workspace, status: { type: 'active' } });
    const raw = await session.fetch(newDocument, { headers: { Accept: 'text/turtle' } });
    expect(raw.status).toBe(200);
    expect(await raw.text()).not.toMatch(/first private input|first local answer|do not persist this note/);
    await next.saveThread({ ...published, title: 'Edited after publication' }, nextContext);
    await next.initializeAcceptedRun(nextTarget, initialRunId, scope, nextContext);
    expect(await startChat()).toEqual(initialChat);
    expect(faux.state.callCount).toBe(5);
    expect(podItemWrites).not.toHaveBeenCalled();
    const freshContext = await next.createTrustedContext({ webId: scope.webId, podUrl: scope.podIri, fetch: transport });
    expect(await next.loadThread({ thread_id: createdThread }, freshContext)).toMatchObject({ title: 'Edited after publication' });

    const oldThread = { id: 'chat/default/index.ttl#fixture-legacy', status: { type: 'active' as const }, created_at: 100, updated_at: 100 };
    await next.saveThread(oldThread, freshContext);
    const oldRef = { thread_id: oldThread.id };
    const selectedId = next.generateItemId('assistant_message', oldThread, freshContext);
    await next.addThreadItem(oldRef, {
      id: selectedId, thread_id: oldThread.id, type: 'assistant_message', status: 'completed', created_at: 101,
      content: [{ type: 'output_text', text: 'selected old Pod answer' }],
    }, freshContext);
    const oldItem = await next.loadItem(oldRef, selectedId, freshContext);
    const privateItemId = next.generateItemId('hidden_context_item', oldThread, freshContext);
    await next.addThreadItem(oldRef, {
      id: privateItemId, thread_id: oldThread.id, type: 'hidden_context_item', created_at: 102,
      context: 'private executor context',
    }, freshContext);
    const readSelected = vi.spyOn(chatStore, 'loadItem').mockImplementation((thread, item, context, purpose) => {
      expect(context.userId).toBe(scope.webId);
      return next.loadItem(thread, item, freshContext, purpose);
    });
    faux.setResponses([fauxAssistantMessage('answer after importing history')]);
    const handoff = async (itemId = selectedId, requestId = 'fixture-import-history') => {
      const response = await session.fetch(new URL('/v1/chatkit', deviceUrl), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'threads.create',
          params: {
            workspace: request.projection.workspace,
            input: { request_id: requestId, content: [{ type: 'input_text', text: 'resume locally' }] },
            handoff: { source_thread_id: oldRef.thread_id, item_ids: [itemId] },
          },
        }),
      });
      expect(response.status).toBe(200);
      return response.text();
    };
    const declined = await handoff(privateItemId, 'fixture-private-context');
    expect(declined).toContain('Select user or assistant text');
    expect(declined).not.toContain('private executor context');
    expect(faux.state.callCount).toBe(5);
    readSelected.mockClear();
    const imported = await handoff();
    expect(imported).toContain('answer after importing history');
    expect(readSelected).toHaveBeenCalledTimes(1);
    readSelected.mockRejectedValue(new Error('The original Thread cannot be opened again'));
    expect(await handoff()).toEqual(imported);
    expect(readSelected).toHaveBeenCalledTimes(1);
    expect(faux.state.callCount).toBe(6);
    expect(await next.loadItem(oldRef, selectedId, freshContext)).toEqual(oldItem);

    // Unbound legacy Run left RUNNING by a lost worker: no delivery marker, no
    // lease and no resumable checkpoint. The expired lease is not evidence the
    // turn stopped, so a repeated callback must not re-capture it and repeat a
    // turn that may already have produced external effects.
    const unconfirmedRunId = 'task/work/2026/11/25/runs.ttl#run_legacy_unconfirmed';
    await next.saveRun({
      id: unconfirmedRunId,
      thread: new URL('.data/task/work/index.ttl#thread', scope.podIri).href,
      workspace: request.projection.workspace,
      runner: request.projection.runner,
      status: 'running',
      createdAt: 100, updatedAt: 100, startedAt: 100,
    }, freshContext);
    const unconfirmedClaim = { runId: unconfirmedRunId, leaseOwner: 'legacy-worker', now: 110, leaseExpiresAt: 120 };
    await expect(next.claimRun(unconfirmedClaim, freshContext)).resolves.toBeUndefined();
    await expect(next.claimRun(unconfirmedClaim, freshContext)).resolves.toBeUndefined();
    const unconfirmed = await next.loadRun(unconfirmedRunId, freshContext);
    expect(unconfirmed).toMatchObject({ status: 'running' });
    expect(unconfirmed.deliveryState).toBeUndefined();
    expect(unconfirmed.executionDeviceId).toBeUndefined();
    expect(unconfirmed.leaseOwner).toBeUndefined();
    expect(unconfirmed.leaseExpiresAt).toBeUndefined();
    expect(await next.loadRunSteps(unconfirmedRunId, freshContext)).toEqual([]);

    // A device projection written after claiming still blocks a scheduled start.
    for (const deliveryState of ['pending', 'accepted'] as const) {
      const key = `after_claim_${deliveryState}`;
      const { runId: afterClaimRunId, threadRef } = await seedLegacyQueuedRun(next, freshContext, request.projection.workspace, key);
      const metadata = deliveryState === 'pending'
        ? { xpodRunPendingDelivery: { requestId: `fixture-${key}`, targetDeviceId: scope.deviceId } }
        : { xpodRunProjection: {
          version: 0, digest: '0'.repeat(64), deviceId: scope.deviceId, attemptId: `attempt-${key}`,
        } };
      await verifyProjectionCommittedAfterClaim(next, freshContext, {
        sessionFetch: session.fetch, scope, runId: afterClaimRunId, threadRef, metadata,
      });
    }

    // The writer publishes its waiting approval through the same authenticated
    // transport. A separate authenticated client resolves that exact resource.
    const approvalRun = {
      ...request,
      requestId: 'fixture-approval-dispatch',
      runId: 'task/work/2026/11/25/runs.ttl#run_approval',
      projection: { ...request.projection, createdAt: Math.floor(Date.now() / 1000) },
    };
    const approvalDispatch = nextTarget.accept(approvalRun, scope);
    await next.initializeAcceptedRun(nextTarget, approvalRun.runId, scope, freshContext);
    // Accepted device-owned Run: the claim predicate refuses it even though it
    // is queued and holds no lease, and refuses again on a repeated callback.
    const acceptedClaim = { runId: approvalRun.runId, leaseOwner: 'legacy-worker', now: 110, leaseExpiresAt: 120 };
    await expect(next.claimRun(acceptedClaim, freshContext)).resolves.toBeUndefined();
    await expect(next.claimRun(acceptedClaim, freshContext)).resolves.toBeUndefined();
    expect(await next.loadRun(approvalRun.runId, freshContext)).toMatchObject({
      status: 'queued', deliveryState: 'accepted', executionDeviceId: scope.deviceId,
    });
    expect(await next.loadRunSteps(approvalRun.runId, freshContext)).toEqual([]);
    const approvalScope = { ...scope, attemptId: approvalDispatch.attemptId };
    const sourceApprovals = next.createRunApprovalSource({ runId: approvalRun.runId, scope: approvalScope }, freshContext);
    const now = Date.now();
    const approval = {
      approvalId: 'fixture-native-approval',
      target: new URL('work/document', scope.podIri).href,
      action: 'urn:fixture:write',
      risk: 'medium' as const,
      description: 'Approve writing the fixture document',
      createdAt: now,
      expiresAt: now + 60_000,
    };
    const signal = new AbortController().signal;
    dropReply = true;
    await expect(sourceApprovals.publishPending(approval, signal)).rejects.toThrow('dropped the successful Pod response');
    await sourceApprovals.publishPending(approval, signal);
    expect(await sourceApprovals.feed.listDecided(approvalScope.attemptId)).toEqual([]);
    const decisionDb = drizzle({
      fetch: session.fetch, info: { webId: scope.webId, isLoggedIn: true },
    }, { podUrl: scope.podIri, schema: { approvalResource } });
    const approvals = await decisionDb.select().from(approvalResource)
      .where(eq(approvalResource.toolCallId, approval.approvalId));
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({ assignedTo: scope.webId, status: 'pending', target: approval.target });
    const approvalIri = decisionDb.resolveRowIri(approvalResource, approvals[0]!);
    await decisionDb.updateByIri(approvalResource, approvalIri, {
      status: 'approved', resolvedAt: new Date(now), decisionBy: scope.webId,
    });
    expect(await sourceApprovals.feed.listDecided(approvalScope.attemptId)).toMatchObject([{
      approvalId: approval.approvalId, attemptId: approvalScope.attemptId, decision: { outcome: 'approved' },
    }]);
    await sourceApprovals.receipts.writeDeliveryReceipt({
      approvalId: approval.approvalId, attemptId: approvalScope.attemptId, status: 'duplicate', at: now,
    });
    expect(await sourceApprovals.feed.listDecided(approvalScope.attemptId)).toEqual([]);
    expect(await next.isProjectedRunCancellationRequested(approvalRun.runId, approvalScope, freshContext)).toBe(false);
    await cancelRun({
      store: next, runId: approvalRun.runId, context: freshContext,
      resourceIri: run => resolveDataResource(scope.podIri, run.id),
    });
    expect(await next.isProjectedRunCancellationRequested(approvalRun.runId, approvalScope, freshContext)).toBe(true);
    expect(await next.isProjectedRunCancellationRequested(approvalRun.runId,
      { ...approvalScope, attemptId: 'someone-elses-attempt' }, freshContext)).toBe(false);

    // A Stop that lands while the device publishes its request leaves nothing for the owner to answer.
    const stoppedRun = { ...approvalRun, requestId: 'fixture-stopped-dispatch', runId: 'task/work/2026/11/25/runs.ttl#run_stopped_approval' };
    const stoppedScope = { ...scope, attemptId: nextTarget.accept(stoppedRun, scope).attemptId };
    await next.initializeAcceptedRun(nextTarget, stoppedRun.runId, scope, freshContext);
    const stoppedApprovals = next.createRunApprovalSource({ runId: stoppedRun.runId, scope: stoppedScope }, freshContext);
    const writeApproval = next.writeTaskApproval.bind(next);
    const stopAfterWrite = vi.spyOn(next, 'writeTaskApproval').mockImplementationOnce(async (...args) => {
      const written = await writeApproval(...args);
      await next.projectRunStatus({ runId: stoppedRun.runId, version: 1, status: 'cancelled', updatedAt: Date.now() / 1000 }, stoppedScope, freshContext);
      return written;
    });
    await stoppedApprovals.publishPending({ ...approval, approvalId: 'fixture-stopped-approval' }, signal);
    await stoppedApprovals.publishPending({ ...approval, approvalId: 'fixture-late-approval' }, signal);
    expect(stopAfterWrite).toHaveBeenCalledOnce();
    stopAfterWrite.mockRestore();
    const requestsNamed = (toolCallId: string) => decisionDb.select().from(approvalResource).where(eq(approvalResource.toolCallId, toolCallId));
    expect(await requestsNamed('fixture-late-approval')).toEqual([]);
    const [ closed ] = await requestsNamed('fixture-stopped-approval');
    expect(closed).toMatchObject({ status: 'cancelled' });
    expect(await drizzle({ fetch: session.fetch, info: { webId: scope.webId, isLoggedIn: true } },
      { podUrl: scope.podIri, schema: { sessionResource } }).findByIri(sessionResource, closed.session!)).toMatchObject({ status: 'completed' });
    expect(await stoppedApprovals.feed.listDecided(stoppedScope.attemptId)).toEqual([]);

    const installedApprovalTarget = new URL('work/installed-runtime-document', scope.podIri).href;
    const gatewayModel = 'fixture-device-model';
    const gatewayBase = 'http://127.0.0.1:3000/v1';
    let modelRequests = 0;
    const open = () => openLocalPiDevice({
      storageRoot: path.join(root, 'installed-pi'),
      scope, pod: next,
      async resolvePodContext() { return freshContext; },
      gateway: {
        canonicalBaseUrl: gatewayBase, runtimeBaseUrl: gatewayBase, modelIds: [gatewayModel], defaultModelId: gatewayModel,
        async resolveInvocation() { return { baseUrl: gatewayBase, apiKey: 'fixture-invocation' }; },
        async fetch(input, init) {
          const gatewayRequest = new Request(input, init);
          expect(gatewayRequest.headers.get('x-xpod-pod-url')).toBe(scope.podIri);
          expect(await gatewayRequest.json()).toMatchObject({ model: gatewayModel, stream: true });
          const parts = ++modelRequests === 1 ? {
            delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'approval-fixture-call', type: 'function',
              function: { name: 'request_approval', arguments: JSON.stringify({
                target: installedApprovalTarget, action: 'urn:fixture:write', risk: 'low', description: 'Approve the fixture action',
              }) } }] },
            reason: 'tool_calls',
          } : { delta: { role: 'assistant', content: 'approval continued on the device' }, reason: 'stop' };
          const chunk = (delta: object, finish_reason: string | null) =>
            `data: ${JSON.stringify({ id: 'device-model', created: 1, model: gatewayModel, choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
          return new Response(chunk(parts.delta, null) + chunk({}, parts.reason) + 'data: [DONE]\n\n',
            { headers: { 'content-type': 'text/event-stream' } });
        },
      },
    }, () => import('../../src/api/runs/PiDurableDeviceModule'));
    const localThread = new URL('.data/chat/default/index.ttl#thread_installed_runtime', scope.podIri).href;
    const firstTurn = {
      thread: localThread, clientRequestId: 'fixture-installed-approval', body: 'request a fixture approval',
      workspace: request.projection.workspace, runner: 'pi:pi',
    };
    let installed = await open();
    try {
      installed!.device.startThread(firstTurn, scope);
      const findApproval = async () => (await decisionDb.select().from(approvalResource))
        .filter(row => row.target === installedApprovalTarget);
      await vi.waitFor(async () => {
        expect(modelRequests).toBe(1);
        await installed!.device.syncProjection();
        await installed!.device.reconcileApprovals();
        expect(await next.listRuns({ thread: localThread }, freshContext))
          .toMatchObject([{ status: 'waiting_input' }]);
        expect(await findApproval()).toHaveLength(1);
      }, { timeout: 10_000 });
      expect(modelRequests).toBe(1);
      await installed!.close();
      installed = undefined;
      const [pending] = await findApproval();
      expect(pending).toMatchObject({ status: 'pending', assignedTo: scope.webId });
      await decisionDb.updateByIri(approvalResource, decisionDb.resolveRowIri(approvalResource, pending!), {
        status: 'approved', resolvedAt: new Date(), decisionBy: scope.webId,
      });
      installed = await open();
      const result = await installed!.device.startThread(firstTurn, scope).read(AbortSignal.timeout(10_000));
      expect(JSON.stringify(result)).toContain('approval continued on the device');
      expect(modelRequests).toBe(2);
    } finally {
      await installed?.close();
    }

    const acpTurn = {
      ...request, requestId: 'fixture-native-acp', runId: 'task/work/2026/11/25/runs.ttl#run_native_acp',
      body: 'fixture-native-acp-private-input',
      projection: { ...request.projection, thread: new URL('.data/task/work/index.ttl#thread_acp', scope.podIri).href, runner: 'acp:claude' },
    };
    const startAcp = vi.fn(async function* (input: RunExecutionInput) {
      yield { type: 'text' as const, text: 'fixture-native-acp-private-output' };
      input.localExecution?.confirmTurnCompleted?.();
    });
    const confirmedAcpStatuses: string[] = [];
    acpDevice = await LocalAcpRunDevice.open({
      storageDir: path.join(root, 'acp'), scope,
      registry: { hasProbedRuntime: type => type === 'claude', start: startAcp },
      resolveContext: async () => freshContext,
      syncNextProjection: (pending, dispatch) => next.syncNextLocalRunProjection({
        syncNext: apply => pending.syncNext(async projection => {
          const confirmation = await apply(projection);
          confirmedAcpStatuses.push(projection.status);
          return confirmation;
        }),
      }, dispatch, scope, freshContext),
    });
    const acpDocument = new URL(`.data/${acpTurn.runId.split('#')[0]}`, scope.podIri);
    if (!hasSibling) available = false;
    const acpReceipt = await new LocalRunDelivery(source, deviceId => deviceId === scope.deviceId ? send : undefined).dispatch(acpTurn);
    expect(acpReceipt).toMatchObject({ runId: acpTurn.runId, targetDeviceId: scope.deviceId });
    if (!hasSibling) {
      // The device cannot reach the Cloud data plane, while the origin can
      // still read independently and see that no Run has been published yet.
      await vi.waitFor(() => expect(startAcp).toHaveBeenCalledOnce(), { timeout: 5_000 });
      expect(confirmedAcpStatuses).toEqual([]);
      const before = await session.fetch(acpDocument, { headers: { Accept: 'text/turtle' } });
      expect(before.status).toBe(200);
      const acpRunIri = resolveDataResource(scope.podIri, acpTurn.runId);
      const beforeQuads = new Parser({ baseIRI: acpDocument.href }).parse(await before.text());
      expect(beforeQuads.some(quad => quad.subject.value === acpRunIri)).toBe(false);
      expect(await send(acpTurn)).toEqual(acpReceipt);
      available = true;
    }
    await vi.waitFor(() => expect(confirmedAcpStatuses).toEqual(['running', 'completed']), { timeout: 8_000 });
    const acpReadContext = await next.createTrustedContext({ webId: scope.webId, podUrl: scope.podIri, fetch: transport });
    expect(await next.loadRun(acpTurn.runId, acpReadContext)).toMatchObject({ status: 'completed', runner: 'acp:claude' });
    expect(startAcp).toHaveBeenCalledOnce();
    expect(startAcp).toHaveBeenCalledWith(expect.objectContaining({ prompt: acpTurn.body, conversation: [] }));
    const publishedAcp = await session.fetch(acpDocument, { headers: { Accept: 'text/turtle' } });
    expect(publishedAcp.status).toBe(200);
    expect(await publishedAcp.text()).not.toMatch(/fixture-native-acp-private-(?:input|output)/u);

    const nativeScheduledBody = 'native scheduled input stays out of the Run document';
    const { task: nativeTask } = await tasks.createTask({
      title: 'Native scheduled acceptance', prompt: nativeScheduledBody, runner: 'acp:claude',
      workspace: acpTurn.projection.workspace, triggerKind: 'interval', intervalSeconds: 60, startAt: 300,
      executionDeviceId: scope.deviceId,
      authBinding: {
        id: 'fixture-task-grant', kind: 'solid-client-credentials', webId: scope.webId,
        clientId: account!.clientId, status: 'active', createdAt: 99,
      },
    }, freshContext);
    const nativeReference = {
      kind: 'scheduled-task', taskId: nativeTask.id, targetDeviceId: scope.deviceId, schedule: 'interval', scheduledFor: 300,
    } as const;
    expect(await next.claimScheduledTaskOccurrence({
      taskId: nativeTask.id, schedule: nativeReference.schedule, scheduledFor: nativeReference.scheduledFor,
      owner: { kind: 'device', deviceId: scope.deviceId },
    }, freshContext)).toMatchObject({ status: 'claimed' });
    const scheduledNative = await deliverScheduled(nativeReference);
    expect(await deliverScheduled(nativeReference)).toEqual(scheduledNative);
    await vi.waitFor(() => expect(confirmedAcpStatuses).toEqual(['running', 'completed', 'running', 'completed']), { timeout: 8_000 });
    expect(startAcp).toHaveBeenCalledTimes(2);
    expect(startAcp).toHaveBeenLastCalledWith(expect.objectContaining({ prompt: nativeScheduledBody, runId: scheduledNative.runId }));
    const nativeDocument = new URL(`.data/${scheduledNative.runId.split('#')[0]}`, scope.podIri);
    const nativeReadback = await session.fetch(nativeDocument, { headers: { Accept: 'text/turtle' } });
    expect(nativeReadback.status).toBe(200);
    const nativeTurtle = await nativeReadback.text();
    expect(nativeTurtle).toContain('completed');
    expect(nativeTurtle).not.toContain(nativeScheduledBody);
  } finally {
    try {
      try { await acpDevice?.close(); } finally { await native?.close(); }
    } finally {
      try {
        await deliveryServer?.stop();
      } finally {
        db.close();
        originDb.close();
      }
    }
  }
}

it('recovers an acknowledged status and cursor through an authenticated Local Pod', async () => {
  const root = await testRoot();
  const stack = new XpodTestStack();
  try {
    await stack.start('local', {
      runtimeRoot: root, rdfIndexPath: path.join(root, 'index.sqlite'), transport: 'port', logLevel: 'warn',
    });
    await verifyProjectionPublicationOrder(stack.baseUrl, root);
    await verifyLostProjection(stack.baseUrl, root, true);
  } finally {
    try {
      await stack.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
}, 65_000);

const cloudPort = process.env.CLOUD_PORT;
it.runIf(Boolean(cloudPort) && process.env.XPOD_RUN_INTEGRATION_TESTS === 'true')(
  'recovers an acknowledged status after a disconnect through an authenticated Cloud Pod',
  async () => {
    const root = await testRoot();
    try {
      await verifyProjectionPublicationOrder(`http://localhost:${cloudPort}/`, root);
      await verifyLostProjection(`http://localhost:${cloudPort}/`, root, false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  65_000,
);
