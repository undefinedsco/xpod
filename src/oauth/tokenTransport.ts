export interface OAuthRefreshRequestOptions {
  signal?: AbortSignal;
  clientSecret?: string;
}

export async function executeOAuthRefreshRequest(
  fetchImpl: typeof fetch,
  request: (init: RequestInit) => RequestInit,
  refresh: { endpoint: string; headers?: Record<string, string> },
  clientId: string,
  refreshToken: string,
  options?: OAuthRefreshRequestOptions,
): Promise<{ ok: boolean; body: Record<string, unknown> }> {
  const response = await fetchImpl(refresh.endpoint, request({
    method: 'POST',
    signal: options?.signal,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...refresh.headers },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: clientId,
      ...(options?.clientSecret === undefined ? {} : { client_secret: options.clientSecret }),
    }),
  }));
  return { ok: response.ok, body: await safeJson(response) };
}

export async function safeJson(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  if (!text) {
    if (response.ok) {
      throw new Error('Provider returned an empty JSON response');
    }
    return {};
  }
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      if (response.ok) {
        throw new Error('Provider returned a non-object JSON response');
      }
      return {};
    }
    return parsed as Record<string, unknown>;
  } catch {
    if (response.ok) {
      throw new Error('Provider returned invalid JSON');
    }
    return {};
  }
}
