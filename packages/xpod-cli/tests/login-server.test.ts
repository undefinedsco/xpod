import { describe, expect, it } from 'bun:test';
import {
  OFFICIAL_CN_LOGIN_URL,
  OFFICIAL_GLOBAL_LOGIN_URL,
  formatUnreachableServerMessage,
  isChinaLocaleOrTimezone,
  resolveDefaultLoginCandidates,
  resolveLoginServerUrl,
} from '../src/lib/login-server';

describe('login-server auto resolution', () => {
  it('detects China timezone and zh_CN locale and orders .cn/.co candidates accordingly', () => {
    expect(isChinaLocaleOrTimezone({ timeZone: 'Asia/Shanghai', env: {} })).toBe(true);
    expect(isChinaLocaleOrTimezone({ timeZone: 'UTC', env: { LANG: 'zh_CN.UTF-8' } })).toBe(true);
    expect(isChinaLocaleOrTimezone({ timeZone: 'America/Los_Angeles', env: { LANG: 'en_US.UTF-8' } })).toBe(false);

    expect(resolveDefaultLoginCandidates({ timeZone: 'Asia/Shanghai', env: {} })).toEqual([
      OFFICIAL_CN_LOGIN_URL,
      OFFICIAL_GLOBAL_LOGIN_URL,
    ]);
    expect(resolveDefaultLoginCandidates({ timeZone: 'America/New_York', env: {} })).toEqual([
      OFFICIAL_GLOBAL_LOGIN_URL,
      OFFICIAL_CN_LOGIN_URL,
    ]);
  });

  it('auto-selects .cn in China timezone and falls back to .co only when .cn is unreachable', async () => {
    const probed: string[] = [];
    const direct = await resolveLoginServerUrl({
      timeZone: 'Asia/Shanghai',
      env: {},
      checkServerImpl: async (url) => {
        probed.push(url);
        return url === OFFICIAL_CN_LOGIN_URL;
      },
    });
    expect(direct).toEqual({
      url: OFFICIAL_CN_LOGIN_URL,
      reachable: true,
      source: 'auto',
      alternateUrl: OFFICIAL_GLOBAL_LOGIN_URL,
    });
    expect(probed).toEqual([OFFICIAL_CN_LOGIN_URL]);

    const fallbackProbed: string[] = [];
    const fallback = await resolveLoginServerUrl({
      timeZone: 'Asia/Shanghai',
      env: {},
      checkServerImpl: async (url) => {
        fallbackProbed.push(url);
        return url === OFFICIAL_GLOBAL_LOGIN_URL;
      },
    });
    expect(fallback).toEqual({
      url: OFFICIAL_GLOBAL_LOGIN_URL,
      reachable: true,
      source: 'auto',
      alternateUrl: OFFICIAL_CN_LOGIN_URL,
    });
    expect(fallbackProbed).toEqual([OFFICIAL_CN_LOGIN_URL, OFFICIAL_GLOBAL_LOGIN_URL]);
  });

  it('auto-selects .co outside China and reports both official URLs when neither is reachable', async () => {
    const ok = await resolveLoginServerUrl({
      timeZone: 'UTC',
      env: {},
      checkServerImpl: async (url) => url === OFFICIAL_GLOBAL_LOGIN_URL,
    });
    expect(ok).toEqual({
      url: OFFICIAL_GLOBAL_LOGIN_URL,
      reachable: true,
      source: 'auto',
      alternateUrl: OFFICIAL_CN_LOGIN_URL,
    });

    const unreachable = await resolveLoginServerUrl({
      timeZone: 'UTC',
      env: {},
      checkServerImpl: async () => false,
    });
    expect(unreachable.reachable).toBe(false);
    expect(formatUnreachableServerMessage(unreachable)).toContain(OFFICIAL_GLOBAL_LOGIN_URL);
    expect(formatUnreachableServerMessage(unreachable)).toContain(OFFICIAL_CN_LOGIN_URL);
  });

  it('honors explicit --url, SOLID_OIDC_ISSUER, and CSS_BASE_URL without silent fallback', async () => {
    const probed: string[] = [];
    const explicit = await resolveLoginServerUrl({
      explicitUrl: 'http://localhost:3000',
      env: { SOLID_OIDC_ISSUER: OFFICIAL_CN_LOGIN_URL },
      timeZone: 'Asia/Shanghai',
      checkServerImpl: async (url) => {
        probed.push(url);
        return false;
      },
    });
    expect(explicit).toEqual({ url: 'http://localhost:3000/', reachable: false, source: 'explicit' });
    expect(probed).toEqual(['http://localhost:3000/']);
    expect(formatUnreachableServerMessage(explicit)).toBe('Cannot reach server at http://localhost:3000/');

    const fromIssuer = await resolveLoginServerUrl({
      env: { SOLID_OIDC_ISSUER: 'https://id.undefineds.co' },
      timeZone: 'Asia/Shanghai',
      checkServerImpl: async () => true,
    });
    expect(fromIssuer).toEqual({ url: 'https://id.undefineds.co/', reachable: true, source: 'explicit' });

    const fromCssBase = await resolveLoginServerUrl({
      env: { CSS_BASE_URL: 'http://127.0.0.1:4000' },
      timeZone: 'Asia/Shanghai',
      checkServerImpl: async () => true,
    });
    expect(fromCssBase).toEqual({ url: 'http://127.0.0.1:4000/', reachable: true, source: 'explicit' });
  });
});
