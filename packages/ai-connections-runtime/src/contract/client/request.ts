import type { AiClientCredentialsCapability } from '@undefineds.co/extension-host-contracts/ai'
import { apiKeyFingerprint } from './fingerprint'
import type {
  AiConnectAttempt,
  AiConnectionsClient,
  AiConnectionsProvider,
  AiGatewayModel,
  AiQuotaSnapshot,
  CreateAiConnectionsClientInput,
  GatewayKeyRecord,
} from './types'
import {
  AiConnectionsRequestError,
  assertProvider,
  compactObject,
  isDefined,
  isRecord,
  parseAuthorizationMethodsSummary,
  parseBuiltinProviderDirectory,
  parseConnectAttempt,
  parseCredential,
  parseCustomModelList,
  parseGatewayModel,
  parseGatewayCatalogModel,
  parseModelDiscovery,
  parseProviderCredentialSummary,
  parseProviderSummaries,
  readJson,
  sanitizePublicObject,
} from './normalize'

/**
 * The HTTP client itself: one factory over the Pod base URL and an authenticated
 * fetch, with every response normalised by `normalize.ts`.
 */
/**
 * Canonical Pod-root form for binding identity: absolute http(s), no credentials,
 * no query/fragment/whitespace, and a trailing slash on the path. Two Pods of one
 * owner share an origin, so identity must be this full root — never the origin.
 */
export function normalizeAiConnectionsPodBase(podBaseUrl: string): string {
  if (podBaseUrl !== podBaseUrl.trim() || /[\s\\?#]/u.test(podBaseUrl)) {
    throw new Error('Current Pod URL must be a canonical root')
  }
  const url = new URL(podBaseUrl)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Current Pod URL must use HTTP or HTTPS')
  }
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  return url.href
}

export function resolveAiConnectionsApiBase(podBaseUrl: string): string {
  const parsed = new URL(podBaseUrl)
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Current Pod URL must use HTTP or HTTPS')
  }
  return parsed.origin
}

export function createAiConnectionsClient({
  webId,
  podBaseUrl,
  authenticatedFetch,
  clientCredentials,
}: CreateAiConnectionsClientInput): AiConnectionsClient {
  const apiBase = resolveAiConnectionsApiBase(podBaseUrl)

  /**
   * Xpod key management is Account client-credentials management. A client that
   * was built without the capability fails closed: it must never fall back to
   * the Gateway key routes that this product no longer has, and the contract
   * layer carries the fact (`account_client_credentials_unavailable`) rather
   * than the sentence the applet shows.
   */
  const accountCredentials = (): AiClientCredentialsCapability => {
    if (!clientCredentials) {
      throw new AiConnectionsRequestError({ code: 'account_client_credentials_unavailable' }, 0)
    }
    return clientCredentials
  }
  /**
   * The wrapper only exists in the session that issued it, so its digest is a
   * session-local observation: refreshing the Account list must not erase the
   * ability to verify the exact key just applied, and a reload must not invent
   * one. Nothing here is persisted; the Account remains the only key index.
   */
  const observedFingerprints = new Map<string, string>()
  const accountEntryRecord = (
    entry: { clientId: string; label?: string; resource: string; webId?: string },
    options: { name?: string; fingerprint?: string } = {},
  ): GatewayKeyRecord => ({
    id: entry.clientId,
    kind: 'client-credentials',
    credentialResource: entry.resource,
    clientCredentialId: entry.clientId,
    // The digest of the applied wrapper (identical to what the native adapter
    // reports), never the Account client id: the UI compares the two, so a
    // browser-side id here would make every verify look like a key change.
    ...(options.fingerprint ? { fingerprint: options.fingerprint } : {}),
    // Only the Account-verified WebID counts as ownership. An entry whose
    // owner is unknown is never relabelled as the selected identity.
    owner: entry.webId ?? webId,
    name: options.name ?? entry.label ?? entry.clientId,
    // The wrapper is only ever visible in the session that created it.
    plaintextAvailable: false,
  })

  const request = async <T>(
    path: string,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    body?: Record<string, unknown>,
    context: { provider?: AiConnectionsProvider; authMode?: 'apiKey' | 'deviceCodeOAuth' | 'local' } = {},
  ): Promise<T> => {
    const response = await authenticatedFetch(`${apiBase}${path}`, {
      method,
      credentials: 'omit',
      mode: 'cors',
      headers: {
        accept: 'application/json',
        'X-Xpod-Pod-Url': podBinding,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
    const payload = await readJson(response)
    if (!response.ok) {
      throw new AiConnectionsRequestError(payload, response.status, context)
    }
    return payload as T
  }

  const providerPath = (provider: AiConnectionsProvider): string => {
    assertProvider(provider)
    return `/api/ai/gateway/providers/${provider}`
  }
  const requestConnect = async (
    provider: AiConnectionsProvider,
    path: string,
    method: 'GET' | 'POST',
    body?: Record<string, unknown>,
  ): Promise<AiConnectAttempt> => {
    const payload = await request<unknown>(`${providerPath(provider)}${path}`, method, body, { provider })
    return parseConnectAttempt(payload, provider)
  }

  const requestGatewayModels = async (): Promise<unknown[]> => {
    const payload = await request<unknown>('/v1/models', 'GET')
    if (!isRecord(payload) || !Array.isArray(payload.data)) {
      throw new Error('AI Connection returned an invalid Gateway model catalog response')
    }
    return payload.data
  }
  const listGatewayModels = async (): Promise<AiGatewayModel[]> => {
    return (await requestGatewayModels()).map(parseGatewayModel).filter(isDefined)
  }

  const podBinding = normalizeAiConnectionsPodBase(podBaseUrl)
  const client: AiConnectionsClient = {
    webId,
    apiBase,
    // Immutable by construction: a non-configurable accessor over the SAME
    // normalized binding that is sent on the wire, so the stated Pod and the
    // request Pod can never differ. Only this property is pinned; the rest of
    // the client stays a normal, extensible object (decoration and spies work).
    get podBaseUrl(): string { return podBinding },

    /**
     * Key management exists only when the host assembled this client with the
     * Account capability. Declaring it is what lets the page say "unsupported"
     * instead of issuing a request it already knows must fail.
     */
    gatewayKeyManagement: Boolean(clientCredentials),

    getServiceAccess() {
      return request<unknown>('/api/applets/service-access/ai-connections', 'GET')
    },

    async listProviders(options) {
      const filter = options?.custody ? `?${new URLSearchParams({ custody: options.custody })}` : ''
      const payload = await request<{ data?: unknown[] }>(`/api/ai/providers${filter}`, 'GET')
      return Array.isArray(payload.data) ? parseProviderSummaries(payload.data) : []
    },

    /**
     * The deployment's own read-only directory from the same response.
     *
     * `listProviders` must keep answering strictly in the Pod vocabulary, so the
     * declared rows are read here, where a deployment id is expected. The two
     * lists are independent on purpose: whichever one fails or is empty, the
     * other still describes what it owns.
     */
    async listBuiltinProviders() {
      const payload = await request<{ data?: unknown[] }>('/api/ai/providers', 'GET')
      // One envelope rule for every caller. A response that is not a directory
      // reads as "none here" on this route (unchanged client behaviour); the
      // hosted adapter keeps the stricter `undefined` -> failure distinction.
      return parseBuiltinProviderDirectory(payload) ?? []
    },

    async listAuthorizationMethods() {
      const response = await authenticatedFetch(`${apiBase}/api/ai/connections/authorization-methods`, {
        method: 'GET',
        credentials: 'omit',
        mode: 'cors',
        headers: { accept: 'application/json' },
      })
      if (response.status === 404) return []
      const payload = await readJson(response)
      if (!response.ok) {
        throw new AiConnectionsRequestError(payload, response.status)
      }
      return isRecord(payload) && Array.isArray(payload.data)
        ? payload.data.map(parseAuthorizationMethodsSummary).filter(isDefined)
        : []
    },

    listModels: listGatewayModels,
    listGatewayModels,

    async listGatewayCatalogModels() {
      return (await requestGatewayModels()).map(parseGatewayCatalogModel).filter(isDefined)
    },

    async listGatewayKeys() {
      const entries = await accountCredentials().list()
      return entries
        // The Account can own credentials for several WebIDs; this page only
        // ever shows the selected authenticated identity's rows.
        .filter((entry) => entry.webId === webId)
        .map((entry) => accountEntryRecord(entry, { fingerprint: observedFingerprints.get(entry.clientId) }))
    },

    async createGatewayKey(input) {
      const issued = await accountCredentials().create({ name: input.name, webId })
      const fingerprint = await apiKeyFingerprint(issued.apiKey)
      if (fingerprint) observedFingerprints.set(issued.clientId, fingerprint)
      return {
        plaintext: issued.apiKey,
        record: {
          ...accountEntryRecord(
            { clientId: issued.clientId, label: input.name, resource: issued.resource, webId },
            { name: input.name, fingerprint },
          ),
          // The wrapper exists right now, in this session: this row is not the
          // "cannot show it again" case the plain list row is.
          plaintextAvailable: undefined,
          ...(input.appliedTo ? { appliedTo: input.appliedTo } : {}),
        },
      }
    },

    async deleteGatewayKey(keyId) {
      const credentials = accountCredentials()
      const target = (await credentials.list())
        .find((entry) => entry.clientId === keyId && entry.webId === webId)
      // The Account is the only key index, so a credential it no longer lists is
      // a fact the caller reports, not a Pod record this client can recreate.
      if (!target) throw new AiConnectionsRequestError({ code: 'account_client_credential_not_found' }, 0)
      await credentials.revoke({ clientId: target.clientId, resource: target.resource, webId })
    },

    async beginConnect(provider, mode, options) {
      return await requestConnect(
        provider,
        '/connect/begin',
        'POST',
        compactObject({
          mode,
          offeringId: options?.offeringId,
          authorizationMethodId: options?.authorizationMethodId,
          credentialId: options?.credentialId,
        }),
      )
    },

    connectStatus(provider, attempt) {
      if (!attempt.attemptId) {
        throw new Error('Connect attempt id is required')
      }
      const query = new URLSearchParams({
        state: attempt.state ?? '',
        signature: attempt.signature ?? '',
      })
      if (attempt.mode) query.set('mode', attempt.mode)
      return requestConnect(
        provider,
        `/connect/status/${encodeURIComponent(attempt.attemptId)}?${query}`,
        'GET',
      )
    },

    completeApiKey(provider, attempt, apiKey, accountLabel, baseUrl) {
      return requestConnect(
        provider,
        '/connect/complete-api-key',
        'POST',
        compactObject({
          attemptId: attempt.attemptId,
          state: attempt.state,
          signature: attempt.signature,
          offeringId: attempt.offeringId,
          apiKey,
          accountLabel,
          baseUrl,
        }),
      )
    },

    pollDevice(provider, attempt) {
      return requestConnect(
        provider,
        '/connect/poll',
        'POST',
        compactObject({
          mode: attempt.mode,
          attemptId: attempt.attemptId,
          state: attempt.state,
          signature: attempt.signature,
          offeringId: attempt.offeringId,
        }),
      )
    },

    cancelConnect(provider, attempt) {
      return requestConnect(
        provider,
        '/connect/cancel',
        'POST',
        compactObject({
          mode: attempt.mode,
          attemptId: attempt.attemptId,
          state: attempt.state,
          signature: attempt.signature,
          offeringId: attempt.offeringId,
        }),
      )
    },

    refreshOAuthCredential(provider, credentialId, refreshToken, expectedVersion, offeringId, mode) {
      return requestConnect(provider, '/connect/refresh', 'POST', {
        credentialId,
        refreshToken,
        expectedVersion,
        ...(offeringId ? { offeringId } : {}),
        ...(mode ? { mode } : {}),
      })
    },

    async disconnect(provider, credentialId) {
      const query = credentialId
        ? `?${new URLSearchParams({ credentialId })}`
        : ''
      const payload = await request<{ record?: unknown }>(
        `${providerPath(provider)}/connect${query}`,
        'DELETE',
      )
      return parseCredential(payload.record)
    },

    async createApiKeyCredential(provider, input) {
      const payload = await request<{ credential?: unknown }>(
        `/api/ai/providers/${provider}/credentials/api-key`,
        'POST',
        compactObject({ ...input }),
        { provider },
      )
      const credential = parseProviderCredentialSummary(payload.credential)
      if (!credential) {
        throw new Error('AI Connection returned an invalid Provider credential')
      }
      return credential
    },

    async createLocalCredential(provider, input) {
      const payload = await request<{ credential?: unknown }>(
        `/api/ai/providers/${provider}/credentials/local`,
        'POST',
        compactObject(input),
        { provider },
      )
      const credential = parseProviderCredentialSummary(payload.credential)
      if (!credential) throw new Error('AI Connection returned an invalid Provider credential')
      return credential
    },

    async updateProviderCredential(provider, credentialId, input) {
      const payload = await request<{ credential?: unknown }>(
        `/api/ai/providers/${provider}/credentials/${encodeURIComponent(credentialId)}`,
        'PATCH',
      compactObject({ ...input }),
        { provider },
      )
      const credential = parseProviderCredentialSummary(payload.credential)
      if (!credential) {
        throw new Error('AI Connection returned an invalid Provider credential')
      }
      return credential
    },

    async deleteProviderCredential(provider, credentialId) {
      const payload = await request<{ credential?: unknown }>(
        `/api/ai/providers/${provider}/credentials/${encodeURIComponent(credentialId)}`,
        'DELETE',
        undefined,
        { provider },
      )
      return parseProviderCredentialSummary(payload.credential)
    },

    async testProviderCredential(provider, input) {
      const payload = await request<{ result?: unknown }>(
        `/api/ai/providers/${provider}/credentials/test`,
        'POST',
        compactObject({ ...input }),
        { provider },
      )
      return sanitizePublicObject(payload.result)
    },

    quota(provider, refresh = false, input) {
      const query = !refresh && input?.credentialIri
        ? `?credentialIri=${encodeURIComponent(input.credentialIri)}${input.offeringId ? `&offeringId=${encodeURIComponent(input.offeringId)}` : ''}`
        : ''
      return request<AiQuotaSnapshot>(
        `${providerPath(provider)}/quota/${refresh ? 'refresh' : 'status'}${query}`,
        refresh ? 'POST' : 'GET',
        refresh ? compactObject({ offeringId: input?.offeringId, credentialId: input?.credentialId, credentialIri: input?.credentialIri }) : undefined,
        { provider },
      )
    },

    quotaFromSecret(provider, input) {
      return request<AiQuotaSnapshot>(
        `${providerPath(provider)}/quota/refresh`,
        'POST',
        compactObject(input),
        { provider },
      )
    },

    async discoverModels(provider, input) {
      const payload = await request<unknown>(
        `${providerPath(provider)}/models/refresh`,
        'POST',
        compactObject({ ...input }),
        { provider, authMode: input?.authMode },
      )
      return parseModelDiscovery(payload, provider)
    },

    async saveProviderModel(provider, model) {
      const payload = await request<{ data?: unknown }>(
        providerPath(provider) + '/models',
        'POST',
        compactObject({
          id: model.id,
          displayName: model.displayName,
          inputModalities: model.inputModalities,
          outputModalities: model.outputModalities,
          capabilities: model.capabilities,
        }),
        { provider },
      )
      return parseCustomModelList(payload.data)
    },

    async deleteProviderModel(provider, modelId) {
      const payload = await request<{ data?: unknown }>(
        `${providerPath(provider)}/models/${encodeURIComponent(modelId)}`,
        'DELETE',
        undefined,
        { provider },
      )
      return parseCustomModelList(payload.data)
    },
  }
  Object.defineProperty(client, 'podBaseUrl', { enumerable: true, configurable: false })
  return client
}
