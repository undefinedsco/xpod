import type { ProviderSecret } from '../credentials/CredentialVault';
import { offeringDeclaresUpstreamCapability } from '../providers/ProviderRegistry';
import {
  errorQuotaSnapshot,
  numeric,
  type NormalizedQuotaSnapshot,
  type ProviderQuotaAdapter,
  type ProviderQuotaFetchInput,
  type QuotaCredentialRecord,
  type QuotaWindow,
} from './ProviderQuotaAdapter';
import { ProviderHttpTransport } from '../../service/provider-http-transport';

const KIMI_CODE_USAGE_URL = 'https://api.kimi.com/coding/v1/usages';
const QUOTA_TTL_MS = 5 * 60_000;

interface SubscriptionQuotaAdapterOptions {
  fetch?: typeof fetch;
  transport?: ProviderHttpTransport;
}

abstract class SubscriptionQuotaAdapter implements ProviderQuotaAdapter {
  public abstract readonly provider: string;
  public abstract readonly capability: { protocol: string; profile?: string };
  protected readonly fetchFn: typeof fetch;
  protected readonly transport?: ProviderHttpTransport;

  public constructor(options: SubscriptionQuotaAdapterOptions = {}) {
    this.fetchFn = options.fetch ?? fetch;
    this.transport = options.transport;
  }

  /**
   * Whether the credential's Offering is one the runtime declaration assigns
   * this handler's quota capability to, under the credential kind it holds. The
   * declaration is the axis's single authority for offering→capability, so the
   * handler asks it instead of re-typing the offering ids and auth modes it was
   * bound to.
   */
  public supports(credential: QuotaCredentialRecord): boolean {
    return offeringDeclaresUpstreamCapability(
      credential.provider,
      credential.offeringId,
      this.capability,
      credential.authMode,
    );
  }

  public abstract fetch(input: ProviderQuotaFetchInput): Promise<NormalizedQuotaSnapshot>;

  protected snapshot(input: ProviderQuotaFetchInput, source: string, windows: QuotaWindow[]): NormalizedQuotaSnapshot {
    return {
      credential: input.credential.credentialIri,
      status: 'available',
      windows,
      observedAt: input.now.toISOString(),
      expiresAt: new Date(input.now.getTime() + QUOTA_TTL_MS).toISOString(),
      source,
    };
  }

  protected error(input: ProviderQuotaFetchInput, source: string, status?: number, retryAfter?: string | null): NormalizedQuotaSnapshot {
    return errorQuotaSnapshot({
      credential: input.credential.credentialIri,
      source,
      now: input.now,
      status,
      retryAfter,
      metadata: { reason: status ? 'provider_quota_request_failed' : 'missing_access_token' },
    });
  }
}

export class KimiCodeSubscriptionQuotaAdapter extends SubscriptionQuotaAdapter {
  public readonly provider = 'kimi';
  public readonly capability = { protocol: 'rolling-quota-windows', profile: 'kimi-code' } as const;

  public async fetch(input: ProviderQuotaFetchInput): Promise<NormalizedQuotaSnapshot> {
    const token = bearerFromSecret(input.secret);
    if (!token) return this.error(input, 'kimi-code:/usages');
    const result = await fetchJson(this.fetchFn, KIMI_CODE_USAGE_URL, bearerHeaders(token), input.signal, this.transport, input.credential.proxyUrl);
    if (!result.ok) return this.error(input, 'kimi-code:/usages', result.status, result.retryAfter);
    return this.snapshot(input, 'kimi-code:/usages', kimiCodeWindows(result.body));
  }
}

function kimiCodeWindows(body: unknown): QuotaWindow[] {
  const root = record(body);
  if (!root) return [];
  const limits = Array.isArray(root.limits) ? root.limits : [];
  const parsed = limits.flatMap((value) => {
    const item = record(value);
    const detail = record(item?.detail);
    const window = record(item?.window);
    if (!detail) return [];
    const duration = numeric(window?.duration);
    const unit = stringValue(window?.timeUnit);
    const name = duration === 300 && unit === 'TIME_UNIT_MINUTE'
      ? 'five-hour'
      : duration === 7 && unit === 'TIME_UNIT_DAY'
        ? 'weekly'
        : stringValue(item?.name ?? detail.name);
    return name ? usageAmountWindow(name, detail) : [];
  });
  const summary = record(root.usage);
  if (summary && !parsed.some((window) => window.name === 'weekly')) {
    parsed.push(...usageAmountWindow('weekly', summary));
  }
  return parsed;
}

function usageAmountWindow(name: string, row: Record<string, unknown>): QuotaWindow[] {
  const used = numeric(row.used);
  const limit = numeric(row.limit);
  if (used === undefined || limit === undefined) return [];
  const resetsAt = resetIso(row.resetTime);
  return [{ name, used, limit, remaining: Math.max(0, limit - used), ...(resetsAt ? { resetsAt } : {}) }];
}

function bearerFromSecret(secret: ProviderSecret): string | undefined {
  return stringValue(secret.accessToken ?? secret.apiKey ?? secret.token);
}

function bearerHeaders(token: string): Headers {
  const headers = new Headers();
  headers.set('Authorization', `Bearer ${token}`);
  headers.set('Accept', 'application/json');
  return headers;
}

async function fetchJson(fetchFn: typeof fetch, url: string, headers: Headers, signal?: AbortSignal, transport?: ProviderHttpTransport, proxy?: string): Promise<
  { ok: true; body: unknown } | { ok: false; status: number; retryAfter?: string | null }
> {
  if (transport) {
    try {
      return { ok: true, body: await transport.getJson({ url, headers, proxy, signal }) };
    } catch (error) {
      const status = typeof (error as { status?: unknown })?.status === 'number'
        ? (error as { status: number }).status
        : undefined;
      if (status === undefined) throw error;
      const responseHeaders = (error as { headers?: Headers }).headers;
      return { ok: false, status, retryAfter: responseHeaders?.get('Retry-After') ?? responseHeaders?.get('retry-after') };
    }
  }
  const response = await fetchFn(url, { method: 'GET', headers, signal });
  if (!response.ok) {
    await response.text().catch(() => '');
    return { ok: false, status: response.status, retryAfter: response.headers.get('Retry-After') };
  }
  return { ok: true, body: await response.json() };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function resetIso(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
  }
  const seconds = numeric(value);
  if (seconds === undefined || seconds < 0) return undefined;
  return new Date(seconds * 1000).toISOString();
}
