/**
 * Internal services (CSS, API) are reached only by the Gateway on the same machine, so they bind
 * the loopback interface regardless of the Gateway's own `--host`.
 */
export const INTERNAL_SERVICE_HOST = '127.0.0.1';

/** URL the Gateway uses to reach an internal service (CSS / API) on this machine. */
export function internalServiceUrl(port: number): string {
  return `http://${INTERNAL_SERVICE_HOST}:${port}`;
}

export function connectHostForBindHost(bindHost?: string): string {
  const host = bindHost ?? '127.0.0.1';
  if (host === '0.0.0.0') {
    return '127.0.0.1';
  }
  if (host === '::' || host === '[::]' || host === '::0') {
    return '::1';
  }
  return host;
}

/** Loopback URL for a runtime service bound to `bindHost`. */
export function localServiceUrl(bindHost: string | undefined, port: number): string {
  const host = connectHostForBindHost(bindHost);
  return `http://${host.includes(':') ? `[${host}]` : host}:${port}`;
}

