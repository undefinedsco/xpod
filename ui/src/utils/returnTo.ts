import { scopeAccountUrl } from './account-interaction-url';

const RETURN_TO_KEY = 'xpod:returnTo';

const SAFE_RETURN_TO_ORIGINS = new Set([
  'https://linx.undefineds.cn',
  'https://linx.undefineds.co',
]);

function isInteractionPath(pathname: string): boolean {
  return /^\/\.account\/interaction(?:\/|$)/u.test(pathname);
}

function hasInteractionPath(parsed: URL, decoded: string): boolean {
  if (isInteractionPath(parsed.pathname)) return true;
  try {
    const decodedUrl = new URL(decoded, parsed.origin);
    if (isInteractionPath(decodedUrl.pathname)) return true;
  } catch {
    // Fall through to raw path prefix check below.
  }
  return isInteractionPath(decoded.split(/[?#]/, 1)[0]);
}

function isLocalhostHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

function decodeForValidation(value: string): string | null {
  let decoded = value;
  for (let index = 0; index < 4; index += 1) {
    let next: string;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      return null;
    }
    if (next === decoded) return decoded;
    decoded = next;
  }
  return decoded;
}

/**
 * Validate a `returnTo` target strictly:
 * - Same-origin relative paths (starting with `/`, never `//`, no `\`, no control chars, no scheme prefix)
 * - Same-origin HTTP(S) URLs
 * - Explicit allowlist: `https://linx.undefineds.cn`, `https://linx.undefineds.co`, and localhost dev origins
 *
 * Rejects embedded credentials, pseudo-protocols (`javascript:`, `data:`, etc.), malformed percent-encoding,
 * and arbitrary third-party origins.
 */
export function resolveSafeReturnTo(
  raw: string | null | undefined,
  origin: string | undefined = typeof window === 'undefined' ? undefined : window.location.origin,
): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f\\]/u.test(trimmed)) return null;
  const decoded = decodeForValidation(trimmed);
  if (decoded === null || /[\u0000-\u001f\u007f\\]/u.test(decoded)) return null;

  if (trimmed.startsWith('/')) {
    if (!origin || trimmed.startsWith('//') || decoded.startsWith('//') || /^[a-z][a-z\d+.-]*:/iu.test(decoded)) {
      return null;
    }
    try {
      const parsed = new URL(trimmed, origin);
      if (parsed.origin !== origin || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
        return null;
      }
      if (hasInteractionPath(parsed, decoded)) return null;
      return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    } catch {
      return null;
    }
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) return null;
    if (hasInteractionPath(parsed, decoded)) return null;
    if (origin && parsed.origin === origin && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
      return parsed.href;
    }
    if (SAFE_RETURN_TO_ORIGINS.has(parsed.origin)) {
      return parsed.href;
    }
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && isLocalhostHost(parsed.hostname)) {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
}

export function persistReturnTo(url: string): void {
  const safe = resolveSafeReturnTo(url);
  if (!safe) return;
  try {
    sessionStorage.setItem(RETURN_TO_KEY, safe);
  } catch {
    return;
  }
}

export function peekReturnTo(): string | null {
  try {
    const url = sessionStorage.getItem(RETURN_TO_KEY);
    if (!url) return null;
    const safe = resolveSafeReturnTo(url);
    if (!safe) {
      sessionStorage.removeItem(RETURN_TO_KEY);
      return null;
    }
    return safe;
  } catch {
    return null;
  }
}

export function consumeReturnTo(): string | null {
  try {
    const url = sessionStorage.getItem(RETURN_TO_KEY);
    if (url) sessionStorage.removeItem(RETURN_TO_KEY);
    return resolveSafeReturnTo(url);
  } catch {
    return null;
  }
}

export function getReturnToFromLocation(search?: string): string | null {
  try {
    const rawSearch = search ?? window.location.search;
    const value = new URLSearchParams(rawSearch).get('returnTo');
    return resolveSafeReturnTo(value);
  } catch {
    return null;
  }
}

/** Return a `?returnTo=...` query string containing only a validated target, or `''`. */
export function resolveReturnToSearch(search?: string): string {
  const safe = getReturnToFromLocation(search);
  return safe ? `?${new URLSearchParams({ returnTo: safe })}` : '';
}

/** Resume an existing OIDC interaction before returning to an application gate. */
export function consumeAccountContinuation(hasOidcPending: boolean, fallback: string): string {
  if (hasOidcPending) return scopeAccountUrl('/.account/oidc/consent/');
  return scopeAccountUrl(consumeReturnTo() ?? fallback);
}
