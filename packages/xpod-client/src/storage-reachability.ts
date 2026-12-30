import { lookup as dnsLookup } from 'node:dns/promises';
import { CliCommandError } from './errors.js';

/** How long the one-off name resolution may take before it is treated as unknown. */
export const RESOLVE_TIMEOUT_MS = 3_000;

export type HostLookup = (hostname: string) => Promise<unknown>;

/** A request that never got an HTTP answer: DNS, refused or reset connection, TLS, proxy... */
export function isNetworkFailure(error: unknown): boolean {
  if (error instanceof CliCommandError) return false;
  if (!(error instanceof Error)) return false;
  if (error.name === 'AbortError' || error.name === 'TimeoutError') return true;
  // Bun and undici both surface connection errors as TypeError('fetch failed') or a coded error.
  return error instanceof TypeError || typeof (error as { code?: unknown }).code === 'string';
}

/**
 * `true` when the host name does not resolve, `false` when it does, `undefined`
 * when that could not be established in time (an unknown must not be reported
 * as either).
 */
export async function hostDoesNotResolve(
  hostname: string,
  lookup: HostLookup = dnsLookup,
  timeoutMs = RESOLVE_TIMEOUT_MS,
): Promise<boolean | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), timeoutMs);
    });
    const outcome = await Promise.race([
      lookup(hostname).then(() => 'resolved' as const, (error: unknown) => {
        const code = (error as { code?: unknown })?.code;
        return code === 'ENOTFOUND' || code === 'ENODATA' ? 'missing' as const : 'unknown' as const;
      }),
      timeout,
    ]);
    if (outcome === 'resolved') return false;
    if (outcome === 'missing') return true;
    return undefined;
  } catch {
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Turns "the request got no usable answer" (a network error or a 503) into an
 * error that names the actual problem. Only a host name that does not resolve
 * proves that the device holding the data is unreachable; anything else is a
 * generic connection failure. Never a session problem.
 */
export async function explainConnectionFailure(
  url: string,
  options: { lookup?: HostLookup; timeoutMs?: number; cause?: unknown } = {},
): Promise<CliCommandError> {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    host = url;
  }
  const missing = await hostDoesNotResolve(host, options.lookup, options.timeoutMs);
  if (missing) {
    return new CliCommandError(
      'storage_device_unreachable',
      `The device storing this Pod's data is unreachable (存放数据的设备不可达): ${host} does not resolve. `
        + 'Make sure that device is powered on, online and has a public entry, then retry.',
      1,
      { host },
    );
  }
  const detail = options.cause instanceof Error ? ` (${options.cause.message})` : '';
  return new CliCommandError(
    'connection_failed',
    `Cannot connect to ${host}${detail}. Check your network and that the server is running, then retry.`,
    1,
    { host },
  );
}
