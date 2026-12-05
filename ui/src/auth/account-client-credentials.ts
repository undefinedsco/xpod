import type {
  AiClientCredentialSummary,
  AiClientCredentialsCapability,
} from '@undefineds.co/extension-sdk/web';
import { resolveHostedAccountControlUrl } from '../utils/account-control-url';
import { storedAccountTokenHeaders } from '../utils/account-session';

/**
 * One Account-owned credential as the CSS collection and detail advertise it.
 * `resource` is always the authenticated credential detail URL, never the
 * collection label; `webId` is required because only the detail is authoritative.
 */
export type AccountClientCredentialEntry = AiClientCredentialSummary & {
  label: string;
  webId: string;
};

/**
 * One inventory read. `unverified` counts detail responses that were
 * authenticated but could not prove the collection label's owner (for example
 * a 200 with the right `id` and no `webId`); those rows are excluded from the
 * applet list, while the Account overview must present the inventory as failed
 * rather than empty. Expired 404/410 details are not counted: they are a race,
 * not malformed data.
 */
export interface AccountClientCredentialInventory {
  credentials: AccountClientCredentialEntry[];
  unverified: number;
}

/** Caller-owned Account scope and session guard for one credential read. */
export interface AccountClientCredentialsScope {
  collection: string;
  assertCurrent: () => void;
  accountIndex: string;
  fetch?: typeof fetch;
}

interface AccountClientCredentialsTransport {
  assertCurrent: () => void;
  request: (url: string, method: 'GET' | 'POST' | 'DELETE', body?: unknown) => Promise<Response>;
  trustedUrl: (value: string) => Promise<string>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Account-scoped transport shared by the applet capability and the AccountPage
 * inventory. Every URL is resolved through the captured trusted Account issuer,
 * no request follows a redirect, and the Account token only ever accompanies a
 * request that stayed on that issuer.
 */
function createAccountClientCredentialsTransport({
  assertCurrent,
  accountIndex,
  fetch: fetchImpl = window.fetch.bind(window),
}: Omit<AccountClientCredentialsScope, 'collection'>): AccountClientCredentialsTransport {
  const guardedFetch: typeof fetch = async (...args) => {
    assertCurrent();
    const response = await fetchImpl(...args);
    try { assertCurrent(); } catch (error) {
      void response.body?.cancel().catch(() => undefined);
      throw error;
    }
    return response;
  };
  const trustedUrl = async (value: string): Promise<string> => {
    assertCurrent();
    const url = await resolveHostedAccountControlUrl(value, guardedFetch, accountIndex);
    assertCurrent();
    if (!url || !new URL(url).pathname.startsWith('/.account/')) {
      throw new Error('客户端凭据地址不属于可信账号服务。');
    }
    return url;
  };
  const request = (url: string, method: 'GET' | 'POST' | 'DELETE', body?: unknown) => {
    assertCurrent();
    return guardedFetch(url, {
      method,
      credentials: 'include',
      redirect: 'error',
      headers: storedAccountTokenHeaders({ Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) }, accountIndex),
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  };
  return { assertCurrent, request, trustedUrl };
}

/**
 * Resolve the authenticated Account's credential inventory.
 *
 * CSS returns `{ clientCredentials: { [label]: detailPath } }` from the
 * collection, and only the advertised detail path answers `{ id, webId }`.
 * Every row is resolved before it is exposed. A detail that has gone (404/410)
 * is an expired row and is dropped; a detail that answers successfully but
 * cannot prove the label/WebID is reported through `unverified` instead of
 * being silently relabelled or discarded as emptiness; a transport,
 * authorization, or malformed *collection* response rejects the whole read.
 * No secret is ever read here.
 */
async function readAccountClientCredentials(
  transport: AccountClientCredentialsTransport,
  collection: string,
  // The applet historically read a success without `clientCredentials` as an
  // empty list. The Account overview must not: for it, authoritative emptiness
  // is only the explicit `{}` CSS sends, and anything else is malformed data.
  { tolerateMissingCollection = false }: { tolerateMissingCollection?: boolean } = {},
): Promise<AccountClientCredentialInventory> {
  const response = await transport.request(await transport.trustedUrl(collection), 'GET');
  if (!response.ok) throw new Error(`读取客户端凭据失败（HTTP ${response.status}）。`);
  const value: unknown = await response.json();
  transport.assertCurrent();
  if (!isRecord(value)) throw new Error('账号服务返回了无效的客户端凭据清单。');
  const advertised = value.clientCredentials;
  if (advertised === undefined && tolerateMissingCollection) {
    return { credentials: [], unverified: 0 };
  }
  if (!isRecord(advertised)) {
    throw new Error('账号服务返回了无效的客户端凭据清单。');
  }
  const entries: Array<readonly [label: string, path: string]> = [];
  for (const [label, path] of Object.entries(advertised)) {
    if (!label.trim() || typeof path !== 'string' || !path.trim()) {
      throw new Error('账号服务返回了无效的客户端凭据清单。');
    }
    entries.push([label, path]);
  }
  let unverified = 0;
  const resolved = await Promise.all(entries.map(async ([label, path]) => {
    const resource = await transport.trustedUrl(path);
    const detail = await transport.request(resource, 'GET');
    if (detail.status === 404 || detail.status === 410) return undefined;
    if (!detail.ok) throw new Error(`读取客户端凭据失败（HTTP ${detail.status}）。`);
    const credential: unknown = await detail.json();
    transport.assertCurrent();
    if (!isRecord(credential)
      || credential.id !== label
      || typeof credential.webId !== 'string'
      || !credential.webId) {
      unverified += 1;
      return undefined;
    }
    return { clientId: label, label, resource, webId: credential.webId };
  }));
  transport.assertCurrent();
  return {
    credentials: resolved.filter((entry): entry is AccountClientCredentialEntry => entry !== undefined),
    unverified,
  };
}

/**
 * Read-only inventory for the Account page.
 *
 * The page needs to distinguish a genuine empty list from a detail it could
 * not verify, so it gets both the usable rows and the `unverified` count. The
 * applet capability keeps its historical list-only shape below.
 */
export async function listAccountClientCredentials(scope: AccountClientCredentialsScope): Promise<AccountClientCredentialInventory> {
  return readAccountClientCredentials(
    createAccountClientCredentialsTransport(scope),
    scope.collection,
  );
}

/** CSS owns issuance and revocation; this host capability keeps Account auth out of applets. */
export function createAccountClientCredentialsCapability({
  collection,
  assertCurrent,
  accountIndex,
  fetch: fetchImpl = window.fetch.bind(window),
}: {
  collection: string;
  assertCurrent: () => void;
  accountIndex: string;
  fetch?: typeof fetch;
}): AiClientCredentialsCapability {
  const transport = createAccountClientCredentialsTransport({ assertCurrent, accountIndex, fetch: fetchImpl });
  const { request, trustedUrl } = transport;
  // Keep only verified successful revocations for this host lifetime. A reload
  // deliberately loses this proof: an unknown 404 can also mean a wrong account.
  const revokedBindings = new Set<string>();

  return {
    async create({ name, webId }) {
      if (!name.trim() || !webId) throw new Error('创建客户端凭据需要名称和当前 WebID。');
      const response = await request(await trustedUrl(collection), 'POST', { name: name.trim(), webId });
      if (!response.ok) throw new Error(`创建客户端凭据失败（HTTP ${response.status}）。`);
      const value = await response.json() as Record<string, unknown>;
      assertCurrent();
      if (typeof value.id !== 'string' || !value.id || value.id.includes(':')
        || typeof value.secret !== 'string' || !value.secret
        || typeof value.resource !== 'string' || !value.resource) {
        throw new Error('账号服务未返回有效的客户端凭据。');
      }
      const resource = await trustedUrl(value.resource);
      const bytes = new TextEncoder().encode(`${value.id}:${value.secret}`);
      const encoded = btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''));
      assertCurrent();
      return { apiKey: `sk-${encoded}`, clientId: value.id, resource };
    },
    async list() {
      // The Account page reads the same decoder, so the applet and the page can
      // never disagree about the CSS response shape. The applet's contract is a
      // bare list: rows it cannot verify are excluded, exactly as before.
      const { credentials } = await readAccountClientCredentials(transport, collection, {
        tolerateMissingCollection: true,
      });
      return credentials;
    },
    async revoke({ clientId, resource, webId }) {
      const url = await trustedUrl(resource);
      const binding = JSON.stringify([url, clientId, webId]);
      const detail = await request(url, 'GET');
      if (detail.status === 404 || detail.status === 410) {
        if (revokedBindings.has(binding)) return;
        throw new Error('无法确认客户端凭据已撤销，请检查当前 Account 登录；Key 记录已保留。');
      }
      if (!detail.ok) throw new Error(`读取客户端凭据失败（HTTP ${detail.status}）。`);
      const value = await detail.json() as Record<string, unknown>;
      assertCurrent();
      if (value.id !== clientId || value.webId !== webId) {
        throw new Error('客户端凭据与当前 Key 或 WebID 不匹配，未执行删除。');
      }
      const response = await request(url, 'DELETE');
      if (!response.ok) {
        throw new Error(`撤销客户端凭据失败（HTTP ${response.status}）。`);
      }
      revokedBindings.add(binding);
    },
  };
}
