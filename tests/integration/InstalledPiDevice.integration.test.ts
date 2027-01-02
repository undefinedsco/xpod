import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { runResource, threadRepository } from '@undefineds.co/models';
import { expect, it, vi } from 'vitest';
import { resolveDataResource } from '../../src/api/runs/store';
import { listenOnUnreservedPort } from '../../src/runtime/port-reservations';
import { reserveNonEphemeralPortBlock, type ReservedPortBlock } from '../helpers/nonEphemeralPorts';
import { XpodTestStack } from '../helpers/XpodTestStack';
import { loginWithClientCredentials, setupAccount } from './helpers/solidAccount';

it('starts explicit and omitted-device Pi Agents through the installed API and preserves ordinary Pod chat', async () => {
  const fixtures = path.resolve('.test-data', 'pi-installed');
  await mkdir(fixtures, { recursive: true });
  const root = await mkdtemp(path.join(fixtures, 'runtime-'));
  const deviceId = 'pi-device-fixture';
  let modelRequests = 0;
  let lastModelMessages: { content: unknown }[] = [];
  let heldClosed = false;
  const upstream = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        object: 'list', data: [{ id: 'gpt-4o-mini', object: 'model' }],
      }));
      return;
    }
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions' ||
        req.headers.authorization !== 'Bearer fixture-provider-key') {
      res.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      modelRequests += 1;
      const { messages } = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { messages: { content: unknown }[] };
      lastModelMessages = messages;
      if (JSON.stringify(messages.at(-1)?.content)?.includes('wait for a stop')) {
        res.on('close', () => { heldClosed = true; });
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ id: 'held', object: 'chat.completion.chunk', model: 'gpt-4o-mini',
          choices: [{ index: 0, delta: { content: 'still running' }, finish_reason: null }] })}\n\n`);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        id: 'fixture', object: 'chat.completion', model: 'gpt-4o-mini',
        choices: [{ index: 0, message: { role: 'assistant', content: `native answer ${modelRequests}` }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
      }));
    });
    req.resume();
  });
  const stack = new XpodTestStack();
  let reservedBlock: ReservedPortBlock | undefined;
  try {
    const upstreamPort = await listenOnUnreservedPort(upstream, '127.0.0.1');
    const provider = `http://127.0.0.1:${upstreamPort}`;
    reservedBlock = await reserveNonEphemeralPortBlock(
      `InstalledPiDevice-${randomUUID()}`,
      [0, 1, 2],
      'preserve gateway origin across restart',
    );
    const [gatewayPort, cssPort, apiPort] = reservedBlock.ports;
    const pinnedPorts = { gatewayPort, cssPort, apiPort };
    const launch = (extra: { baseUrl?: string } = {}) =>
      stack.start('local', {
        runtimeRoot: root, transport: 'port', apiOpen: false, logLevel: 'warn',
        env: {
          XPOD_NODE_ID: deviceId,
          DEFAULT_API_BASE: `${provider}/v1`,
          DEFAULT_API_KEY: 'fixture-provider-key',
          DEFAULT_MODEL: 'gpt-4o-mini',
        },
        ...pinnedPorts,
        ...extra,
      });
    await launch();
    const firstOrigin = stack.baseUrl;
    const owner = await setupAccount(firstOrigin, 'device');
    expect(owner).toBeTruthy();
    const session = await loginWithClientCredentials(owner!);
    const wrapper = `sk-${Buffer.from(`${owner!.clientId}:${owner!.clientSecret}`).toString('base64')}`;
    const send = (route: string, method: string, payload?: object) => stack.runtimeFetch(new URL(route, stack.baseUrl), {
      method,
      headers: { authorization: `Bearer ${wrapper}`, 'content-type': 'application/json', 'x-xpod-pod-url': owner!.podUrl },
      body: payload && JSON.stringify(payload),
    });
    const post = (route: string, payload: object) => send(route, 'POST', payload);
    const catalogue = async () => (await send('/api/tasks/execution', 'GET')).json();
    const threads = async () => await (await send('/v1/chatkit/threads?limit=50', 'GET')).json() as {
      data: { id: string }[];
    };
    const input = { request_id: 'fixture-turn', content: [{ type: 'input_text', text: 'hello local device' }] };
    const create = (target: string) => post('/v1/chatkit', {
      type: 'threads.create',
      params: { execution_device_id: target, input, workspace: owner!.podUrl },
    });
    const declared = (requestId: string, text: string, target?: string) => post('/v1/chatkit', {
      type: 'threads.create',
      metadata: { runtime: { runner: { type: 'pi', protocol: 'pi' } } },
      params: {
        ...(target === undefined ? {} : { execution_device_id: target }),
        input: { request_id: requestId, content: [{ type: 'input_text', text }] },
        workspace: owner!.podUrl,
      },
    });
    const ungranted = await create(deviceId);
    expect(await ungranted.text()).toContain('selected execution device is unavailable');
    const unproven = await declared('fixture-unproven-default', 'must stay private without a grant');
    expect(await unproven.text()).toContain('explicitly selected verified execution device');
    expect(await catalogue()).toEqual({});
    expect(await threads()).toMatchObject({ data: [] });
    expect(modelRequests).toBe(0);
    const malformed = await post('/v1/chatkit', {
      type: 'threads.create',
      metadata: { runtime: false },
      params: {
        workspace: owner!.podUrl,
        input: { request_id: 'fixture-malformed-runtime', content: [{ type: 'input_text', text: 'invalid runtime' }] },
      },
    });
    expect(await malformed.text()).toContain('Invalid thread.metadata.runtime');
    expect(await threads()).toMatchObject({ data: [] });
    expect(modelRequests).toBe(0);

    // Ordinary non-Agent chat keeps the historical Pod body path. It saves the
    // Thread and message, then reports that this host has no direct model
    // fallback. That established Thread is still readable and continuable.
    const ordinary = await post('/v1/chatkit', {
      type: 'threads.create',
      params: { workspace: owner!.podUrl, input: { request_id: 'fixture-ordinary-chat',
        content: [{ type: 'input_text', text: 'ordinary Pod chat' }] } },
    });
    const ordinaryText = await ordinary.text();
    expect(ordinaryText).toContain('thread.created');
    expect(ordinaryText).toContain('runtime_required');
    expect(modelRequests).toBe(0);
    const ordinaryThread = (await threads()).data.find(entry => entry.id.length > 0);
    expect(ordinaryThread).toBeTruthy();
    const legacyContinuation = await post('/v1/chatkit', {
      type: 'threads.add_user_message',
      params: { thread_id: ordinaryThread!.id, input: { request_id: 'fixture-legacy-continuation',
        content: [{ type: 'input_text', text: 'established legacy follow-up' }] } },
    });
    const legacyContinuationText = await legacyContinuation.text();
    expect(legacyContinuationText).toContain('thread.item.added');
    expect(legacyContinuationText).toContain('established legacy follow-up');
    expect(legacyContinuationText).toContain('runtime_required');
    const legacyItem = legacyContinuationText.split('\n')
      .filter(line => line.startsWith('data: {'))
      .map(line => JSON.parse(line.slice(6)))
      .find(event => event.type === 'thread.item.added' && event.item?.type === 'user_message')?.item;
    expect(typeof legacyItem?.id).toBe('string');
    const legacyRead = await session.fetch(resolveDataResource(owner!.podUrl, legacyItem.id).split('#')[0]!,
      { headers: { accept: 'text/turtle' } });
    expect(legacyRead.status).toBe(200);
    expect(await legacyRead.text()).toContain('established legacy follow-up');
    expect(modelRequests).toBe(0);

    // Established Thread history must read under the relative id the API returns,
    // not only its absolute resource IRI: both addresses are the same Thread and
    // the relative one is what a client stores from thread.created.
    const establishedHistory = async (threadReference: string): Promise<unknown[]> => {
      const read = await send(`/v1/chatkit/threads/${encodeURIComponent(threadReference)}/items`, 'GET');
      expect(read.status).toBe(200);
      const page = await read.json() as { data: unknown[] };
      const listed = await post('/v1/chatkit', {
        type: 'items.list',
        params: { thread_id: threadReference, limit: 50 },
      });
      expect(await listed.text()).toContain('established legacy follow-up');
      return page.data;
    };
    expect((await establishedHistory(ordinaryThread!.id)).length).toBeGreaterThan(0);
    const absoluteThread = resolveDataResource(owner!.podUrl, ordinaryThread!.id);
    expect((await establishedHistory(absoluteThread)).length).toBeGreaterThan(0);
    expect(modelRequests).toBe(0);

    const granted = await post('/api/ai/task-credentials', { apiKey: wrapper });
    expect(granted.status).toBe(201);
    const { credential } = await granted.json() as { credential: { credentialRef: string } };
    expect(await catalogue()).toEqual({ execution: { deviceId, piWorkspace: owner!.podUrl, continuesPi: true, acceptsManagedSchedules: true, executors: [] } });
    const visible = await send('/v1/models', 'GET');
    expect(visible.status).toBe(200);
    expect(await visible.json()).toMatchObject({ data: expect.arrayContaining([expect.objectContaining({
      id: expect.stringMatching(/gpt-4o-mini$/u),
    })]) });
    const foreign = await post('/v1/runs/dispatch', {
      targetDeviceId: deviceId, projection: { thread: 'https://other.invalid/chat/#thread', workspace: owner!.podUrl },
    });
    expect(foreign.status).toBe(400);
    await foreign.arrayBuffer();
    const wrong = await create('another-device');
    expect(await wrong.text()).toContain('selected execution device is unavailable');
    const wrongDeclared = await declared('fixture-wrong-device', 'wrong device input', 'another-device');
    expect(await wrongDeclared.text()).toContain('selected execution device is unavailable');
    expect((await threads()).data.map(entry => entry.id)).toEqual([ordinaryThread!.id]);
    expect(modelRequests).toBe(0);
    const turn = await create(deviceId);
    expect(turn.status).toBe(200);
    const transcript = await turn.text();
    expect(transcript).toContain('native answer 1');
    const events = transcript.split('\n')
      .filter(line => line.startsWith('data: {'))
      .map(line => JSON.parse(line.slice(6)));
    const threadId = events.find(event => event.type === 'thread.created')?.thread?.id;
    expect(typeof threadId).toBe('string');
    expect(modelRequests).toBe(1);

    // A declared Pi Agent that omits the device takes the same exact installed
    // device only because the existing account/Pod task grant proves it.
    const omittedMarker = 'omitted default private input';
    const omittedInput = { request_id: 'fixture-omitted-default',
      content: [{ type: 'input_text', text: omittedMarker }] };
    const omitted = await declared(omittedInput.request_id, omittedMarker);
    const omittedTranscript = await omitted.text();
    expect(omittedTranscript).toContain('native answer 2');
    const omittedEvents = omittedTranscript.split('\n')
      .filter(line => line.startsWith('data: {'))
      .map(line => JSON.parse(line.slice(6)));
    const omittedThread = omittedEvents.find(event => event.type === 'thread.created')?.thread?.id;
    expect(typeof omittedThread).toBe('string');
    expect(modelRequests).toBe(2);
    const omittedUserItem = omittedEvents.find(event =>
      event.type === 'thread.item.added' && event.item?.type === 'user_message')?.item;
    expect(typeof omittedUserItem?.id).toBe('string');

    const ownPodExcludes = async (thread: string, marker: string): Promise<void> => {
      const documentUrl = resolveDataResource(owner!.podUrl, thread).split('#')[0]!;
      await vi.waitFor(async () => {
        const response = await session.fetch(documentUrl, { headers: { accept: 'text/turtle' } });
        const body = await response.text();
        expect(response.status).toBe(200);
        expect(body).not.toContain(marker);
      }, { timeout: 8_000 });
    };
    await ownPodExcludes(threadId, 'hello local device');
    await ownPodExcludes(omittedThread, omittedMarker);
    // The private input lives only in the native conversation, not at a Pod
    // message resource addressed by its displayed item id.
    const nativeItem = await session.fetch(resolveDataResource(owner!.podUrl, omittedUserItem.id).split('#')[0]!);
    expect(nativeItem.status).toBe(404);
    await nativeItem.arrayBuffer();

    // The verified device belongs to this owner/Pod. A declared default request
    // naming another Pod must refuse without enrolling or writing either Pod.
    // Wait for both already-accepted threads to reach the Pod so their
    // asynchronous projections cannot be mistaken for writes by the refusal.
    const beforeForeign = [ordinaryThread!.id, threadId, omittedThread].sort();
    await vi.waitFor(async () => {
      expect((await threads()).data.map(entry => entry.id).sort()).toEqual(beforeForeign);
    }, { timeout: 12_000 });
    const foreignWorkspace = await post('/v1/chatkit', {
      type: 'threads.create',
      metadata: { runtime: { runner: { type: 'pi', protocol: 'pi' } } },
      params: {
        workspace: new URL('/another-pod/', stack.baseUrl).href,
        input: { request_id: 'fixture-foreign-workspace',
          content: [{ type: 'input_text', text: 'foreign workspace input' }] },
      },
    });
    expect(await foreignWorkspace.text()).toContain('Workspace must belong to the selected execution Pod');
    expect((await threads()).data.map(entry => entry.id).sort()).toEqual(beforeForeign);
    expect(beforeForeign).toContain(ordinaryThread!.id);
    expect(modelRequests).toBe(2);

    await stack.stop();
    await launch({ baseUrl: firstOrigin });
    const replay = await create(deviceId);
    expect(await replay.text()).toContain('native answer 1');
    expect(modelRequests).toBe(2);
    const omittedReplay = await declared(omittedInput.request_id, omittedMarker);
    expect(await omittedReplay.text()).toEqual(omittedTranscript);
    expect(modelRequests).toBe(2);
    const next = await post('/v1/chatkit', {
      type: 'threads.add_user_message',
      params: { thread_id: threadId, input: { ...input, request_id: 'fixture-next' } },
    });
    expect(await next.text()).toContain('native answer 3');
    expect(modelRequests).toBe(3);
    const threadRunsUrl = `/v1/runs?thread=${encodeURIComponent(threadId)}`;
    // The response can finish before its Pod projection catches up. Establish
    // the previous Run is terminal before using the running list to select Stop.
    await vi.waitFor(async () => {
      const previous = await send(`${threadRunsUrl}&status=completed`, 'GET');
      const { runs } = await previous.json() as { runs: { id: string }[] };
      expect(runs).toHaveLength(2);
    }, { timeout: 5_000 });

    const held = post('/v1/chatkit', {
      type: 'threads.add_user_message',
      params: { thread_id: threadId, input: {
        ...input, request_id: 'fixture-held', content: [{ type: 'input_text', text: 'wait for a stop' }],
      } },
    });
    const runningUrl = `${threadRunsUrl}&status=running`;
    let heldRun: { id: string; createdAt: number } | undefined;
    await vi.waitFor(async () => {
      expect(modelRequests).toBe(4);
      const current = await send(runningUrl, 'GET');
      const { runs } = await current.json() as { runs: { id: string; createdAt: number }[] };
      expect(runs).toHaveLength(1);
      [heldRun] = runs;
    }, { timeout: 5_000 });
    const runUrl = `/v1/runs/${encodeURIComponent(heldRun!.id)}`;
    const stop = await post(`${runUrl}/cancel`, {});
    expect(stop.status).toBe(200);
    expect(await stop.json()).toMatchObject({ run: { cancelRequestedAt: expect.any(Number) } });
    await vi.waitFor(() => expect(heldClosed).toBe(true), { timeout: 8_000 });
    expect(await (await held).text()).toContain('The local turn ended without an answer');
    await vi.waitFor(async () => {
      const stopped = await send(runUrl, 'GET');
      expect(await stopped.json()).toMatchObject({ run: { status: 'cancelled', createdAt: heldRun!.createdAt } });
    }, { timeout: 5_000 });

    const requestId = 'browser-pi-fixture';
    const createdAt = Math.floor(Date.now() / 1000);
    const thread = threadRepository.iriForChat(owner!.podUrl, 'default', `thread_${requestId}`);
    const runId = runResource.buildId({ id: `run_${requestId}`, thread, createdAt: new Date(createdAt * 1000) });
    const dispatch = {
      requestId, runId, targetDeviceId: deviceId, body: 'browser-only Pi input',
      projection: { runner: 'pi:pi', workspace: owner!.podUrl, thread, createdAt, createThread: true },
    };
    const first = await post('/v1/runs/dispatch', dispatch);
    expect(first.status).toBe(200);
    const receipt = await first.json();
    expect(receipt).toMatchObject({ requestId, runId, targetDeviceId: deviceId });
    expect(await (await post('/v1/runs/dispatch', dispatch)).json()).toEqual(receipt);
    await vi.waitFor(async () => {
      const response = await send(`/v1/runs/${encodeURIComponent(runId)}`, 'GET');
      expect(response.status).toBe(200);
      const projection = await response.text();
      expect(JSON.parse(projection)).toMatchObject({ run: { status: 'completed', runner: 'pi:pi' } });
      expect(projection).not.toContain(dispatch.body);
    }, { timeout: 8_000 });

    const continuationPath = `/v1/runs/${encodeURIComponent(runId)}/continuation`;
    const source = await send(continuationPath, 'GET');
    expect(source.status).toBe(200);
    expect(source.headers.get('cache-control')).toBe('no-store');
    expect(await source.json()).toEqual({ continuation: {
      runId, targetDeviceId: deviceId,
      projection: { thread, workspace: owner!.podUrl, runner: 'pi:pi' },
    } });
    const wrongPod = await stack.runtimeFetch(new URL(continuationPath, stack.baseUrl), {
      headers: { authorization: `Bearer ${wrapper}`, 'X-Xpod-Pod-Url': new URL('/another-pod/', stack.baseUrl).href },
    });
    expect(wrongPod.status).toBe(403);
    await wrongPod.arrayBuffer();

    const nextRequest = 'browser-pi-continuation-fixture';
    const nextRun = runResource.buildId({ id: `run_${nextRequest}`, thread, createdAt: new Date(createdAt * 1000) });
    const continuation = {
      requestId: nextRequest, runId: nextRun, targetDeviceId: deviceId, body: 'next turn only',
      projection: { runner: 'pi:pi', workspace: owner!.podUrl, thread, createdAt, continueFrom: runId },
    };
    const missing = await post('/v1/runs/dispatch', {
      ...continuation, projection: { ...continuation.projection, continueFrom: nextRun },
    });
    expect(missing.status).toBe(409);
    await missing.arrayBuffer();
    const accepted = await post('/v1/runs/dispatch', continuation);
    expect(accepted.status).toBe(200);
    await accepted.arrayBuffer();
    await vi.waitFor(async () => {
      const response = await send(`/v1/runs/${encodeURIComponent(nextRun)}`, 'GET');
      const projection = await response.text();
      expect(response.status).toBe(200);
      expect(JSON.parse(projection)).toMatchObject({ run: { status: 'completed', runner: 'pi:pi' } });
      expect(projection).not.toContain(continuation.body);
    }, { timeout: 8_000 });
    expect(JSON.stringify(lastModelMessages)).toContain(dispatch.body);
    expect(JSON.stringify(lastModelMessages.at(-1))).toContain(continuation.body);

    const revoked = await send(`/api/ai/task-credentials/${credential.credentialRef}`, 'DELETE');
    expect(revoked.status).toBe(200);
    await revoked.arrayBuffer();
    expect(await catalogue()).toEqual({});
    const beforeRevokedDefault = (await threads()).data.length;
    const revokedDefault = await declared('fixture-revoked-default', 'must not fall back after revocation');
    expect(await revokedDefault.text()).toContain('explicitly selected verified execution device');
    expect((await threads()).data.length).toBe(beforeRevokedDefault);
    expect(modelRequests).toBe(6);
    const refused = await post('/v1/chatkit', {
      type: 'threads.add_user_message',
      params: { thread_id: threadId, input: { ...input, request_id: 'fixture-revoked' } },
    });
    expect(await refused.text()).toContain('local_execution_required');
    expect(modelRequests).toBe(6);
  } finally {
    try {
      await stack.stop();
    } finally {
      upstream.closeAllConnections();
      if (upstream.listening) await new Promise<void>(resolve => upstream.close(() => resolve()));
      reservedBlock?.release();
      await rm(root, { recursive: true, force: true });
    }
  }
}, 120_000);
