import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { ApiServer } from '../../../src/api/ApiServer';
import { registerLocalRunDeliveryRoute, type LocalRunDeliveryHandlerOptions } from '../../../src/api/handlers/LocalRunDeliveryHandler';
import { AuthMiddleware } from '../../../src/api/middleware/AuthMiddleware';
import { LOCAL_WORKER_MESSAGE_PATH, type LocalWorkerMessageRequest } from '../../../src/api/runs/LocalWorkerMessageTransport';
import {
  createWorkerMessageCapability, WORKER_MESSAGE_CAPABILITY_HEADER, WORKER_MESSAGE_OWNER_HEADER,
  workerMessageCapabilityDigest,
} from '../../../src/api/runs/WorkerMessageCapability';

const scope = { webId: 'https://id.example.test/owner#me', podIri: 'https://pod.example.test/owner/', deviceId: 'mini' };
const runId = 'task/example/2026/12/06/runs.ttl#run_one';
const text = 'please continue';
const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
const binding = {
  parentTaskId: 'task/example/2026/12/06/index.ttl#task', parentThreadId: 'thread-one',
  runId, targetDeviceId: scope.deviceId, attemptId: 'attempt-one', messageId: 'message_one',
};
const sendBody: LocalWorkerMessageRequest = {
  operation: 'send', ...binding,
  actionId: sha256(JSON.stringify([runId, scope.deviceId, binding.messageId])),
  digest: sha256(text), text,
};

type Receive = NonNullable<LocalRunDeliveryHandlerOptions['receiveWorkerMessage']>;

async function fixture(receive: Receive = async () => ({ status: 'replied', reply: 'acknowledged' })) {
  const receiveWorkerMessage = vi.fn(receive);
  const server = new ApiServer({ host: '127.0.0.1', port: 0, authMiddleware: new AuthMiddleware({
    authenticator: {
      canAuthenticate: () => true,
      authenticate: async (request) => {
        const kind = request.headers['x-fixture-auth'];
        const context = kind === 'gateway'
          ? { type: 'solid' as const, webId: scope.webId, viaGatewayApiKey: true, authorizedPodUrl: scope.podIri }
          : kind === 'internal'
            ? { type: 'solid' as const, webId: scope.webId, internalInvocation: true, authorizedPodUrl: scope.podIri }
            : { type: 'solid' as const, webId: scope.webId };
        return { success: true, context };
      },
    },
  }) });
  registerLocalRunDeliveryRoute(server, {
    podBaseUrlResolver: async (owner) => owner === scope.webId ? scope.podIri : undefined,
    resolveDevice: vi.fn(async () => undefined), receiveWorkerMessage,
  });
  await server.start();
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing fixture address');
  const endpoint = new URL(LOCAL_WORKER_MESSAGE_PATH, `http://127.0.0.1:${address.port}`);
  const send = (body: unknown, auth = 'solid') => fetch(endpoint, {
    method: 'POST',
    headers: {
      authorization: 'Bearer fixture', 'content-type': 'application/json',
      'x-xpod-pod-url': scope.podIri, 'x-fixture-auth': auth,
    },
    body: JSON.stringify(body),
  });
  return { endpoint, receiveWorkerMessage, send, stop: () => server.stop() };
}

it('delivers a trusted Solid owner message to the requested Pod and echoes its exact binding', async () => {
  const f = await fixture();
  try {
    const response = await f.send(sendBody);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      runId, targetDeviceId: scope.deviceId, attemptId: binding.attemptId, messageId: binding.messageId,
      receipt: { status: 'replied', reply: 'acknowledged' },
    });
    expect(f.receiveWorkerMessage).toHaveBeenCalledWith(sendBody, scope);
  } finally {
    await f.stop();
  }
});

it('refuses gateway keys and internal invocations before the callback', async () => {
  const f = await fixture();
  try {
    for (const auth of ['gateway', 'internal']) {
      const refused = await f.send(sendBody, auth);
      expect(refused.status).toBe(403);
      await refused.arrayBuffer();
    }
    expect(f.receiveWorkerMessage).not.toHaveBeenCalled();
  } finally {
    await f.stop();
  }
});

it('rejects tampered text and a mismatched actionId without delivering', async () => {
  const f = await fixture();
  try {
    const tampered = await f.send({ ...sendBody, text: 'tampered text' });
    expect(tampered.status).toBe(400);
    await tampered.arrayBuffer();
    const mismatched = await f.send({ ...sendBody, actionId: sha256('other binding') });
    expect(mismatched.status).toBe(400);
    await mismatched.arrayBuffer();
    expect(f.receiveWorkerMessage).not.toHaveBeenCalled();
  } finally {
    await f.stop();
  }
});


it('passes only the capability digest to the enrolled receiver and rejects a different or malformed key', async () => {
  const key = createWorkerMessageCapability();
  const expectedDigest = workerMessageCapabilityDigest(key);
  const f = await fixture(async (_message, _scope, actual) => actual === expectedDigest
    ? { status: 'replied', reply: 'private receipt' } : undefined);
  const send = (capability: string) => fetch(f.endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json', 'x-xpod-pod-url': scope.podIri,
      [WORKER_MESSAGE_OWNER_HEADER]: scope.webId,
      [WORKER_MESSAGE_CAPABILITY_HEADER]: capability,
    },
    body: JSON.stringify(sendBody),
  });
  try {
    const correct = await send(key);
    expect(correct.status).toBe(200);
    expect(await correct.json()).toMatchObject({ receipt: { status: 'replied', reply: 'private receipt' } });
    expect(f.receiveWorkerMessage).toHaveBeenCalledWith(sendBody, scope, expectedDigest);
    const other = await send(createWorkerMessageCapability());
    expect(other.status).toBe(404);
    expect(await other.text()).not.toContain('private receipt');
    const malformed = await send('not-a-capability');
    expect(malformed.status).toBe(403);
    await malformed.arrayBuffer();
    expect(f.receiveWorkerMessage).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(f.receiveWorkerMessage.mock.calls)).not.toContain(key);
  } finally {
    await f.stop();
  }
});
