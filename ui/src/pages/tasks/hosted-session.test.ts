import { expect, it, vi } from 'vitest';
import { startHostedPiSession } from './hosted-session';

const POD = 'https://pod.test/alice/';
const ORIGIN = 'https://origin.test';

function sse(events: object[]): Response {
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}

it('starts a Pi session on the selected hosted device with the Pod scope and no cookie', async () => {
  const fetcher = vi.fn(async () => sse([{ type: 'thread.created', thread: { id: 'thread-1' } }, { type: 'thread.item.done' }]));
  await expect(startHostedPiSession({
    fetch: fetcher as unknown as typeof fetch, origin: ORIGIN, podIri: POD, deviceId: 'xpod-cloud',
    workspace: POD, input: 'hello', signal: new AbortController().signal,
  })).resolves.toEqual({ threadId: 'thread-1' });
  const [url, init] = fetcher.mock.calls[0] as unknown as [URL, RequestInit];
  expect(String(url)).toBe(`${ORIGIN}/v1/chatkit`);
  expect(init).toMatchObject({ method: 'POST', credentials: 'omit', redirect: 'error', headers: { 'X-Xpod-Pod-Url': POD } });
  expect(JSON.parse(String(init.body))).toEqual({
    type: 'threads.create',
    metadata: { runtime: { runner: { type: 'pi', protocol: 'pi' } } },
    params: { workspace: POD, execution_device_id: 'xpod-cloud', input: { content: [{ type: 'input_text', text: 'hello' }] } },
  });
});

it('treats a streamed refusal or a workspace outside the Pod as not started', async () => {
  const refused = vi.fn(async () => sse([{ type: 'error', error: { message: 'The selected execution device is unavailable' } }]));
  await expect(startHostedPiSession({
    fetch: refused as unknown as typeof fetch, origin: ORIGIN, podIri: POD, deviceId: 'xpod-cloud',
    workspace: POD, input: 'hello', signal: new AbortController().signal,
  })).rejects.toThrow('not accepted');
  const never = vi.fn();
  await expect(startHostedPiSession({
    fetch: never as unknown as typeof fetch, origin: ORIGIN, podIri: POD, deviceId: 'xpod-cloud',
    workspace: 'https://pod.test/bob/', input: 'hello', signal: new AbortController().signal,
  })).rejects.toThrow('scope');
  expect(never).not.toHaveBeenCalled();
});
