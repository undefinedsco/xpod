export interface PodProviderOption {
  url: string
  label: string
  builtin?: boolean
}

export type ValidateIssuerUrlResult =
  | { ok: true; url: string; label: string }
  | { ok: false; error: string }

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])
const REMEMBERED_PROVIDERS_KEY = 'xpod:pod-providers:v1'

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase()
  return LOOPBACK_HOSTS.has(normalized)
}

export function providerLabelFromUrl(url: string): string {
  try {
    const parsed = new URL(url)
    return parsed.host
  } catch {
    return url.replace(/^https?:\/\//, '').replace(/\/+$/, '')
  }
}

/**
 * Validate a user-entered external Pod provider URL (OIDC issuer).
 * When the host app runs on HTTPS (`appIsHttps === true`), only `https://` or
 * loopback `http://` (`localhost`, `127.0.0.1`, `[::1]`) is permitted.
 */
export function validateIssuerUrl(raw: string, appIsHttps: boolean): ValidateIssuerUrlResult {
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed) {
    return { ok: false, error: '请输入 Pod 供应商地址' }
  }
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
    ? trimmed
    : isLoopbackHostname(trimmed.split('/')[0]?.split(':')[0] ?? '')
      ? `http://${trimmed}`
      : `https://${trimmed}`

  let parsed: URL
  try {
    parsed = new URL(withScheme)
  } catch {
    return { ok: false, error: '请输入合法的 URL（如 https://pod.example.com）' }
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, error: '仅支持 https:// 或本机 http:// 地址' }
  }

  if (appIsHttps && parsed.protocol === 'http:' && !isLoopbackHostname(parsed.hostname)) {
    return { ok: false, error: 'HTTPS 应用下仅允许 https://，或本机回环 http://localhost / 127.0.0.1' }
  }

  return {
    ok: true,
    url: parsed.origin,
    label: parsed.host,
  }
}

function defaultStorage(): Storage | undefined {
  try {
    return typeof window !== 'undefined' ? window.localStorage : undefined
  } catch {
    return undefined
  }
}

export function readRememberedProviders(storage: Storage | undefined = defaultStorage()): PodProviderOption[] {
  if (!storage) return []
  try {
    const raw = storage.getItem(REMEMBERED_PROVIDERS_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((entry): entry is PodProviderOption =>
        Boolean(entry && typeof entry.url === 'string' && typeof entry.label === 'string'),
      )
      .map((entry) => ({ url: entry.url, label: entry.label, builtin: false }))
  } catch {
    return []
  }
}

export function rememberProvider(
  option: PodProviderOption,
  storage: Storage | undefined = defaultStorage(),
): PodProviderOption[] {
  const existing = readRememberedProviders(storage)
  const normalizedUrl = option.url.replace(/\/+$/, '')
  const next: PodProviderOption[] = [
    ...existing.filter((item) => item.url !== normalizedUrl),
    { url: normalizedUrl, label: option.label || providerLabelFromUrl(normalizedUrl), builtin: false },
  ]
  try {
    storage?.setItem(REMEMBERED_PROVIDERS_KEY, JSON.stringify(next))
  } catch {
    // Ignore private-browsing quota errors.
  }
  return next
}

export function removeRememberedProvider(
  url: string,
  storage: Storage | undefined = defaultStorage(),
): PodProviderOption[] {
  const normalizedUrl = url.replace(/\/+$/, '')
  const next = readRememberedProviders(storage).filter((item) => item.url !== normalizedUrl)
  try {
    storage?.setItem(REMEMBERED_PROVIDERS_KEY, JSON.stringify(next))
  } catch {
    // Ignore storage errors.
  }
  return next
}

export function mergePodProviders(
  defaultProvider: PodProviderOption,
  remembered: readonly PodProviderOption[],
): PodProviderOption[] {
  const normalizedDefault = defaultProvider.url.replace(/\/+$/, '')
  const seen = new Set<string>([normalizedDefault])
  const list: PodProviderOption[] = [{ ...defaultProvider, url: normalizedDefault, builtin: true }]
  for (const item of remembered) {
    const url = item.url.replace(/\/+$/, '')
    if (!url || seen.has(url)) continue
    seen.add(url)
    list.push({ url, label: item.label || providerLabelFromUrl(url), builtin: false })
  }
  return list
}
