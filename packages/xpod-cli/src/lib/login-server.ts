import { checkServer } from './css-account';

export const OFFICIAL_GLOBAL_LOGIN_URL = 'https://id.undefineds.co/';
export const OFFICIAL_CN_LOGIN_URL = 'https://id.undefineds.cn/';

const CHINA_TIMEZONES = new Set([
  'Asia/Shanghai',
  'Asia/Chongqing',
  'Asia/Chungking',
  'Asia/Harbin',
  'Asia/Urumqi',
  'Asia/Kashgar',
]);

export function normalizeServerBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
}

export function isChinaLocaleOrTimezone(options: {
  env?: Record<string, string | undefined>;
  timeZone?: string;
} = {}): boolean {
  const timeZone = options.timeZone ?? (() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone;
    } catch {
      return undefined;
    }
  })();
  if (timeZone && CHINA_TIMEZONES.has(timeZone)) {
    return true;
  }
  const env = options.env ?? process.env;
  for (const key of ['LC_ALL', 'LC_MESSAGES', 'LANG'] as const) {
    const value = env[key]?.trim();
    if (value && /^zh(?:[-_]Hans)?[-_]CN\b/iu.test(value)) {
      return true;
    }
  }
  return false;
}

export function resolveDefaultLoginCandidates(options: {
  env?: Record<string, string | undefined>;
  timeZone?: string;
} = {}): readonly [string, string] {
  return isChinaLocaleOrTimezone(options)
    ? [OFFICIAL_CN_LOGIN_URL, OFFICIAL_GLOBAL_LOGIN_URL]
    : [OFFICIAL_GLOBAL_LOGIN_URL, OFFICIAL_CN_LOGIN_URL];
}

export interface ResolvedLoginServer {
  url: string;
  reachable: boolean;
  source: 'explicit' | 'auto';
  alternateUrl?: string;
}

/**
 * Resolves the identity server URL for CLI login/account commands.
 *
 * Explicit `--url`/`--issuer` or `SOLID_OIDC_ISSUER`/`CSS_BASE_URL` always wins
 * and never silently falls back to another tenant. When omitted, automatically
 * selects the preferred official Cloud IdP (`.cn` in China timezone/locale,
 * `.co` elsewhere) and falls back to the other official tenant if unreachable.
 */
export async function resolveLoginServerUrl(input: {
  explicitUrl?: string;
  env?: Record<string, string | undefined>;
  timeZone?: string;
  checkServerImpl?: (url: string) => Promise<boolean>;
} = {}): Promise<ResolvedLoginServer> {
  const env = input.env ?? process.env;
  const probe = input.checkServerImpl ?? checkServer;
  const explicit = input.explicitUrl?.trim()
    || env.SOLID_OIDC_ISSUER?.trim()
    || env.CSS_BASE_URL?.trim();

  if (explicit) {
    const url = normalizeServerBaseUrl(explicit);
    return {
      url,
      reachable: await probe(url),
      source: 'explicit',
    };
  }

  const [primary, fallback] = resolveDefaultLoginCandidates({ env, timeZone: input.timeZone });
  if (await probe(primary)) {
    return { url: primary, reachable: true, source: 'auto', alternateUrl: fallback };
  }
  if (await probe(fallback)) {
    return { url: fallback, reachable: true, source: 'auto', alternateUrl: primary };
  }
  return { url: primary, reachable: false, source: 'auto', alternateUrl: fallback };
}

export function formatUnreachableServerMessage(resolved: ResolvedLoginServer): string {
  if (resolved.source === 'explicit') {
    return `Cannot reach server at ${resolved.url}`;
  }
  return `Cannot reach official Xpod identity servers (${resolved.url}, ${resolved.alternateUrl ?? OFFICIAL_GLOBAL_LOGIN_URL}). Pass --url <server-url> to specify a server.`;
}
