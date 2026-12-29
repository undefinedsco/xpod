import { expect, test } from 'bun:test';
import type { CliAuthContext, GatewayClientConfig } from '@undefineds.co/xpod-client';
import { executeTaskDispatchCommand } from '../src/commands/task';

const podUrl = 'https://pod.example/owner/';
const transportOrigin = 'https://gateway.example';
const authContext = {
  baseUrl: transportOrigin, webId: 'https://id.example/owner#me', podRoot: podUrl,
  baseIri: podUrl, accessToken: 'fixture-token', credentials: {
    url: transportOrigin, webId: 'https://id.example/owner#me', podUrl, authType: 'client_credentials',
    secrets: { clientId: 'fixture-client', clientSecret: 'fixture-secret' },
  },
} satisfies CliAuthContext;

function harness(reply: () => Response, owner: boolean) {
  const calls: Array<{ url: string; method?: string; body: string }> = [];
  const client: GatewayClientConfig = {
    podUrl, transportOrigin, token: 'fixture-token', ...(owner && { authContext }),
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), method: init?.method, body: String(init?.body) });
      return reply();
    }) as typeof fetch,
  };
  const resolveClient = async () => client;
  return { calls, resolveClient };
}

test.each([204, 200])('owner empty %s response confirms submission using the same sent subject', async status => {
  const { calls, resolveClient } = harness(() => new Response(status === 204 ? null : ' \n', { status }), true);
  const result = await executeTaskDispatchCommand({ instruction: 'Review', workKey: 'review_1' }, {}, resolveClient);
  expect(result).toEqual({ submitted: true, offerIri: expect.any(String), workKey: 'review_1' });
  const offer = new URL(String(result.offerIri));
  expect(offer.origin).toBe(new URL(podUrl).origin);
  expect(offer.pathname).toBe('/owner/.data/task/index.ttl');
  expect(offer.hash).toMatch(/^#task-[a-f0-9]{12}$/u);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ url: `${transportOrigin}/owner/.data/task/index.ttl`, method: 'PATCH' });
  expect(calls[0].body).toContain(`<${offer.hash}> a udfs:Task`);
  expect(calls[0].body).toContain(`<${offer.hash}-meta> udfs:workKey "review_1"`);
});

test('legacy owner empty success without workKey keeps only the sent offer identity', async () => {
  const { calls, resolveClient } = harness(() => new Response(null, { status: 204 }), true);
  const result = await executeTaskDispatchCommand({ instruction: 'Review' }, {}, resolveClient);
  expect(result).toEqual({ submitted: true, offerIri: expect.any(String) });
  expect(calls).toHaveLength(1);
  expect(calls[0].body).toContain(`<${new URL(String(result.offerIri)).hash}> a udfs:Task`);
});

test('managed nonempty JSON receipt is returned unchanged', async () => {
  const receipt = { ok: true, taskId: 'task-committed', runId: 'run-committed', replayed: true };
  const { calls, resolveClient } = harness(() => Response.json(receipt, { status: 201 }), false);
  expect(await executeTaskDispatchCommand({ instruction: 'Review', workKey: 'review_1' }, {}, resolveClient)).toEqual(receipt);
  expect(calls).toHaveLength(1);
});

test('empty response in an unknown or managed credential context is not an owner offer receipt', async () => {
  const { calls, resolveClient } = harness(() => new Response(null, { status: 204 }), false);
  await expect(executeTaskDispatchCommand({ instruction: 'Review', workKey: 'review_1' }, {}, resolveClient))
    .rejects.toMatchObject({ code: 'task_dispatch_unconfirmed' });
  expect(calls).toHaveLength(1);
});

test('HTTP failure and lost response do not generate a receipt or resend the offer', async () => {
  const denied = harness(() => Response.json({ error: 'conflict' }, { status: 409 }), true);
  await expect(executeTaskDispatchCommand({ instruction: 'Review', workKey: 'review_1' }, {}, denied.resolveClient))
    .rejects.toMatchObject({ code: 'http_409' });
  expect(denied.calls).toHaveLength(1);
  const lost = harness(() => { throw new Error('network response lost'); }, true);
  await expect(executeTaskDispatchCommand({ instruction: 'Review' }, {}, lost.resolveClient)).rejects.toThrow('network response lost');
  expect(lost.calls).toHaveLength(1);
});
