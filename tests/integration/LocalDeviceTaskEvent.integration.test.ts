import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { drizzle, type SolidDatabase } from '@undefineds.co/drizzle-solid';
import { aiModelResource, aiProviderResource, credentialResource, runResource } from '@undefineds.co/models';
import { expect, it, vi } from 'vitest';
import { scheduledLocalRunIdentity } from '../../src/api/runs/ScheduledLocalRun';
import { resolveDataResource } from '../../src/api/runs/store';
import { createXpodAiConnectionsPodStore } from '../../ui/src/extensions/XpodAiConnectionsPodStore';
import { XpodTestStack } from '../helpers/XpodTestStack';
import { loginWithClientCredentials, setupAccount } from './helpers/solidAccount';

it('accepts a local DPoP task event using the verified device grant', async () => {
  const parent = path.resolve('.test-data/local-device-task-event');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(path.join(parent, 'fixture-'));
  const deviceId = 'fixture-local-event-device';
  const model = 'fixture-event-model';
  const sentinel = 'local device event payload fixture';
  const modelInputs: string[] = [];
  const upstream = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      response.writeHead(404).end();
      return;
    }
    const parts: Buffer[] = [];
    for await (const part of request) parts.push(Buffer.from(part));
    modelInputs.push(Buffer.concat(parts).toString('utf8'));
    const chunk = (delta: object, finish_reason: string | null) => 'data: ' + JSON.stringify({
      id: 'local-event', object: 'chat.completion.chunk', model, created: 1,
      choices: [{ index: 0, delta, finish_reason }],
    }) + '\n\n';
    response.writeHead(200, { 'content-type': 'text/event-stream' })
      .end(chunk({ role: 'assistant', content: 'event completed' }, null) + chunk({}, 'stop') + 'data: [DONE]\n\n');
  });
  const stack = new XpodTestStack();
  let session: Awaited<ReturnType<typeof loginWithClientCredentials>> | undefined;
  try {
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    const address = upstream.address();
    if (!address || typeof address === 'string') throw new Error('Fixture model listener was unavailable');
    const origin = `http://127.0.0.1:${address.port}`;
    await stack.start('local', { runtimeRoot: root, transport: 'port', apiOpen: false, logLevel: 'warn', env: {
      XPOD_NODE_ID: deviceId,
      XPOD_INNGEST_ENABLED: 'false',
      XPOD_QLEVER_LOCAL_RUNTIME_COMMAND: process.env.XPOD_QLEVER_LOCAL_RUNTIME_COMMAND,
      XPOD_ACCEPTANCE_PROVIDER_ORIGIN: origin,
    } });
    const owner = await setupAccount(stack.baseUrl, 'local-event');
    if (!owner) throw new Error('Fixture Pod was unavailable');
    session = await loginWithClientCredentials(owner);
    const database = drizzle(session, { podUrl: owner.podUrl, schema: {
      aiModel: aiModelResource, aiProvider: aiProviderResource, credential: credentialResource,
    }, autoConnect: false, resourcePreparation: 'off' }) as unknown as SolidDatabase;
    const connections = createXpodAiConnectionsPodStore({ database, podUrl: owner.podUrl,
      authenticatedFetch: session.fetch, webId: owner.webId });
    const credential = await connections.createApiKeyCredential!('custom', {
      label: 'Event fixture', offeringId: 'openai-compatible', apiKey: 'event-fixture',
      baseUrl: origin + '/v1',
    });
    if (!credential || typeof credential !== 'object' || !('id' in credential) || typeof credential.id !== 'string') {
      throw new Error('Fixture provider could not be saved');
    }
    await connections.markCredentialHealth!('custom', credential.id, 'healthy', 1);
    await connections.saveDiscoveredModels!('custom', credential.id, [{ id: model }]);
    await connections.saveModelSelection!('custom', [{ id: model, resourceId: 'custom.ttl#' + model }], credential.id);

    const headers = { 'content-type': 'application/json', 'x-xpod-pod-url': owner.podUrl };
    const key = 'sk-' + Buffer.from(owner.clientId + ':' + owner.clientSecret).toString('base64');
    const grant = await fetch(new URL('/api/ai/task-credentials', stack.baseUrl), {
      method: 'POST', headers: { ...headers, authorization: 'Bearer ' + key }, body: JSON.stringify({ apiKey: key }),
    });
    expect(grant.status).toBe(201);
    await grant.body?.cancel();
    const post = (route: string, payload: object) => session!.fetch(new URL(route, stack.baseUrl).href, {
      method: 'POST', headers, body: JSON.stringify(payload),
    });
    const eventName = 'fixture.local.event';
    const created = await post('/api/tasks', {
      kind: 'event', eventName, deviceId, runner: 'pi:pi', workspace: owner.podUrl, prompt: 'Handle fixture event',
    });
    const taskBody = await created.json() as { task?: { id: string }; error?: string };
    expect(created.status, taskBody.error).toBe(200);
    if (!taskBody.task) throw new Error('Fixture Task was not created');
    const input = { requestId: 'local-event-once', occurredAt: Math.floor(Date.now() / 1000), eventName,
      payload: { value: sentinel } };
    const send = () => post('/api/tasks/events', input);
    const response = await send();
    expect(response.status).toBe(200);
    const receipt = await response.json();
    expect(receipt).toMatchObject({ delivery: 'accepted', event: { id: input.requestId, sourceDeviceId: deviceId } });
    expect(JSON.stringify(receipt)).not.toContain(sentinel);
    const { runId } = scheduledLocalRunIdentity({ kind: 'scheduled-task', schedule: 'event', taskId: taskBody.task.id,
      eventId: input.requestId, eventName, scheduledFor: input.occurredAt, targetDeviceId: deviceId, hasPayload: true });
    const runIri = resolveDataResource(owner.podUrl, runId);
    await vi.waitFor(async () => {
      const reader = drizzle(session!, { podUrl: owner.podUrl, schema: { run: runResource },
        autoConnect: false, resourcePreparation: 'off' });
      const run = await reader.findByIri(runResource, runIri);
      expect(run).toMatchObject({ runner: 'pi:pi', status: 'completed' });
      expect(JSON.stringify(run)).not.toContain(sentinel);
    }, { timeout: 10_000 });
    expect(await (await send()).json()).toEqual(receipt);
    const conflict = await post('/api/tasks/events', { ...input, payload: { value: 'different fixture payload' } });
    expect(conflict.status).toBe(400);
    await conflict.body?.cancel();
    expect(modelInputs).toHaveLength(1);
    expect(modelInputs[0]).toContain(sentinel);
  } finally {
    await session?.logout();
    await stack.stop();
    upstream.closeAllConnections();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
}, 45_000);
