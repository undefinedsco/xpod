import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PlatformProviderError,
  assertOwnedCredentialResource,
  classifyTransportKind,
  cleanupPlatformProvider,
  createPlatformProvider,
  createPlatformProviderForAccount,
  isPlatformTransportKind,
  requirePlatformOrigin,
  requireRcBaseUrl,
  safeSummary,
} from '../../scripts/prepare-rc-platform-provider';

const RC = 'https://id-rc.undefineds.cn';
const ACCOUNT = { id: 'account-alice', webId: 'https://id-rc.undefineds.cn/alice/profile/card#me', storageUrl: 'https://pods-rc.undefineds.cn/alice/' };
/** The real deployed CSS contract has TWO identifiers per credential: the public
 * OAuth label returned as the wire `id` (used as `client_id`) and the internal
 * storage UUID that appears in the `resource` path. They are never equal. */
const CREDENTIAL_ID = 'rc-platform-provider-testnonce_1f2e3d4c-5b6a-4978-8c9d-0e1f2a3b4c5d';
const STORAGE_ID = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const CREDENTIAL_RESOURCE = `${RC}/.account/account/alice/client-credentials/${STORAGE_ID}/`;

interface Fixture {
  fetches: string[];
  deletes: string[];
  issuedBodies: unknown[];
  modelsCalls: number;
  resourceExists: boolean;
  modelsStatus?: number;
  modelsBody?: unknown;
  redirect?: boolean;
}

function baseFetch(state: Fixture): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    const method = init?.method ?? 'GET';
    state.fetches.push(`${method} ${url.pathname}`);
    if (state.redirect) {
      return new Response('', { status: 302, headers: { location: 'https://evil.test/' } });
    }
    if (method === 'POST' && url.pathname === '/.account/login/password/') {
      return Response.json({ authorization: 'account-token-fixture' });
    }
    if (method === 'GET' && url.pathname === '/.account/') {
      return Response.json({ controls: {
        account: {
          id: ACCOUNT.id,
          bindings: `${RC}/.account/account/alice/bindings/`,
          clientCredentials: `${RC}/.account/account/alice/client-credentials/`,
        },
      } });
    }
    if (method === 'GET' && url.pathname === '/.account/account/alice/bindings/') {
      return Response.json({ bindings: [{ webId: ACCOUNT.webId, storageUrl: ACCOUNT.storageUrl }] });
    }
    if (method === 'POST' && url.pathname === '/.account/account/alice/client-credentials/') {
      state.issuedBodies.push(init?.body ? JSON.parse(String(init.body)) : undefined);
      return Response.json({ id: CREDENTIAL_ID, secret: 'fixture-secret', resource: CREDENTIAL_RESOURCE }, { status: 201 });
    }
    if (method === 'GET' && url.pathname === '/v1/models') {
      state.modelsCalls++;
      return Response.json(state.modelsBody ?? { data: [{ id: 'linx' }, { id: 'linx-lite' }] }, { status: state.modelsStatus ?? 200 });
    }
    if (url.pathname === `/.account/account/alice/client-credentials/${STORAGE_ID}/`) {
      if (method === 'DELETE') {
        state.deletes.push(url.pathname);
        if (!state.resourceExists) return new Response(null, { status: 404 });
        state.resourceExists = false;
        return new Response(null, { status: 204 });
      }
      if (method === 'GET') {
        if (!state.resourceExists) return new Response('', { status: 404 });
        // Real ClientCredentialsDetailsHandler shape: `id` is the LABEL, plus the
        // linked WebID; `name` here mirrors the nonce this tool supplied.
        return Response.json({
          id: CREDENTIAL_ID,
          webId: ACCOUNT.webId,
          name: state.issuedBodies.at(-1) && (state.issuedBodies.at(-1) as { name?: string }).name,
        });
      }
    }
    return new Response('', { status: 500 });
  }) as typeof fetch;
}

function newFixture(overrides: Partial<Fixture> = {}): Fixture {
  return {
    fetches: [],
    deletes: [],
    issuedBodies: [],
    modelsCalls: 0,
    resourceExists: true,
    ...overrides,
  };
}

describe('prepare RC platform provider', () => {
  let root: string | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (root) {
      await rm(root, { recursive: true, force: true });
      root = undefined;
    }
  });

  async function paths() {
    root = await mkdtemp(path.join(os.tmpdir(), 'xpod-platform-provider-'));
    const seed = path.join(root, 'seed.json');
    await writeFile(seed, JSON.stringify([
      { email: 'alice@rc.example', password: 'alice-fixture-pass', pods: [{ name: 'alice' }] },
      { email: 'bob@rc.example', password: 'bob-fixture-pass', pods: [{ name: 'bob' }] },
    ]));
    return {
      seed,
      keyFile: path.join(root, 'provider.conf'),
      receiptFile: path.join(root, 'receipt.json'),
    };
  }

  it('requires the exact deployed RC HTTPS origin', () => {
    expect(requireRcBaseUrl(`${RC}/`).origin).toBe(RC);
    for (const value of ['http://id-rc.undefineds.cn/', 'https://id-rc.undefineds.cn/path', 'https://evil.test/',
      'https://id-rc.undefineds.cn:8443/', 'https://user:pass@id-rc.undefineds.cn/']) {
      expect(() => requireRcBaseUrl(value)).toThrow(PlatformProviderError);
    }
  });

  it('accepts only the exact RC Account client-credentials resource shape', () => {
    const base = new URL(`${RC}/`);
    // The wire id (OAuth label) is NOT a path segment; the path carries the
    // distinct storage UUID. Shape/authority is what this predicate proves.
    expect(assertOwnedCredentialResource(`/.account/account/alice/client-credentials/${STORAGE_ID}/`, base))
      .toBe(CREDENTIAL_RESOURCE);
    expect(CREDENTIAL_RESOURCE).not.toContain(CREDENTIAL_ID);
    for (const raw of [
      `https://evil.test/.account/account/alice/client-credentials/${STORAGE_ID}/`,
      `https://id-rc.undefineds.cn/other/${STORAGE_ID}/`,
      `https://id-rc.undefineds.cn/.account/account/alice/client-credentials/${STORAGE_ID}/?x=1`,
      `https://id-rc.undefineds.cn/.account/account/alice/client-credentials/${STORAGE_ID}/#frag`,
      `https://user:pass@id-rc.undefineds.cn/.account/account/alice/client-credentials/${STORAGE_ID}/`,
      // Wrong namespace: not the client-credentials collection.
      `https://id-rc.undefineds.cn/.account/account/alice/bindings/${STORAGE_ID}/`,
      // Missing trailing slash / missing id segment.
      `https://id-rc.undefineds.cn/.account/account/alice/client-credentials/`,
      `https://id-rc.undefineds.cn/.account/account/alice/client-credentials/${STORAGE_ID}`,
    ]) {
      expect(() => assertOwnedCredentialResource(raw, base)).toThrow(PlatformProviderError);
    }
  });

  it('issues one normal Account client credential, proves real models, and writes 0600 owned files', async () => {
    const files = await paths();
    const state = newFixture();
    await createPlatformProvider({
      baseUrl: `${RC}/`, seedConfigPath: files.seed, keyFile: files.keyFile, receiptFile: files.receiptFile,
      fetchImpl: baseFetch(state), nonce: 'rc-platform-provider-testnonce', now: () => new Date('2026-11-09T00:00:00.000Z'),
    });

    const config = await readFile(files.keyFile, 'utf8');
    expect(config).toBe([
      'provider=custom',
      `apiKey=sk-${Buffer.from(`${CREDENTIAL_ID}:fixture-secret`).toString('base64')}`,
      `baseUrl=${RC}/v1`,
      'expectedModels=linx-lite',
      '',
    ].join('\n'));
    expect((await stat(files.keyFile)).mode & 0o777).toBe(0o600);
    expect((await stat(files.receiptFile)).mode & 0o777).toBe(0o600);
    const receipt = JSON.parse(await readFile(files.receiptFile, 'utf8'));
    expect(receipt).toEqual({
      schemaVersion: 1,
      kind: 'rc-platform-provider',
      phase: 'issued',
      id: CREDENTIAL_ID,
      nonce: 'rc-platform-provider-testnonce',
      resource: CREDENTIAL_RESOURCE,
      createdAt: '2026-11-09T00:00:00.000Z',
    });
    expect(JSON.stringify(receipt)).not.toContain('fixture-secret');
    expect(JSON.stringify(receipt)).not.toContain('alice@rc.example');
    expect(state.modelsCalls).toBe(1);
    expect(state.issuedBodies).toEqual([{ name: 'rc-platform-provider-testnonce', webId: ACCOUNT.webId }]);
    expect(state.deletes).toEqual([]);
  });

  it('refuses to overwrite existing key or receipt outputs before issuing anything', async () => {
    const files = await paths();
    await writeFile(files.keyFile, 'foreign\n', { mode: 0o600 });
    const state = newFixture();
    await expect(createPlatformProvider({
      baseUrl: `${RC}/`, seedConfigPath: files.seed, keyFile: files.keyFile, receiptFile: files.receiptFile,
      fetchImpl: baseFetch(state),
    })).rejects.toMatchObject({ reason: 'output-exists' });
    expect(state.fetches).toEqual([]);
    expect(await readFile(files.keyFile, 'utf8')).toBe('foreign\n');
  });

  it('revokes the issued credential and writes no key when models discovery fails', async () => {
    const files = await paths();
    const state = newFixture({ modelsStatus: 404, modelsBody: { error: 'not found' } });
    await expect(createPlatformProvider({
      baseUrl: `${RC}/`, seedConfigPath: files.seed, keyFile: files.keyFile, receiptFile: files.receiptFile,
      fetchImpl: baseFetch(state), nonce: 'rc-platform-provider-failmodels',
    })).rejects.toMatchObject({ reason: 'models', status: 404 });
    expect(state.deletes).toEqual([`/.account/account/alice/client-credentials/${STORAGE_ID}/`]);
    await expect(stat(files.keyFile)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(files.receiptFile)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('projects a real /v1/models transport rejection as a closed TLS token and still revokes exactly once', async () => {
    const files = await paths();
    const state = newFixture();
    const secretLike = 'Bearer sk-live-9f2c1d4b8a7e6f5c at https://id-rc.undefineds.cn/v1/models?token=abc';
    const tlsRejection = ((input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
      if ((init?.method ?? 'GET') === 'GET' && url.pathname === '/v1/models') {
        // A real Node/undici TLS rejection: no code on the outer error, the
        // certificate code on the cause. The message carries hostile text that
        // must never survive into any summary.
        return Promise.reject(new TypeError(secretLike,
          { cause: Object.assign(new Error(secretLike), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }) }));
      }
      return baseFetch(state)(input, init);
    }) as typeof fetch;
    const error = await createPlatformProvider({
      baseUrl: `${RC}/`, seedConfigPath: files.seed, keyFile: files.keyFile, receiptFile: files.receiptFile,
      fetchImpl: tlsRejection, nonce: 'rc-platform-provider-transport-tls',
    }).catch((failure: unknown) => failure);

    expect(error).toBeInstanceOf(PlatformProviderError);
    expect(error).toMatchObject({ reason: 'unexpected', transport: 'tls' });
    // The public projection names the class and nothing else.
    expect(safeSummary(error, 'create')).toEqual({ phase: 'create', ok: false, reason: 'unexpected', transport: 'tls' });
    expect(JSON.stringify(safeSummary(error, 'create'))).not.toContain('sk-live');
    expect(JSON.stringify(safeSummary(error, 'create'))).not.toContain('id-rc');
    expect(JSON.stringify(safeSummary(error, 'create'))).not.toContain('token=');
    // The identity was already proven, so the owned credential is revoked once
    // and no key/receipt is left behind.
    expect(state.deletes).toEqual([`/.account/account/alice/client-credentials/${STORAGE_ID}/`]);
    await expect(stat(files.keyFile)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(files.receiptFile)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps the receipt and removes the key when revocation fails after issuance', async () => {
    const files = await paths();
    const state = newFixture({ modelsStatus: 200, modelsBody: { data: [{ id: 'linx' }] } });
    const failingDelete = ((input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
      if (init?.method === 'DELETE' && url.pathname.includes('/client-credentials/')) {
        return Promise.resolve(new Response('', { status: 500 }));
      }
      return baseFetch(state)(input, init);
    }) as typeof fetch;
    await expect(createPlatformProvider({
      baseUrl: `${RC}/`, seedConfigPath: files.seed, keyFile: files.keyFile, receiptFile: files.receiptFile,
      fetchImpl: failingDelete, nonce: 'rc-platform-provider-revoke-fail',
    })).rejects.toMatchObject({ reason: 'revoke-failed', status: 500 });
    await expect(stat(files.keyFile)).rejects.toMatchObject({ code: 'ENOENT' });
    const receipt = JSON.parse(await readFile(files.receiptFile, 'utf8'));
    expect(receipt.id).toBe(CREDENTIAL_ID);
    expect(receipt.resource).toBe(CREDENTIAL_RESOURCE);
    expect(JSON.stringify(receipt)).not.toContain('fixture-secret');
  });

  /** Rewrite only the details GET so the identity proof sees a foreign payload. */
  function detailsOverride(
    state: Fixture,
    payload: Record<string, unknown>,
  ): typeof fetch {
    return detailsResponder(state, () => Response.json(payload));
  }

  it('refuses a credential whose details id is not ours and never deletes it', async () => {
    const files = await paths();
    const state = newFixture();
    const foreign = detailsOverride(state, { id: 'someone-elses-label', webId: ACCOUNT.webId });
    await expect(createPlatformProvider({
      baseUrl: `${RC}/`, seedConfigPath: files.seed, keyFile: files.keyFile, receiptFile: files.receiptFile,
      fetchImpl: foreign, nonce: 'rc-platform-provider-testnonce',
    })).rejects.toMatchObject({ reason: 'resource' });
    // Never DELETE an unproven resource, and never emit key material.
    expect(state.deletes).toEqual([]);
    await expect(stat(files.keyFile)).rejects.toMatchObject({ code: 'ENOENT' });
    // The private non-secret recovery receipt survives, so the credential is not
    // silently orphaned behind a `no-receipt` cleanup success.
    const receipt = JSON.parse(await readFile(files.receiptFile, 'utf8'));
    expect(receipt).toMatchObject({
      phase: 'issued', id: CREDENTIAL_ID, nonce: 'rc-platform-provider-testnonce', resource: CREDENTIAL_RESOURCE,
    });
    expect(JSON.stringify(receipt)).not.toContain('fixture-secret');
  });

  it('refuses a credential whose details WebID is not ours and keeps the receipt', async () => {
    const files = await paths();
    const state = newFixture();
    const foreign = detailsOverride(state, { id: CREDENTIAL_ID, webId: 'https://evil.test/card#me' });
    await expect(createPlatformProvider({
      baseUrl: `${RC}/`, seedConfigPath: files.seed, keyFile: files.keyFile, receiptFile: files.receiptFile,
      fetchImpl: foreign, nonce: 'rc-platform-provider-testnonce',
    })).rejects.toMatchObject({ reason: 'resource' });
    expect(state.deletes).toEqual([]);
    await expect(stat(files.keyFile)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await stat(files.receiptFile)).isFile()).toBe(true);
  });

  it('refuses when the identity proof cannot read the resource at all', async () => {
    const files = await paths();
    const state = newFixture();
    const broken = ((input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
      if ((init?.method ?? 'GET') === 'GET' && url.pathname.includes('/client-credentials/')) {
        return Promise.resolve(new Response('', { status: 403 }));
      }
      return baseFetch(state)(input, init);
    }) as typeof fetch;
    await expect(createPlatformProvider({
      baseUrl: `${RC}/`, seedConfigPath: files.seed, keyFile: files.keyFile, receiptFile: files.receiptFile,
      fetchImpl: broken, nonce: 'rc-platform-provider-testnonce',
    })).rejects.toMatchObject({ reason: 'resource', status: 403 });
    expect(state.deletes).toEqual([]);
    await expect(stat(files.keyFile)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  /**
   * Every test below fails BEFORE identity is proven: the transport throws, the
   * details body is malformed/oversized, or the receipt cannot be written. None
   * of them may DELETE: the resource was never attributed to this tool, so a
   * DELETE would destroy an unproven credential. Each must keep the private
   * non-secret receipt when one exists and emit no key.
   */
  function detailsResponder(
    state: Fixture,
    respond: () => Response | Promise<Response>,
  ): typeof fetch {
    return ((input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
      if ((init?.method ?? 'GET') === 'GET' && url.pathname.includes('/client-credentials/')) {
        state.fetches.push(`GET ${url.pathname}`);
        return Promise.resolve(respond());
      }
      return baseFetch(state)(input, init);
    }) as typeof fetch;
  }

  it('never deletes when the identity-proof transport throws before proof', async () => {
    const files = await paths();
    const state = newFixture();
    const throwing = detailsResponder(state, () => {
      throw new TypeError('network connection reset');
    });
    await expect(createPlatformProvider({
      baseUrl: `${RC}/`, seedConfigPath: files.seed, keyFile: files.keyFile, receiptFile: files.receiptFile,
      fetchImpl: throwing, nonce: 'rc-platform-provider-testnonce',
    })).rejects.toBeInstanceOf(PlatformProviderError);
    expect(state.deletes).toEqual([]);
    await expect(stat(files.keyFile)).rejects.toMatchObject({ code: 'ENOENT' });
    // The recovery receipt survives so the live credential is not orphaned.
    const receipt = JSON.parse(await readFile(files.receiptFile, 'utf8'));
    expect(receipt).toMatchObject({ phase: 'issued', id: CREDENTIAL_ID, resource: CREDENTIAL_RESOURCE });
    expect(JSON.stringify(receipt)).not.toContain('fixture-secret');
  });

  it('never deletes when the identity-proof details body is malformed JSON', async () => {
    const files = await paths();
    const state = newFixture();
    const malformed = detailsResponder(state, () => new Response('{"id":', { status: 200 }));
    await expect(createPlatformProvider({
      baseUrl: `${RC}/`, seedConfigPath: files.seed, keyFile: files.keyFile, receiptFile: files.receiptFile,
      fetchImpl: malformed, nonce: 'rc-platform-provider-testnonce',
    })).rejects.toBeInstanceOf(PlatformProviderError);
    expect(state.deletes).toEqual([]);
    await expect(stat(files.keyFile)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await stat(files.receiptFile)).isFile()).toBe(true);
  });

  it('never deletes when the identity-proof details body is oversized', async () => {
    const files = await paths();
    const state = newFixture();
    const oversized = detailsResponder(state, () => new Response('x'.repeat(65 * 1024), { status: 200 }));
    await expect(createPlatformProvider({
      baseUrl: `${RC}/`, seedConfigPath: files.seed, keyFile: files.keyFile, receiptFile: files.receiptFile,
      fetchImpl: oversized, nonce: 'rc-platform-provider-testnonce',
    })).rejects.toBeInstanceOf(PlatformProviderError);
    expect(state.deletes).toEqual([]);
    await expect(stat(files.keyFile)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await stat(files.receiptFile)).isFile()).toBe(true);
  });

  it('never deletes when the receipt cannot be written before proof', async () => {
    const files = await paths();
    const state = newFixture();
    // A read-only parent makes the exclusive receipt write fail for real.
    const readonly = path.dirname(files.receiptFile);
    await chmod(readonly, 0o500);
    try {
      await expect(createPlatformProvider({
        baseUrl: `${RC}/`, seedConfigPath: files.seed, keyFile: files.keyFile, receiptFile: files.receiptFile,
        fetchImpl: baseFetch(state), nonce: 'rc-platform-provider-testnonce',
      })).rejects.toBeInstanceOf(PlatformProviderError);
    } finally {
      await chmod(readonly, 0o700);
    }
    expect(state.deletes).toEqual([]);
    await expect(stat(files.keyFile)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('cleans up an issued credential after the same seed login and removes only owned files', async () => {
    const files = await paths();
    const state = newFixture();
    await createPlatformProvider({
      baseUrl: `${RC}/`, seedConfigPath: files.seed, keyFile: files.keyFile, receiptFile: files.receiptFile,
      fetchImpl: baseFetch(state), nonce: 'rc-platform-provider-cleanup',
    });
    const summary = await cleanupPlatformProvider({
      baseUrl: `${RC}/`, seedConfigPath: files.seed, keyFile: files.keyFile, receiptFile: files.receiptFile,
      fetchImpl: baseFetch(state),
    });
    expect(summary).toEqual({ phase: 'cleanup', ok: true, reason: 'revoked' });
    expect(state.deletes).toEqual([`/.account/account/alice/client-credentials/${STORAGE_ID}/`]);
    await expect(stat(files.keyFile)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(files.receiptFile)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('is idempotent when the credential is already revoked', async () => {
    const files = await paths();
    const state = newFixture();
    await createPlatformProvider({
      baseUrl: `${RC}/`, seedConfigPath: files.seed, keyFile: files.keyFile, receiptFile: files.receiptFile,
      fetchImpl: baseFetch(state), nonce: 'rc-platform-provider-already',
    });
    state.resourceExists = false;
    const summary = await cleanupPlatformProvider({
      baseUrl: `${RC}/`, seedConfigPath: files.seed, keyFile: files.keyFile, receiptFile: files.receiptFile,
      fetchImpl: baseFetch(state),
    });
    expect(summary).toEqual({ phase: 'cleanup', ok: true, reason: 'already-revoked' });
    await expect(stat(files.keyFile)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(files.receiptFile)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('preserves a foreign key file and receipt when ownership cannot be proven', async () => {
    const files = await paths();
    const state = newFixture();
    await createPlatformProvider({
      baseUrl: `${RC}/`, seedConfigPath: files.seed, keyFile: files.keyFile, receiptFile: files.receiptFile,
      fetchImpl: baseFetch(state), nonce: 'rc-platform-provider-foreign',
    });
    await writeFile(files.keyFile, 'provider=openai\napiKey=sk-foreign\nbaseUrl=https://evil.test/v1\n', { mode: 0o600 });
    await expect(cleanupPlatformProvider({
      baseUrl: `${RC}/`, seedConfigPath: files.seed, keyFile: files.keyFile, receiptFile: files.receiptFile,
      fetchImpl: baseFetch(state),
    })).rejects.toMatchObject({ reason: 'ownership-mismatch' });
    expect((await stat(files.keyFile)).isFile()).toBe(true);
    expect((await stat(files.receiptFile)).isFile()).toBe(true);
  });

  it('preserves the receipt and nonzero-fails when cleanup cannot revoke', async () => {
    const files = await paths();
    const state = newFixture();
    await createPlatformProvider({
      baseUrl: `${RC}/`, seedConfigPath: files.seed, keyFile: files.keyFile, receiptFile: files.receiptFile,
      fetchImpl: baseFetch(state), nonce: 'rc-platform-provider-cleanup-fail',
    });
    const failingDelete = ((input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
      if (init?.method === 'DELETE' && url.pathname.includes('/client-credentials/')) {
        return Promise.resolve(new Response('', { status: 503 }));
      }
      return baseFetch(state)(input, init);
    }) as typeof fetch;
    await expect(cleanupPlatformProvider({
      baseUrl: `${RC}/`, seedConfigPath: files.seed, keyFile: files.keyFile, receiptFile: files.receiptFile,
      fetchImpl: failingDelete,
    })).rejects.toMatchObject({ reason: 'revoke-failed', status: 503 });
    expect((await stat(files.receiptFile)).isFile()).toBe(true);
  });

  it('does not delete files or credentials without an owned receipt', async () => {
    const files = await paths();
    await writeFile(files.keyFile, 'foreign-key\n', { mode: 0o600 });
    const state = newFixture();
    const summary = await cleanupPlatformProvider({
      baseUrl: `${RC}/`, seedConfigPath: files.seed, keyFile: files.keyFile, receiptFile: files.receiptFile,
      fetchImpl: baseFetch(state),
    });
    expect(summary).toEqual({ phase: 'cleanup', ok: true, reason: 'no-receipt' });
    expect(state.fetches).toEqual([]);
    expect(await readFile(files.keyFile, 'utf8')).toBe('foreign-key\n');
  });

  it('refuses redirects instead of following them with the Account token', async () => {
    const files = await paths();
    const state = newFixture({ redirect: true });
    await expect(createPlatformProvider({
      baseUrl: `${RC}/`, seedConfigPath: files.seed, keyFile: files.keyFile, receiptFile: files.receiptFile,
      fetchImpl: baseFetch(state),
    })).rejects.toBeInstanceOf(PlatformProviderError);
  });

  it('prints only fixed safe summaries, never the issued secret or account identity', () => {
    expect(safeSummary(new PlatformProviderError('models', 404), 'create'))
      .toEqual({ phase: 'create', ok: false, reason: 'models', status: 404 });
    expect(safeSummary(new Error('Bearer sk-secret at alice@rc.example'), 'create'))
      .toEqual({ phase: 'create', ok: false, reason: 'unexpected' });
    // A transport token is additive: the pre-existing closed reason is kept.
    expect(safeSummary(new PlatformProviderError('unexpected', undefined, 'tls'), 'create'))
      .toEqual({ phase: 'create', ok: false, reason: 'unexpected', transport: 'tls' });
  });

  it('keeps the non-200 reason and status untouched, and still refuses redirects', async () => {
    const files = await paths();
    const state = newFixture({ modelsStatus: 404, modelsBody: { error: 'not found' } });
    const non200 = createPlatformProvider({
      baseUrl: `${RC}/`, seedConfigPath: files.seed, keyFile: files.keyFile, receiptFile: files.receiptFile,
      fetchImpl: baseFetch(state), nonce: 'rc-platform-provider-failmodels',
    });
    const non200Error = await non200.catch(error => error);
    expect(non200Error).toBeInstanceOf(PlatformProviderError);
    expect({ reason: non200Error.reason, status: non200Error.status, transport: non200Error.transport })
      .toEqual({ reason: 'models', status: 404, transport: undefined });

    const redirectState = newFixture({ redirect: true });
    const redirect = createPlatformProvider({
      baseUrl: `${RC}/`, seedConfigPath: files.seed, keyFile: files.keyFile, receiptFile: files.receiptFile,
      fetchImpl: baseFetch(redirectState),
    });
    // This fixture returns a 302 Response (from the first Account step) instead
    // of rejecting, so it proves the redirect is NEVER followed and is surfaced
    // as a closed reason; a real transport-level redirect rejection is covered
    // by the classifier tests above.
    const redirectError = await redirect.catch(error => error);
    expect(redirectError).toBeInstanceOf(PlatformProviderError);
    expect(redirectError.reason).toBe('account-login');
    expect(redirectState.issuedBodies).toEqual([]);
    expect(JSON.stringify(safeSummary(redirectError, 'create')))
      .toBe(JSON.stringify({ phase: 'create', ok: false, reason: 'account-login', status: 302 }));
  });
});

describe('closed transport classification for a rejected bounded fetch', () => {
  const live = () => AbortSignal.timeout(60_000);
  const failure = (fields: Record<string, unknown>): TypeError => Object.assign(new TypeError('fetch failed'), fields);
  const caused = (code: string): TypeError => failure({ cause: Object.assign(new Error('cause'), { code }) });

  it('separates a fired owned timeout from a caller abort', async () => {
    const timeoutSignal = AbortSignal.timeout(20);
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(timeoutSignal.aborted).toBe(true);
    expect(classifyTransportKind(new TypeError('fetch failed'), timeoutSignal)).toBe('timeout');
    // Before the deadline fires the same error is not yet a timeout.
    expect(classifyTransportKind(new TypeError('fetch failed'), live())).toBe('network');
    // An AbortError-shaped error alone must NOT be labelled a timeout; only the
    // owned signal's reason name can do that.
    expect(classifyTransportKind(Object.assign(new Error('aborted'), { name: 'AbortError' }), live()))
      .toBe('aborted');
    const controller = new AbortController();
    controller.abort(new Error('caller cancel'));
    expect(classifyTransportKind(new TypeError('fetch failed'), controller.signal)).toBe('aborted');
  });

  it('classifies Node cause codes for tls, dns, refused and reset', () => {
    expect(classifyTransportKind(caused('DEPTH_ZERO_SELF_SIGNED_CERT'), live())).toBe('tls');
    expect(classifyTransportKind(caused('CERT_HAS_EXPIRED'), live())).toBe('tls');
    expect(classifyTransportKind(caused('ENOTFOUND'), live())).toBe('dns');
    expect(classifyTransportKind(caused('EAI_AGAIN'), live())).toBe('dns');
    expect(classifyTransportKind(caused('ECONNREFUSED'), live())).toBe('refused');
    expect(classifyTransportKind(caused('ECONNRESET'), live())).toBe('reset');
    expect(classifyTransportKind(caused('UND_ERR_SOCKET'), live())).toBe('reset');
    expect(classifyTransportKind(caused('UND_ERR_CONNECT_TIMEOUT'), live())).toBe('timeout');
    expect(classifyTransportKind(caused('UND_ERR_BODY_TIMEOUT'), live())).toBe('timeout');
  });

  it('classifies Bun top-level codes and both runtimes\' redirect rejection', () => {
    expect(classifyTransportKind(failure({ code: 'ConnectionRefused' }), live())).toBe('refused');
    expect(classifyTransportKind(failure({ code: 'ECONNRESET' }), live())).toBe('reset');
    expect(classifyTransportKind(failure({ code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }), live())).toBe('tls');
    expect(classifyTransportKind(failure({ code: 'UnexpectedRedirect' }), live())).toBe('redirect');
    // Node/undici reports the redirect only as a cause message.
    expect(classifyTransportKind(failure({ cause: new Error('unexpected redirect') }), live())).toBe('redirect');
    expect(classifyTransportKind(failure({ name: 'TimeoutError' }), live())).toBe('timeout');
  });

  it('drops a tampered transport value instead of forwarding it', () => {
    const tampered = new PlatformProviderError('unexpected');
    // Simulates a caller that overwrites the readonly field at runtime.
    Object.defineProperty(tampered, 'transport', { value: 'Bearer sk-live-TOKEN https://id.undefineds.co', enumerable: true });
    const summary = safeSummary(tampered, 'create');
    expect(summary).toEqual({ phase: 'create', ok: false, reason: 'unexpected' });
    expect(JSON.stringify(summary)).not.toContain('sk-live');
    expect(JSON.stringify(summary)).not.toContain('id.undefineds.co');
    expect(isPlatformTransportKind('tls')).toBe(true);
    expect(isPlatformTransportKind('Bearer secret')).toBe(false);
    expect(isPlatformTransportKind(undefined)).toBe(false);
  });

  it('never forwards raw error text through the safe summary', () => {
    const planted = 'Bearer sk-live-TOKEN123 at https://id.undefineds.co/v1/models?token=abc';
    const error = new PlatformProviderError('unexpected', undefined, 'network');
    error.message = planted;
    error.stack = `Error: ${planted}`;
    const summary = JSON.stringify(safeSummary(error, 'create'));
    expect(summary).not.toContain('sk-live');
    expect(summary).not.toContain('TOKEN123');
    expect(summary).not.toContain('id.undefineds.co');
    expect(summary).not.toContain('token=');
    expect(JSON.parse(summary)).toEqual({ phase: 'create', ok: false, reason: 'unexpected', transport: 'network' });
    expect(Object.keys(safeSummary(error, 'create')).sort()).toEqual(['ok', 'phase', 'reason', 'transport']);
  });

});

describe('process-local platform provider for an already authenticated account', () => {
  // Distinct label vs storage UUID, exactly as CSS issues them.
  const GENERIC_LABEL = 'rc-platform-provider-generic_2b3c4d5e-6f70-4819-9a2b-3c4d5e6f7081';
  const GENERIC_STORAGE = 'generic-1';
  const GENERIC_CREDENTIAL = `${RC}/.account/account/alice/client-credentials/${GENERIC_STORAGE}/`;

  function accountFetch(
    state: { issued: unknown[]; models: number; deletes: string[]; deleteStatus?: number },
    origin = RC,
  ) {
    return (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
      const method = init?.method ?? 'GET';
      if (method === 'POST' && url.pathname.endsWith('/client-credentials/')) {
        state.issued.push(init?.body ? JSON.parse(String(init.body)) : undefined);
        return Response.json({
          id: GENERIC_LABEL,
          secret: 'generic-secret',
          resource: `${origin}/.account/account/alice/client-credentials/${GENERIC_STORAGE}/`,
        }, { status: 201 });
      }
      if (method === 'GET' && url.pathname === '/v1/models') {
        state.models++;
        return Response.json({ data: [{ id: 'linx' }, { id: 'linx-lite' }] });
      }
      if (method === 'GET' && url.pathname === `/.account/account/alice/client-credentials/${GENERIC_STORAGE}/`) {
        // Real details shape: echo the LABEL, not the storage UUID.
        return Response.json({ id: GENERIC_LABEL, webId: ACCOUNT.webId });
      }
      if (method === 'DELETE' && url.pathname === `/.account/account/alice/client-credentials/${GENERIC_STORAGE}/`) {
        state.deletes.push(url.pathname);
        return new Response(null, { status: state.deleteStatus ?? 204 });
      }
      return new Response(null, { status: 500 });
    }) as typeof fetch;
  }

  const accountOptions = (fetchImpl: typeof fetch, origin = RC) => ({
    baseUrl: `${origin}/`,
    authorization: 'account-token-fixture',
    controls: {
      account: {
        clientCredentials: `${origin}/.account/account/alice/client-credentials/`,
        bindings: `${origin}/.account/account/alice/bindings/`,
      },
    },
    webId: ACCOUNT.webId,
    fetchImpl,
    nonce: 'rc-platform-provider-generic',
  });

  it('accepts exactly the RC and production platform origins', () => {
    expect(requirePlatformOrigin(`${RC}/`).origin).toBe(RC);
    expect(requirePlatformOrigin('https://id.undefineds.co/').origin).toBe('https://id.undefineds.co');
    expect(requirePlatformOrigin('https://id.undefineds.cn/').origin).toBe('https://id.undefineds.cn');
    for (const value of ['https://evil.test/', 'http://id.undefineds.co/', 'http://id.undefineds.cn/', `${RC}/path`, 'https://id.undefineds.co:8443/', 'https://id.undefineds.cn:8443/']) {
      expect(() => requirePlatformOrigin(value)).toThrow(PlatformProviderError);
    }
  });

  it('issues once, proves real models, returns an in-process provider, and writes no files', async () => {
    const state = { issued: [] as unknown[], models: 0, deletes: [] as string[] };
    const created = await createPlatformProviderForAccount(accountOptions(accountFetch(state)));
    expect(created.provider).toEqual({
      id: 'custom',
      offeringId: 'openai-compatible',
      // The apiKey wrapper keeps the OAuth LABEL as client_id, as CSS expects.
      apiKey: `sk-${Buffer.from(`${GENERIC_LABEL}:generic-secret`).toString('base64')}`,
      baseUrl: `${RC}/v1`,
      expected: ['linx-lite'],
      source: 'file',
    });
    expect(state.issued).toEqual([{ name: 'rc-platform-provider-generic', webId: ACCOUNT.webId }]);
    expect(state.models).toBe(1);
    const calls = Object.keys(created);
    expect(calls.sort()).toEqual(['provider', 'revoke']);
    await created.revoke();
    expect(state.deletes).toEqual([new URL(GENERIC_CREDENTIAL).pathname]);
    await created.revoke();
    expect(state.deletes).toHaveLength(1);
  });

  it('works for the production stable origin with the same normal lifecycle', async () => {
    const state = { issued: [] as unknown[], models: 0, deletes: [] as string[] };
    const origin = 'https://id.undefineds.co';
    const created = await createPlatformProviderForAccount(accountOptions(accountFetch(state, origin), origin));
    expect(created.provider.baseUrl).toBe(`${origin}/v1`);
    expect(created.provider.expected).toEqual(['linx-lite']);
  });

  it('auto-revokes and throws an opaque error when models are missing', async () => {
    const state = { issued: [] as unknown[], models: 0, deletes: [] as string[] };
    const failing = ((input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
      if ((init?.method ?? 'GET') === 'GET' && url.pathname === '/v1/models') {
        return Promise.resolve(Response.json({ data: [{ id: 'linx' }] }));
      }
      return accountFetch(state)(input, init);
    }) as typeof fetch;
    await expect(createPlatformProviderForAccount(accountOptions(failing)))
      .rejects.toMatchObject({ reason: 'models' });
    expect(state.deletes).toEqual([new URL(GENERIC_CREDENTIAL).pathname]);
    await expect(createPlatformProviderForAccount(accountOptions(failing)))
      .rejects.not.toHaveProperty('message', expect.stringContaining('generic-secret'));
  });

  it('throws an opaque revoke error when deletion is not confirmed and does not retry-claim success', async () => {
    const state = { issued: [] as unknown[], models: 0, deletes: [] as string[], deleteStatus: 503 };
    const created = await createPlatformProviderForAccount(accountOptions(accountFetch(state)));
    await expect(created.revoke()).rejects.toMatchObject({ reason: 'revoke-failed', status: 503 });
    expect((await created.revoke().catch(error => error)).message).toBe('revoke-failed');
  });
});
