import { readFile } from 'node:fs/promises';
import { requireAuthContext, type CliAuthContext } from './auth-context.js';
import { authenticatedFetch } from './solid-auth.js';
import { CliCommandError } from './errors.js';

export interface GatewayClientConfig {
  podUrl: string;
  transportOrigin?: string;
  token: string;
  fetchImpl: typeof fetch;
  authContext?: CliAuthContext;
}

export interface ResolveGatewayClientOptions {
  podUrl?: string;
  url?: string;
  token?: string;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
}

/**
 * Resolves the Solid Pod HTTP client target for CLI commands shared between
 * sandboxed agents (`XPOD_POD_URL` + `XPOD_INVOCATION_TOKEN`/`XPOD_AGENT_TOKEN`,
 * or `XPOD_AGENT_CREDENTIAL_FILE` where the environment must stay free of secrets)
 * and interactive human sessions (`xpod auth login`).
 */
export async function resolveGatewayClient(
  options: ResolveGatewayClientOptions = {},
): Promise<GatewayClientConfig> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const explicitToken = options.token?.trim()
    || env.XPOD_INVOCATION_TOKEN?.trim()
    || env.XPOD_AGENT_TOKEN?.trim()
    || await readCredentialFile(env.XPOD_AGENT_CREDENTIAL_FILE?.trim());
  const explicitGatewayUrl = options.url?.trim() || env.XPOD_GATEWAY_URL?.trim();
  const explicitPodUrl = options.podUrl?.trim() || env.XPOD_POD_URL?.trim();

  if (explicitToken) {
    if (!explicitPodUrl) {
      throw new CliCommandError(
        'missing_pod_url',
        'Pod URL is required (pass --pod-url or set $XPOD_POD_URL)',
        2,
      );
    }
    const podUrl = normalizePodBaseUrl(explicitPodUrl);
    const transportOrigin = explicitGatewayUrl
      ? normalizeTransportOrigin(explicitGatewayUrl)
      : undefined;
    return {
      podUrl,
      ...(transportOrigin ? { transportOrigin } : {}),
      token: explicitToken,
      fetchImpl,
    };
  }

  const auth = await requireAuthContext({ url: explicitGatewayUrl });
  const podUrl = normalizePodBaseUrl(explicitPodUrl ?? auth.podRoot);
  const transportOrigin = explicitGatewayUrl
    ? normalizeTransportOrigin(explicitGatewayUrl)
    : undefined;
  return {
    podUrl,
    ...(transportOrigin ? { transportOrigin } : {}),
    token: auth.accessToken,
    fetchImpl,
    authContext: auth,
  };
}

/** A named file that cannot be used is an error: an agent must never fall back to a person's login. */
async function readCredentialFile(file: string | undefined): Promise<string | undefined> {
  if (!file) return undefined;
  const token = await readFile(file, 'utf8').then(content => content.trim(), () => '');
  if (token) return token;
  throw new CliCommandError('agent_credential_unavailable', 'This Run\'s Xpod credential is no longer available', 1);
}

export function normalizePodBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new CliCommandError('invalid_pod_url', 'Pod URL must be non-empty', 2);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new CliCommandError('invalid_pod_url', `Invalid Pod URL: ${rawUrl}`, 2);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new CliCommandError('invalid_pod_url', `Pod URL must use http or https: ${rawUrl}`, 2);
  }
  parsed.search = '';
  parsed.hash = '';
  if (!parsed.pathname.endsWith('/')) {
    parsed.pathname = `${parsed.pathname}/`;
  }
  return parsed.toString();
}

export function normalizeGatewayBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/u, '');
  if (!trimmed) {
    throw new CliCommandError('invalid_url', 'Gateway URL must be non-empty', 2);
  }
  if (trimmed.endsWith('/v1')) {
    return trimmed.slice(0, -3);
  }
  return trimmed;
}

function normalizeTransportOrigin(rawUrl: string): string {
  const normalized = normalizeGatewayBaseUrl(rawUrl);
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new CliCommandError('invalid_url', `Invalid Gateway URL: ${rawUrl}`, 2);
  }
  return parsed.origin;
}

export function resolvePodResourceUrl(client: GatewayClientConfig, relativePath: string): string {
  const cleanedRelative = relativePath.replace(/^\/+/u, '');
  const canonical = new URL(cleanedRelative, client.podUrl);
  if (!client.transportOrigin) {
    return canonical.toString();
  }
  return new URL(`${canonical.pathname}${canonical.search}`, client.transportOrigin).toString();
}

interface PodResourceRequest {
  method: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH';
  relativePath: string;
  contentType?: string;
  accept?: string;
  body?: string;
}

export function callPodResource<T = unknown>(client: GatewayClientConfig, input: PodResourceRequest) {
  return requestPodResource<T>(client, input);
}

/**
 * A separate export keeps a CLI paired with an old external client from
 * silently dropping a write precondition it does not understand.
 */
export async function patchPodResourceConditionally<T = unknown>(
  client: GatewayClientConfig, input: Omit<PodResourceRequest, 'method'>,
  condition: { ifMatch: string } | { ifNoneMatch: '*' },
) {
  const isObject = condition !== null && typeof condition === 'object' && !Array.isArray(condition);
  const update = isObject && 'ifMatch' in condition && !('ifNoneMatch' in condition) &&
    typeof condition.ifMatch === 'string' && /^"[\x21\x23-\x7e\x80-\xff]*"$/u.test(condition.ifMatch);
  const create = isObject && 'ifNoneMatch' in condition && !('ifMatch' in condition) && condition.ifNoneMatch === '*';
  if (!update && !create) {
    throw new CliCommandError('invalid_argument', 'A single strong ETag or a create-only condition is required', 2);
  }
  const header: Record<string, string> = update ? { 'If-Match': condition.ifMatch } : { 'If-None-Match': '*' };
  return requestPodResource<T>(client, { ...input, method: 'PATCH' }, header);
}

async function requestPodResource<T>(
  client: GatewayClientConfig, input: PodResourceRequest, condition?: Record<string, string>,
): Promise<{ status: number; headers: Headers; contentType: string; data: T; rawText: string }> {
  const targetUrl = resolvePodResourceUrl(client, input.relativePath);
  const headers: Record<string, string> = {
    Accept: input.accept ?? 'application/json',
    ...condition,
  };
  if (input.contentType) {
    headers['Content-Type'] = input.contentType;
  }

  let response: Response;
  if (client.authContext && client.fetchImpl === fetch) {
    response = await authenticatedFetch(targetUrl, client.token, {
      method: input.method,
      headers,
      ...(input.body !== undefined ? { body: input.body } : {}),
    });
  } else {
    headers.Authorization = `Bearer ${client.token}`;
    response = await client.fetchImpl(targetUrl, {
      method: input.method,
      headers,
      ...(input.body !== undefined ? { body: input.body } : {}),
    });
  }

  const contentType = response.headers.get('content-type') ?? '';
  const rawText = await response.text();
  let parsed: unknown = rawText;
  if (
    contentType.includes('application/json')
    || contentType.includes('application/sparql-results+json')
    || (rawText.trim().startsWith('{') && !input.accept?.includes('text/plain'))
  ) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = rawText;
    }
  }

  if (!response.ok) {
    const errRecord = (parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>).error : undefined) as
      | { code?: unknown; message?: unknown }
      | string
      | undefined;
    const errorCode = typeof errRecord === 'object' && errRecord && typeof errRecord.code === 'string'
      ? errRecord.code
      : `http_${response.status}`;
    const errorMessage = typeof errRecord === 'object' && errRecord && typeof errRecord.message === 'string'
      ? errRecord.message
      : typeof errRecord === 'string'
        ? errRecord
        : rawText.trim() || `Pod request failed with HTTP ${response.status}`;
    throw new CliCommandError(errorCode, errorMessage, 1, {
      status: response.status,
      url: targetUrl,
      response: parsed,
    });
  }

  return {
    status: response.status,
    headers: response.headers,
    contentType,
    data: parsed as T,
    rawText,
  };
}

export function escapeSparqlString(value: string): string {
  return value
    .replace(/\\/gu, '\\\\')
    .replace(/"/gu, '\\"')
    .replace(/\r/gu, '\\r')
    .replace(/\n/gu, '\\n')
    .replace(/\t/gu, '\\t');
}

export function formatSparqlLiteral(value: string): string {
  return `"${escapeSparqlString(value)}"`;
}

export function formatSparqlIriOrLiteral(value: string): string {
  const trimmed = value.trim();
  if (
    /^(?:https?:\/\/|urn:)/iu.test(trimmed)
    && !/[\u0000-\u0020<>"{}|^`\\]/u.test(trimmed)
  ) {
    return `<${trimmed}>`;
  }
  return formatSparqlLiteral(trimmed);
}
