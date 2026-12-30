import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { AbsolutePathInteractionRoute, IdInteractionRoute } from '@solid/community-server';
import type { Configuration } from 'oidc-provider';
import {
  defaultRotateRefreshToken,
  SessionBoundIdentityProviderFactory,
} from '../../../src/identity/oidc/SessionBoundIdentityProviderFactory';
import {
  LINX_WEB_CN_CLIENT_ID,
  LINX_WEB_CO_CLIENT_ID,
  XPOD_DESKTOP_CLIENT_ID,
} from '../../../src/identity/oidc/RememberedClientGrantStore';

// Exercise CSS's real configuration-cloning boundary: a hook lost here silently
// reverts issuance to offline_access-only when the provider is constructed.
async function configuration(config: Configuration = {}): Promise<Configuration> {
  const factory = new SessionBoundIdentityProviderFactory(config, {
    storage: { get: vi.fn().mockResolvedValue(['test-cookie-key']) },
    adapterFactory: {},
  } as any);
  return (factory as any).initConfig({ alg: 'RS256' });
}

function authorization(clientId: string, offline = false, bound = true, allowed = true): any[] {
  return [{}, { clientId, grantTypeAllowed: vi.fn(() => allowed) }, {
    scopes: new Set(offline ? ['openid', 'offline_access'] : ['openid']),
    expiresWithSession: bound,
  }];
}

async function issue(config: Configuration, args: any[]): Promise<boolean> {
  return (config.issueRefreshToken as any)(...args);
}

describe('SessionBoundIdentityProviderFactory', () => {
  it('gives native interaction cookies a separate path for each authorization', async () => {
    const route = new IdInteractionRoute(new AbsolutePathInteractionRoute('https://id.example/.account/interaction/'), 'interactionId');
    const factory = new SessionBoundIdentityProviderFactory({}, {
      baseUrl: 'https://id.example/', oidcPath: '/.oidc', interactionRoute: route,
    } as any);
    const config: Configuration = {};
    (factory as any).configureRoutes(config);
    const destination = config.interactions!.url! as any;
    expect(await destination({}, { uid: 'a' })).toBe('https://id.example/.account/interaction/a/');
    expect(await destination({}, { uid: 'b' })).toBe('https://id.example/.account/interaction/b/');
  });

  it('registers bundled first-party metadata and preserves other configured clients', async () => {
    const other = { client_id: 'other-client', redirect_uris: ['https://other.example/callback'] };
    const config = await configuration({ clients: [other] });
    expect(config.clients).toContainEqual(other);
    expect(config.clients?.filter((client) => client.client_id === XPOD_DESKTOP_CLIENT_ID)).toHaveLength(1);
    expect(config.clients?.find((client) => client.client_id === XPOD_DESKTOP_CLIENT_ID)).toMatchObject({
      application_type: 'native', token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
    });
    for (const [clientId, callback] of [
      [LINX_WEB_CN_CLIENT_ID, 'https://linx.undefineds.cn/auth/callback'],
      [LINX_WEB_CO_CLIENT_ID, 'https://linx.undefineds.co/auth/callback'],
    ] as const) {
      expect(config.clients?.filter((client) => client.client_id === clientId)).toHaveLength(1);
      expect(config.clients?.find((client) => client.client_id === clientId)).toMatchObject({
        application_type: 'web',
        token_endpoint_auth_method: 'none',
        redirect_uris: [callback],
        grant_types: ['authorization_code', 'refresh_token'],
      });
    }
  });

  it('keeps an explicit desktop registration without registering it twice', async () => {
    const desktop = { client_id: XPOD_DESKTOP_CLIENT_ID, redirect_uris: ['http://localhost/auth/callback'] };
    const clients = (await configuration({ clients: [desktop] })).clients ?? [];
    expect(clients.filter((client) => client.client_id === XPOD_DESKTOP_CLIENT_ID)).toEqual([desktop]);
    expect(clients.filter((client) => client.client_id === LINX_WEB_CN_CLIENT_ID)).toHaveLength(1);
    expect(clients.filter((client) => client.client_id === LINX_WEB_CO_CLIENT_ID)).toHaveLength(1);
  });

  it('preserves the online refresh hook through the CSS configuration clone', async () => {
    const config = await configuration({ ttl: { AccessToken: 14400, Session: 2592000 } });
    expect(await issue(config, authorization(XPOD_DESKTOP_CLIENT_ID))).toBe(true);
    expect(await issue(config, authorization(LINX_WEB_CN_CLIENT_ID))).toBe(true);
    expect(await issue(config, authorization(LINX_WEB_CO_CLIENT_ID))).toBe(true);
    expect(config.ttl).toEqual({ AccessToken: 14400, Session: 2592000 });
    expect(config).not.toHaveProperty('expiresWithSession');
  });

  it('preserves rotateRefreshToken through the CSS configuration clone and respects overrides', async () => {
    const config = await configuration();
    expect(config.rotateRefreshToken).toBe(defaultRotateRefreshToken);

    const customRotate = vi.fn(() => true);
    expect((await configuration({ rotateRefreshToken: customRotate })).rotateRefreshToken).toBe(customRotate);
    expect((await configuration({ rotateRefreshToken: false })).rotateRefreshToken).toBe(false);
    expect((await configuration({ rotateRefreshToken: true })).rotateRefreshToken).toBe(true);
  });

  describe('defaultRotateRefreshToken', () => {
    const makeCtx = (options: {
      clientId: string;
      clientAuthMethod?: string;
      senderConstrained?: boolean;
      totalLifetime?: number;
      ttlPercentagePassed?: number;
    }): any => ({
      oidc: {
        entities: {
          Client: {
            clientId: options.clientId,
            clientAuthMethod: options.clientAuthMethod ?? 'none',
          },
          RefreshToken: {
            isSenderConstrained: () => options.senderConstrained ?? false,
            totalLifetime: () => options.totalLifetime ?? 60,
            ttlPercentagePassed: () => options.ttlPercentagePassed ?? 10,
          },
        },
      },
    });

    it('skips rotation for sender-constrained tokens even past 70% TTL', () => {
      expect(defaultRotateRefreshToken(makeCtx({
        clientId: 'https://third-party.example/client',
        clientAuthMethod: 'none',
        senderConstrained: true,
        ttlPercentagePassed: 95,
      }))).toBe(false);
      expect(defaultRotateRefreshToken(makeCtx({
        clientId: LINX_WEB_CN_CLIENT_ID,
        clientAuthMethod: 'none',
        senderConstrained: true,
        ttlPercentagePassed: 99,
      }))).toBe(false);
    });

    it('skips rotation for remembered first-party public clients', () => {
      for (const clientId of [XPOD_DESKTOP_CLIENT_ID, LINX_WEB_CN_CLIENT_ID, LINX_WEB_CO_CLIENT_ID]) {
        expect(defaultRotateRefreshToken(makeCtx({
          clientId,
          clientAuthMethod: 'none',
          senderConstrained: false,
          ttlPercentagePassed: 90,
        }))).toBe(false);
      }
    });

    it('rotates unrecognized non-sender-constrained public clients on every use', () => {
      expect(defaultRotateRefreshToken(makeCtx({
        clientId: 'https://third-party.example/client',
        clientAuthMethod: 'none',
        senderConstrained: false,
        ttlPercentagePassed: 1,
      }))).toBe(true);
    });

    it('caps rotation lifetime at 1 year and keeps 70% threshold for confidential clients', () => {
      expect(defaultRotateRefreshToken(makeCtx({
        clientId: 'https://confidential.example/client',
        clientAuthMethod: 'client_secret_basic',
        senderConstrained: false,
        ttlPercentagePassed: 69,
      }))).toBe(false);
      expect(defaultRotateRefreshToken(makeCtx({
        clientId: 'https://confidential.example/client',
        clientAuthMethod: 'client_secret_basic',
        senderConstrained: false,
        ttlPercentagePassed: 70,
      }))).toBe(true);
      expect(defaultRotateRefreshToken(makeCtx({
        clientId: 'https://third-party.example/client',
        clientAuthMethod: 'none',
        senderConstrained: false,
        totalLifetime: 365.25 * 24 * 60 * 60,
      }))).toBe(false);
    });

    it('defaults to rotating when expected OIDC entities are missing', () => {
      expect(defaultRotateRefreshToken({ oidc: { entities: {} } } as any)).toBe(true);
    });
  });

  it.each([
    ['another client', 'https://another.example/client', false, true, true],
    ['unbound desktop code', XPOD_DESKTOP_CLIENT_ID, false, false, true],
    ['unbound web linx code', LINX_WEB_CN_CLIENT_ID, false, false, true],
    ['desktop without refresh grant', XPOD_DESKTOP_CLIENT_ID, false, true, false],
    ['web linx without refresh grant', LINX_WEB_CN_CLIENT_ID, false, true, false],
    ['offline without refresh grant', XPOD_DESKTOP_CLIENT_ID, true, false, false],
  ])('rejects %s', async (_name, clientId, offline, bound, allowed) => {
    expect(await issue(await configuration(), authorization(clientId, offline, bound, allowed))).toBe(false);
  });

  it('rejects online codes without an explicit session binding', async () => {
    const args = authorization(XPOD_DESKTOP_CLIENT_ID);
    delete args[2].expiresWithSession;
    expect(await issue(await configuration(), args)).toBe(false);
  });

  it('preserves default offline refresh for other clients', async () => {
    expect(await issue(await configuration(), authorization('https://another.example/client', true, false))).toBe(true);
  });

  it('does not override an explicit custom issuance policy', async () => {
    const issueRefreshToken = vi.fn(async () => false);
    const config = await configuration({ issueRefreshToken });
    const args = authorization(XPOD_DESKTOP_CLIENT_ID);
    expect(await issue(config, args)).toBe(false);
    expect(issueRefreshToken).toHaveBeenCalledWith(...args);
    expect(config.issueRefreshToken).toBe(issueRefreshToken);
  });
});

describe('SessionBoundIdentityProviderFactory DI configuration', () => {
  it.each(['local', 'cloud'])('preserves the provider configuration in %s mode', async (mode) => {
    const { ComponentsManager } = await import('componentsjs');
    const { DataFactory } = await import('rdf-data-factory');
    const manager = await ComponentsManager.build({
      mainModulePath: process.cwd(), logLevel: 'error', typeChecking: false,
    });
    const { createCssChildRuntimeConfig } = await import('../../../src/runtime/css-process');
    const temporaryParent = path.resolve('.test-data/session-bound-provider-config');
    fs.mkdirSync(temporaryParent, { recursive: true });
    const runtimeRoot = fs.mkdtempSync(path.join(temporaryParent, `${mode}-`));
    try {
      const runtimeConfig = createCssChildRuntimeConfig({
        configPath: path.resolve(`config/${mode}.json`), runtimeRoot, authMode: 'acp',
      });
      await manager.configRegistry.register(runtimeConfig.configPath);
      const resource = manager.configRegistry.getInstantiatedResource(
        new DataFactory().namedNode('urn:solid-server:default:IdentityProviderFactory'),
      );
      expect(resource).toBeDefined();
      const raw = (manager.configConstructorPool as any).getRawConfig(resource);
      const args = raw.properties['https://linkedsoftwaredependencies.org/vocabularies/object-oriented#arguments'][0].list;
      expect(resource!.property.type.value).toContain('#SessionBoundIdentityProviderFactory');
      const config = JSON.parse(args[0].value);
      expect(config.cookies.long.maxAge).toBe(2592000000);
      expect(config.ttl.Session).toBe(2592000);
      expect(config.ttl.Grant).toBe(2592000);
      expect(config.ttl.RefreshToken).toBe(2592000);
      expect(config.cookies.long.maxAge).toBe(config.ttl.Session * 1000);
      expect(config.ttl.AccessToken).toBe(14400);
      expect(config.ttl.IdToken).toBe(14400);
      expect(config.scopes).toContain('offline_access');
      const prefix = `${resource!.property.type.value}_args_`;
      for (const name of ['promptFactory', 'adapterFactory', 'baseUrl', 'oidcPath', 'clientCredentialsStore',
        'storage', 'jwkGenerator', 'showStackTrace', 'errorHandler', 'responseWriter', 'interactionRoute']) {
        expect(resource!.properties[`${prefix}${name}`], name).toHaveLength(1);
      }
    } finally {
      fs.rmSync(runtimeRoot, { recursive: true, force: true });
    }
  }, 30_000);
});
