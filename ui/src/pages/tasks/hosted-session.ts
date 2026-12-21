import { withScopedTimeout } from './paired-run-devices';

export const HOSTED_SESSION_PATH = '/v1/chatkit';

/**
 * Start a Pi session on a hosted (cloud) execution location the user picked.
 *
 * The hosted location has no device outbox: the origin admits it, writes the
 * first input to the owner's Pod and runs the turn. This only names the device
 * and the Pod-scoped workspace the catalogue advertised; the origin decides
 * admission. It never follows a redirect or sends a cookie, and any streamed
 * error refuses the start.
 */
export async function startHostedPiSession(options: {
  fetch: typeof fetch;
  origin: string;
  podIri: string;
  deviceId: string;
  workspace: string;
  input: string;
  signal: AbortSignal;
}): Promise<{ threadId: string }> {
  const url = new URL(HOSTED_SESSION_PATH, options.origin);
  if (url.origin !== options.origin || !options.workspace.startsWith(options.podIri)) {
    throw new Error('Hosted session scope is unavailable');
  }
  const response = await options.fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Xpod-Pod-Url': options.podIri },
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
    signal: withScopedTimeout(options.signal, 120_000),
    body: JSON.stringify({
      type: 'threads.create',
      metadata: { runtime: { runner: { type: 'pi', protocol: 'pi' } } },
      params: {
        workspace: options.workspace,
        execution_device_id: options.deviceId,
        input: { content: [{ type: 'input_text', text: options.input }] },
      },
    }),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error('Hosted session was not accepted');
  }
  let threadId: string | undefined;
  for (const line of (await response.text()).split('\n')) {
    if (!line.startsWith('data: {')) continue;
    const event = JSON.parse(line.slice(6)) as { type?: string; thread?: { id?: unknown } };
    if (event.type === 'error') throw new Error('Hosted session was not accepted');
    if (event.type === 'thread.created' && typeof event.thread?.id === 'string') threadId = event.thread.id;
  }
  if (!threadId) throw new Error('Hosted session was not accepted');
  return { threadId };
}
