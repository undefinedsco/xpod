import { requireAuthContext } from './auth-context';
import { CliCommandError } from './output';

export interface GatewayClientConfig {
  baseUrl: string;
  token: string;
  fetchImpl: typeof fetch;
}

export interface ResolveGatewayClientOptions {
  url?: string;
  token?: string;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
}

/**
 * Resolves the thin HTTP client target for CLI commands shared between
 * sandboxed agents (`XPOD_GATEWAY_URL` + `XPOD_INVOCATION_TOKEN`) and
 * interactive human debugging (`xpod auth login`).
 *
 * Pure client-side convenience wrapper: all authorization, scope checks,
 * and state validation are enforced strictly on the server.
 */
export async function resolveGatewayClient(
  options: ResolveGatewayClientOptions = {},
): Promise<GatewayClientConfig> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const explicitToken = options.token?.trim() || env.XPOD_INVOCATION_TOKEN?.trim();
  const explicitUrl = options.url?.trim() || env.XPOD_GATEWAY_URL?.trim();

  if (explicitToken) {
    const baseUrl = normalizeGatewayBaseUrl(explicitUrl ?? env.CSS_BASE_URL ?? 'http://127.0.0.1:3000');
    return {
      baseUrl,
      token: explicitToken,
      fetchImpl,
    };
  }

  const auth = await requireAuthContext({ url: explicitUrl });
  return {
    baseUrl: normalizeGatewayBaseUrl(explicitUrl ?? auth.baseUrl),
    token: auth.accessToken,
    fetchImpl,
  };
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

export async function callGatewayApi<T = unknown>(
  client: GatewayClientConfig,
  input: {
    method: 'GET' | 'POST';
    path: string;
    body?: unknown;
    accept?: string;
  },
): Promise<{ status: number; contentType: string; data: T; rawText: string }> {
  const targetUrl = `${client.baseUrl}${input.path.startsWith('/') ? input.path : `/${input.path}`}`;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${client.token}`,
    Accept: input.accept ?? 'application/json',
  };
  let serializedBody: string | undefined;
  if (input.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    serializedBody = JSON.stringify(input.body);
  }

  const response = await client.fetchImpl(targetUrl, {
    method: input.method,
    headers,
    ...(serializedBody !== undefined ? { body: serializedBody } : {}),
  });

  const contentType = response.headers.get('content-type') ?? '';
  const rawText = await response.text();
  let parsed: unknown = rawText;
  if (contentType.includes('application/json') || (rawText.trim().startsWith('{') && !input.accept?.includes('text/plain'))) {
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
        : rawText.trim() || `Gateway request failed with HTTP ${response.status}`;
    throw new CliCommandError(errorCode, errorMessage, 1, {
      status: response.status,
      url: targetUrl,
      response: parsed,
    });
  }

  return {
    status: response.status,
    contentType,
    data: parsed as T,
    rawText,
  };
}
