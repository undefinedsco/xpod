import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { PodDocumentChanges } from '../../../src/api/runs/PodDocumentChanges';

const topic = 'http://pod.example/alice/.data/task/index.ttl';
let server: WebSocketServer;
let receiveFrom: string;
let changes: PodDocumentChanges | undefined;

beforeEach(async () => {
  server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  receiveFrom = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/channel`;
});

afterEach(async () => {
  await changes?.close();
  changes = undefined;
  await new Promise(resolve => server.close(resolve));
});

const elapsed = async (wait: Promise<void>) => {
  const start = Date.now();
  await wait;
  return Date.now() - start;
};

it('ends a pause when the document changes, including a change made before the pause', async () => {
  const podFetch = vi.fn(async () => Response.json({ receiveFrom }));
  changes = new PodDocumentChanges({ topic, podFetch: async () => podFetch as unknown as typeof fetch });
  const connected = once(server, 'connection');
  // Connecting ends the first pause, because earlier changes were not announced.
  expect(await elapsed(changes.wait(10_000))).toBeLessThan(5_000);
  const [ socket ] = await connected;
  const [ url, init ] = podFetch.mock.calls[0] as unknown as [ string, RequestInit ];
  expect(url).toBe('http://pod.example/.notifications/WebSocketChannel2023/');
  expect(JSON.parse(init.body as string)).toMatchObject({ topic });

  expect(await elapsed(changes.wait(1_500))).toBeGreaterThan(1_400);
  const pause = elapsed(changes.wait(10_000));
  setTimeout(() => socket.send('{}'), 1_200);
  expect(await pause).toBeLessThan(5_000);

  socket.send('{}');
  await new Promise(resolve => setTimeout(resolve, 100));
  const early = await elapsed(changes.wait(10_000));
  // The reader's own writes come back as changes, so there is still a short pause.
  expect(early).toBeGreaterThan(900);
  expect(early).toBeLessThan(5_000);
  expect(podFetch).toHaveBeenCalledTimes(1);
}, 30_000);

it.each<[ string, () => Promise<Response> ]>([
  [ 'offers no notifications', async () => new Response(null, { status: 404 }) ],
  [ 'cannot be reached', async () => { throw new Error('offline'); } ],
])('keeps the normal interval and does not retry at once when the Pod %s', async (_case, respond) => {
  const podFetch = vi.fn(respond);
  changes = new PodDocumentChanges({ topic, podFetch: async () => podFetch as unknown as typeof fetch });
  expect(await elapsed(changes.wait(1_200))).toBeGreaterThan(1_100);
  expect(await elapsed(changes.wait(1_200))).toBeGreaterThan(1_100);
  expect(podFetch).toHaveBeenCalledTimes(1);
});

it('refuses an unencrypted channel for an https Pod', async () => {
  const connected = vi.fn();
  server.on('connection', connected);
  changes = new PodDocumentChanges({
    topic: topic.replace('http:', 'https:'), podFetch: async () => (async () => Response.json({ receiveFrom })) as unknown as typeof fetch,
  });
  await changes.wait(1_200);
  expect(connected).not.toHaveBeenCalled();
});

it('stops a pause when the caller stops or the watcher closes', async () => {
  changes = new PodDocumentChanges({ topic, podFetch: async () => undefined });
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 50);
  expect(await elapsed(changes.wait(10_000, stop.signal))).toBeLessThan(1_000);
  const pause = elapsed(changes.wait(10_000));
  await changes.close();
  expect(await pause).toBeLessThan(1_000);
});
