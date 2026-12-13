import { initializeBrowserSparql } from '../solid/initializeBrowserSparql';
import {
  type SolidDatabase,
  type InferInsertData,
  type PodColumn,
} from '@undefineds.co/drizzle-solid';
import {
  aiModelResource,
  filterAIModelCapabilityUris,
  toAIModelCapabilityName,
  toAIModelClassName,
  toAIModelClassUri,
  withAIModelClassDefaultCapabilities,
  aiProviderResource,
  credentialDescriptor,
  credentialResource,
} from '@undefineds.co/models';
import {
  CUSTOM_DEFAULT_OFFERINGS,
  canChangeCredentialOffering,
  credentialMigrationEndpoint,
  credentialOfferingMetadata,
  isCredentialMigrationEndpoint,
  customCompatibilityValue,
  defaultOfferingFor,
  offeringBaseUrl,
  providerOfferings,
  storedOfferingIdFor,
} from '@undefineds.co/ai-connections/provider-catalog';
import { providerDisplayName } from '@undefineds.co/ai-connections';
import {
  AI_CONNECTIONS_PROVIDERS,
  type AiConnectionsProvider,
  type AiGatewayModel,
  type AiProviderCredentialSummary,
  type AiProviderOffering,
  type AiProviderSummary,
} from '@undefineds.co/ai-connections/client';
import {
  credentialProviderRelation,
  credentialRowKeyFor,
  credentialSecretEnvelope,
  customCredentialProviderRelation,
  decodeCredentialSecret,
  providerResourceKey,
  providerResourceReference,
} from '@undefineds.co/ai-connections/client';
import type {
  AiConnectionsHostModelConnection,
  AiConnectionsModelSelection,
  AiConnectionsPodStore,
} from '@undefineds.co/extension-sdk/web';
import { listPodConnectionModelSelections, savePodConnectionModelSelection } from '../../../src/shared/pod-connection-model-selections';

// Keep the Pod adapter tolerant while consumers roll from an older compiled
// client package; the source catalog includes newer providers before every
// workspace consumer has rebuilt its dist tuple.
const POD_PROVIDERS = Array.from(new Set([...AI_CONNECTIONS_PROVIDERS, 'zhipu', 'ollama', 'custom'])) as AiConnectionsProvider[];

const oauthCredentialSaves = new WeakMap<SolidDatabase, Promise<void>>();

/**
 * The document the credential table lives in, taken from the models storage
 * descriptor (`/settings/credentials.ttl`) so the layout stays declared once.
 */
const CREDENTIAL_DOCUMENT_ID = credentialDescriptor.storage.base.slice(
  credentialDescriptor.storage.base.lastIndexOf('/') + 1,
);

/** The document a row id belongs to: `providers/openai.ttl#this` → `providers/openai.ttl`. */
function documentIdOfRow(rowId: string): string {
  const hash = rowId.indexOf('#');
  return hash < 0 ? rowId : rowId.slice(0, hash);
}

/**
 * The exact RDF subject the database read for a row, when it reported one.
 *
 * `id` is the ORM's base-relative projection and is not always lossless: a
 * custom provider instance document encodes the credential key into its file
 * name (`custom-instance-credentials.ttl%23<credential>.ttl`), and the generic
 * id-template parser decodes that `%23` into a second fragment separator. The
 * exact subject (`@id`/`subject`) is the physical identity and keeps the
 * delimiter, so it is the authority for reads and updates of existing rows.
 */
function exactRowIri(row: Record<string, unknown>): string | undefined {
  for (const key of ['@id', 'subject', 'uri']) {
    const value = stringValue(row[key]);
    if (value && /^https?:\/\//iu.test(value)) return value;
  }
  return undefined;
}

/** Convert an exact subject IRI into the base-relative id its table declares. */
function resourceIdFromExactIri(
  resource: typeof aiProviderResource | typeof aiModelResource | typeof credentialResource,
  podUrl: string,
  iri: string,
): string | undefined {
  const podRoot = podUrl.endsWith('/') ? podUrl : `${podUrl}/`;
  if (!iri.startsWith(podRoot)) return undefined;
  const relative = iri.slice(podRoot.length);
  const tableBase = (resource.getResourcePath?.() ?? '').replace(/^\/+/u, '');
  if (!tableBase || !relative.startsWith(tableBase)) return undefined;
  const id = relative.slice(tableBase.length);
  // Bind the id back through the table's own mapping: only a subject this
  // declared storage layout produces may become a resource id.
  return resource.buildIri(podUrl, { id } as never) === iri ? id : undefined;
}

/**
 * The exact physical resource id of a model row, or `undefined` when the read
 * reported a subject this table does not own.
 *
 * `id` is the ORM's decoded projection and is only used for rows that reported
 * no exact subject at all. A foreign subject must never degrade to that
 * projection: the projection names a different local document, so using it
 * would turn a read outside this Pod's provider table into a write to an
 * unrelated resource.
 */
function modelRowResourceId(row: Record<string, unknown>, podUrl: string): string | undefined {
  const exact = exactRowIri(row);
  return exact ? resourceIdFromExactIri(aiModelResource, podUrl, exact) : stringValue(row.id);
}

/** Resolve an exact model key emitted by this Pod adapter back to its own table. */
export function podModelReference(podUrl: string, resourceId: string): string | undefined {
  if (!aiModelResource.parseRef(resourceId)) return undefined;
  const iri = aiModelResource.buildIri(podUrl, { id: resourceId });
  return resourceIdFromExactIri(aiModelResource, podUrl, iri) === resourceId ? iri : undefined;
}

/** The model key a row names, read from its exact resource id when available. */
function modelRowKey(row: Record<string, unknown>, podUrl: string): string | undefined {
  const reference = modelRowResourceId(row, podUrl);
  if (!reference) return undefined;
  return modelKeyFromResourceId(reference)
    ?? modelKeyFromRowId(reference, stringValue(row.isProvidedBy) ?? '');
}

/**
 * Collapse the ORM's per-class rows for one subject into one physical model
 * row. A model with an RDF class and a capability shares a single subject; the
 * adapter-facing catalog is one entry per resource.
 *
 * Rows whose subject is outside this Pod's provider table are not this
 * adapter's models, so they are never projected into the catalog.
 */
function mergeModelRows(rows: Record<string, unknown>[], podUrl: string): Record<string, unknown>[] {
  const merged = new Map<string, Record<string, unknown>>();
  for (const row of rows) {
    const exact = exactRowIri(row);
    const resourceId = modelRowResourceId(row, podUrl);
    if (exact && !resourceId) continue;
    const key = exact ?? resourceId ?? JSON.stringify(row);
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, { ...row });
      continue;
    }
    for (const [column, value] of Object.entries(row)) {
      if (value === undefined) continue;
      if (column === 'rdfType' || column === 'capabilities') {
        existing[column] = [...new Set([...stringListValue(existing[column]), ...stringListValue(value)])];
        continue;
      }
      if (column === 'status' && (existing[column] === 'unavailable' || existing[column] === undefined)) {
        existing[column] = value;
        continue;
      }
      if (existing[column] === undefined) existing[column] = value;
    }
  }
  return [...merged.values()];
}

async function updateModelRow(
  database: SolidDatabase,
  row: Record<string, unknown>,
  podUrl: string,
  patch: Record<string, unknown>,
): Promise<void> {
  const exact = exactRowIri(row);
  if (exact) {
    // Only a subject bound to this Pod and this table may become a mutation
    // target. The row's decoded projection is not a substitute.
    const exactId = resourceIdFromExactIri(aiModelResource, podUrl, exact);
    if (!exactId) throw new Error('model_row_subject_outside_pod');
    if (typeof database.updateByIri === 'function') {
      await database.updateByIri(aiModelResource, exact, patch as never);
      return;
    }
    await database.updateById(aiModelResource, exactId, patch as never);
    return;
  }
  const id = stringValue(row.id);
  if (!id) throw new Error('model_row_id_missing');
  await database.updateById(aiModelResource, id, patch as never);
}

/**
 * Whether a provider row is the exact provider resource a relation names.
 *
 * Custom provider documents encode the credential key into the file name
 * (`custom-instance-credentials.ttl%23<credential>.ttl`), so two members share
 * the same decoded document prefix. When the read reported the exact subject,
 * that subject - not the decoded projection - decides identity.
 */
function providerRowMatches(
  row: Record<string, unknown>,
  expectedProviderId: string,
  podUrl: string,
): boolean {
  const exact = exactRowIri(row);
  if (exact) {
    return exact === absoluteResourceIri(aiProviderResource, podUrl, expectedProviderId);
  }
  return providerRelationMatches(stringValue(row.id), expectedProviderId);
}

export interface CreateXpodAiConnectionsPodStoreInput {
  database: SolidDatabase;
  authenticatedFetch?: typeof fetch;
  webId: string;
  podUrl: string;
}

export function createXpodAiConnectionsPodStore(
  input: CreateXpodAiConnectionsPodStoreInput,
): AiConnectionsPodStore {
  initializeBrowserSparql();
  const settingsSparqlEndpoint = new URL('settings/-/sparql', input.podUrl).toString();
  credentialResource.setSparqlEndpoint(settingsSparqlEndpoint);
  aiProviderResource.setSparqlEndpoint(settingsSparqlEndpoint);
  aiModelResource.setSparqlEndpoint(settingsSparqlEndpoint);
  return {
    /**
     * `settings/credentials.ttl`: the document the credential rows live in, and
     * therefore the live-update topic of the credentials table. The document
     * name comes from the models storage descriptor, not from a second copy of
     * the layout kept here.
     */
    credentialsTableDocument() {
      return credentialResource.buildIri(input.podUrl, { id: CREDENTIAL_DOCUMENT_ID });
    },
    /**
     * `providers/<provider>.ttl`: the provider's own row plus its model rows.
     * A custom provider instance owns its own document, so its instance id
     * selects that document.
     */
    providerTableDocument(provider, instanceId) {
      const normalizedProvider = providerValue(provider);
      if (!normalizedProvider) throw new Error('unsupported_provider');
      const rowId = normalizedProvider === 'custom' && instanceId
        ? providerResourceIdForCustomCredential(instanceId)
        : providerResourceId(normalizedProvider);
      return aiProviderResource.buildIri(input.podUrl, { id: documentIdOfRow(rowId) });
    },
    async listModels() {
      await input.database.init?.(aiModelResource);
      const rows = mergeModelRows(await input.database
        .select()
        .from(aiModelResource)
        .execute() as Record<string, unknown>[], input.podUrl);
      return rows.map((row) => modelSummaryFromRow(row, input.podUrl)).filter(isDefined);
    },
    async listProviders(hostConnections = []) {
      await input.database.init?.(credentialResource, aiProviderResource, aiModelResource);
      const credentialRows = await input.database
        .select()
        .from(credentialResource)
        .execute() as Record<string, unknown>[];
      const providerRows = await input.database
        .select()
        .from(aiProviderResource)
        .execute() as Record<string, unknown>[];
      const modelRows = mergeModelRows(await input.database
        .select()
        .from(aiModelResource)
        .execute() as Record<string, unknown>[], input.podUrl);
      const selections = await listPodConnectionModelSelections(input.database, input.podUrl);
      return providerSummariesFromPodRows(input, credentialRows, providerRows, modelRows, selections, hostConnections);
    },
    async createApiKeyCredential(provider, values) {
      const normalizedProvider = providerValue(provider);
      if (!normalizedProvider) throw new Error('unsupported_provider');
      await input.database.init?.(credentialResource, aiProviderResource);
      const requestedId = stringValue(values.id);
      const id = requestedId ?? credentialResource.buildId({ id: credentialRowKeyFor(normalizedProvider, 'apiKey') });
      const version = 1;
      const offeringId = storedOfferingIdFor(
        normalizedProvider,
        values.offeringId ?? defaultOfferingFor(normalizedProvider, 'apiKey'),
      );
      const baseUrl = values.baseUrl ?? offeringBaseUrl(normalizedProvider, offeringId);
      const proxyUrl = normalizeProxyUrl(values.proxyUrl);
      const row = {
        id,
        provider: normalizedProvider === 'custom'
          ? providerResourceIdForCustomCredential(id)
          : providerResourceId(normalizedProvider),
        service: 'ai',
        authMode: 'apiKey',
        offeringId,
        status: 'active',
        accountLabel: values.label,
        label: values.label,
        baseUrl,
        proxyUrl,
        keyVersion: String(version),
        reauthRequired: false,
        encryptedSecret: plaintextEnvelope(input, normalizedProvider, id, {
          type: 'apiKey',
          apiKey: values.apiKey,
        }),
        encryptionAlgorithm: 'PLAINTEXT',
        metadata: {
          ...credentialOfferingMetadata({ offeringId, baseUrl, priority: values.priority }),
          ...(values.compatibility ? { compatibility: values.compatibility } : {}),
        },
      };
      await writeCreatedCredentialRow(input, id, row, requestedId !== undefined);
      return credentialSummaryFromRow(input, normalizedProvider, row)!;
    },
    async createLocalCredential(provider, values) {
      const normalizedProvider = providerValue(provider);
      if (!normalizedProvider) throw new Error('unsupported_provider');
      await input.database.init?.(credentialResource, aiProviderResource);
      const requestedId = stringValue(values.id);
      const id = requestedId ?? credentialResource.buildId({ id: credentialRowKeyFor(normalizedProvider, 'local') });
      const offeringId = storedOfferingIdFor(
        normalizedProvider,
        values.offeringId ?? defaultOfferingFor(normalizedProvider, 'local'),
      );
      const baseUrl = values.baseUrl ?? offeringBaseUrl(normalizedProvider, offeringId);
      const row = {
        id,
        provider: providerResourceId(normalizedProvider),
        service: 'ai',
        authMode: 'local',
        offeringId,
        status: 'active',
        accountLabel: values.label ?? 'Local',
        label: values.label ?? 'Local',
        baseUrl,
        keyVersion: '1',
        reauthRequired: false,
        encryptedSecret: plaintextEnvelope(input, normalizedProvider, id, { type: 'local' }),
        encryptionAlgorithm: 'PLAINTEXT',
        metadata: credentialOfferingMetadata({ offeringId, baseUrl, priority: values.priority }),
      };
      await writeCreatedCredentialRow(input, id, row, requestedId !== undefined);
      return credentialSummaryFromRow(input, normalizedProvider, row)!;
    },
    async saveOAuthCredential(provider, values) {
      const normalizedProvider = providerValue(provider);
      if (!normalizedProvider) throw new Error('unsupported_provider');
      const previous = oauthCredentialSaves.get(input.database) ?? Promise.resolve();
      const saving = previous.then(async () => {
        await input.database.init?.(credentialResource, aiProviderResource);
        const offeringId = storedOfferingIdFor(
          normalizedProvider,
          values.offeringId ?? defaultOfferingFor(normalizedProvider, 'deviceCode'),
        );
        const rows = await input.database.select().from(credentialResource).execute() as Record<string, unknown>[];
        const current = rows.find((row) => {
          const summary = credentialSummaryFromRow(input, normalizedProvider, row);
          if (!summary || (summary.authMode !== 'deviceCode' && summary.authMode !== 'oauth')
            || canonicalOfferingIdFor(normalizedProvider, summary.offeringId)
              !== canonicalOfferingIdFor(normalizedProvider, offeringId)
            || (row.status !== 'active' && row.status !== 'disabled')) return false;
          const secret = parsePlaintextSecret(input, normalizedProvider, summary.id, row.encryptedSecret);
          return matchesOAuthIdentity(values, objectValue(row.metadata), secret);
        });
        const currentSummary = current && credentialSummaryFromRow(input, normalizedProvider, current);
        const currentMetadata = objectValue(current?.metadata);
        const currentSecret = currentSummary && parsePlaintextSecret(input, normalizedProvider, currentSummary.id, current?.encryptedSecret);
        const id = currentSummary?.id ?? credentialResource.buildId({ id: `${normalizedProvider}-oauth-${crypto.randomUUID()}` });
        const accountLabel = values.accountLabel ?? 'OAuth';
        const accountId = values.accountId ?? stringValue(currentMetadata?.accountId) ?? stringValue(currentSecret?.accountId);
        const accountSubject = values.accountSubject ?? stringValue(currentMetadata?.authoritativeSubject) ?? stringValue(currentSecret?.accountSubject) ?? stringValue(currentSecret?.authoritativeSubject);
        const row = {
          ...current,
          id,
          provider: providerResourceId(normalizedProvider),
          service: 'ai',
          authMode: 'deviceCodeOAuth',
          offeringId,
          status: currentSummary?.enabled === false ? 'disabled' : 'active',
          accountLabel: current?.accountLabel ?? accountLabel,
          label: current?.label ?? accountLabel,
          expiresAt: values.expiresAt,
          scopes: values.scope ? values.scope.split(/\s+/u).filter(Boolean) : undefined,
          keyVersion: String((currentSummary?.version ?? 0) + 1),
          reauthRequired: false,
          failCount: 0, lastFailureCode: null, lastFailureAt: null, rateLimitResetAt: null,
          encryptedSecret: plaintextEnvelope(input, normalizedProvider, id, {
            type: 'deviceCodeOAuth',
            accessToken: values.accessToken,
            refreshToken: values.refreshToken,
            expiresAt: values.expiresAt,
            scope: values.scope,
            idToken: values.idToken,
            accountId,
            accountSubject,
            accountLabel: values.accountLabel,
            offeringId,
            authorizationMethodId: values.authorizationMethodId,
          }),
          encryptionAlgorithm: 'PLAINTEXT',
          metadata: {
            ...currentMetadata,
            ...credentialOfferingMetadata({
              offeringId,
              priority: currentSummary?.priority,
              enabled: currentSummary?.enabled,
              health: 'healthy',
            }),
            authoritativeSubject: accountSubject,
            accountId,
            authorizationMethodId: values.authorizationMethodId,
          },
        };
        if (current) {
          const patch: Record<string, unknown> = { ...row };
          delete patch.id;
          const updated = await input.database.updateById(credentialResource, id, patch as never);
          if (!updated) throw new Error('credential_version_conflict');
        } else {
          await input.database.insert(credentialResource).values(row as never).execute();
        }
        return credentialSummaryFromRow(input, normalizedProvider, row)!;
      });
      oauthCredentialSaves.set(input.database, saving.then(() => undefined, () => undefined));
      return saving;
    },
    async updateOAuthCredential(provider, credentialId, expectedVersion, values) {
      const normalizedProvider = providerValue(provider);
      if (!normalizedProvider) throw new Error('unsupported_provider');
      await input.database.init?.(credentialResource, aiProviderResource);
      const current = await input.database.findById(credentialResource, credentialId) as Record<string, unknown> | null;
      const summary = current && credentialSummaryFromRow(input, normalizedProvider, current);
      if (!current || !summary || summary.authMode !== 'deviceCode') throw new Error('oauth_credential_not_found');
      if (summary.version !== expectedVersion) throw new Error('credential_version_conflict');
      const currentSecret = parsePlaintextSecret(input, normalizedProvider, credentialId, current.encryptedSecret);
      const accountId = values.accountId ?? stringValue(objectValue(current.metadata)?.accountId) ?? stringValue(currentSecret?.accountId);
      const accountSubject = values.accountSubject ?? stringValue(objectValue(current.metadata)?.authoritativeSubject)
        ?? stringValue(currentSecret?.accountSubject) ?? stringValue(currentSecret?.authoritativeSubject);
      const offeringId = storedOfferingIdFor(normalizedProvider, values.offeringId ?? summary.offeringId);
      const patch = {
        expiresAt: values.expiresAt,
        scopes: values.scope ? values.scope.split(/\s+/u).filter(Boolean) : undefined,
        keyVersion: String(expectedVersion + 1),
        reauthRequired: false,
        failCount: 0, lastFailureCode: null, lastFailureAt: null, rateLimitResetAt: null,
        status: 'active',
        encryptedSecret: plaintextEnvelope(input, normalizedProvider, credentialId, {
          type: 'deviceCodeOAuth',
          accessToken: values.accessToken,
          refreshToken: values.refreshToken,
          expiresAt: values.expiresAt,
          scope: values.scope,
          idToken: values.idToken,
          accountId,
          accountSubject,
          accountLabel: values.accountLabel ?? stringValue(current.accountLabel),
          offeringId,
          authorizationMethodId: values.authorizationMethodId
            ?? stringValue(objectValue(current.metadata)?.authorizationMethodId),
        }),
        accountLabel: values.accountLabel ?? stringValue(current.accountLabel),
        label: values.accountLabel ?? stringValue(current.label),
        offeringId,
        metadata: {
          ...objectValue(current.metadata),
          ...credentialOfferingMetadata({ offeringId, health: 'healthy' }),
          authoritativeSubject: accountSubject,
          accountId,
          authorizationMethodId: values.authorizationMethodId
            ?? stringValue(objectValue(current.metadata)?.authorizationMethodId),
        },
      };
      const updated = await input.database.updateById(credentialResource, credentialId, patch as never);
      if (!updated) throw new Error('credential_version_conflict');
      return credentialSummaryFromRow(input, normalizedProvider, updated as Record<string, unknown>)!;
    },
    async updateProviderCredential(provider, credentialId, values) {
      const normalizedProvider = providerValue(provider);
      if (!normalizedProvider) throw new Error('unsupported_provider');
      await input.database.init?.(credentialResource, aiProviderResource);
      const current = await input.database.findById(credentialResource, credentialId) as Record<string, unknown> | null;
      const summary = current && credentialSummaryFromRow(input, normalizedProvider, current);
      if (!current || !summary) throw new Error('credential_not_found');
      if (summary.version !== values.expectedVersion) throw new Error('credential_version_conflict');
      if (values.apiKey !== undefined && (summary.authMode !== 'apiKey'
        || typeof values.apiKey !== 'string' || !values.apiKey.trim())) {
        throw new Error('invalid_api_key_replacement');
      }
      const nextOffering = values.offeringId === undefined ? undefined
        : providerOfferings(normalizedProvider).find((offering) => offering.id === values.offeringId && offering.authModes?.includes('apiKey'));
      if (values.offeringId !== undefined && (summary.authMode !== 'apiKey' || !nextOffering
        || !canChangeCredentialOffering(normalizedProvider, summary.offeringId!, nextOffering.id))) {
        throw new Error('invalid_credential_offering');
      }
      // A declared transition keeps the stored secret, so it may only happen when the
      // credential already addresses the target offering's own endpoint. Comparing the
      // effective endpoint (the one this edit keeps) rejects a relabel that would send
      // the key to a different authority or a narrower path.
      const migrationEndpoint = values.offeringId !== undefined && summary.offeringId !== values.offeringId
        ? credentialMigrationEndpoint(normalizedProvider, summary.offeringId!, values.offeringId)
        : undefined;
      if (migrationEndpoint && !isCredentialMigrationEndpoint(
        values.baseUrl
          ?? stringValue(current.baseUrl)
          ?? stringValue(objectValue(current.metadata)?.baseUrl),
        migrationEndpoint,
      )) {
        throw new Error('invalid_credential_offering_endpoint');
      }
      const replaceKey = values.apiKey !== undefined
        && parsePlaintextSecret(input, normalizedProvider, credentialId, current.encryptedSecret)?.apiKey !== values.apiKey;
      const metadata = {
        ...objectValue(current.metadata),
        ...(nextOffering ? { offeringId: nextOffering.id } : {}),
        ...(values.priority === undefined ? {} : { priority: values.priority }),
        ...(values.enabled === undefined ? {} : { enabled: values.enabled }),
        ...(values.baseUrl === undefined ? {} : { baseUrl: values.baseUrl }),
        ...(values.proxyUrl === undefined ? {} : { proxyUrl: normalizeProxyUrl(values.proxyUrl) }),
        ...(replaceKey ? { health: 'unknown' } : {}),
      };
      const patch = {
        ...(nextOffering ? { offeringId: nextOffering.id } : {}),
        ...(values.label === undefined ? {} : { accountLabel: values.label, label: values.label }),
        ...(values.baseUrl === undefined ? {} : { baseUrl: values.baseUrl }),
        ...(values.proxyUrl === undefined ? {} : { proxyUrl: normalizeProxyUrl(values.proxyUrl) }),
        ...(values.enabled === undefined ? {} : { status: values.enabled ? 'active' : 'disabled' }),
        ...(replaceKey ? {
          encryptedSecret: plaintextEnvelope(input, normalizedProvider, credentialId, { type: 'apiKey', apiKey: values.apiKey }),
          encryptionAlgorithm: 'PLAINTEXT',
          reauthRequired: false,
          failCount: 0, lastFailureCode: null, lastFailureAt: null, rateLimitResetAt: null,
        } : {}),
        keyVersion: String(summary.version + 1),
        metadata,
      };
      const updated = await input.database.updateById(credentialResource, credentialId, patch as never);
      if (!updated) throw new Error('credential_update_failed');
      const persisted = credentialSummaryFromRow(input, normalizedProvider, updated as Record<string, unknown>);
      if (!persisted) throw new Error('credential_update_failed');
      return persisted;
    },
    async markCredentialHealth(provider, credentialId, health, expectedVersion) {
      const normalizedProvider = providerValue(provider);
      if (!normalizedProvider) throw new Error('unsupported_provider');
      await input.database.init?.(credentialResource);
      const current = await input.database.findById(credentialResource, credentialId) as Record<string, unknown> | null;
      const summary = current && credentialSummaryFromRow(input, normalizedProvider, current);
      if (!current || !summary) throw new Error('credential_not_found');
      if (summary.version !== expectedVersion) throw new Error('credential_version_conflict');
      const updated = await input.database.updateById(credentialResource, credentialId, {
        keyVersion: String(summary.version + 1),
        metadata: { ...objectValue(current.metadata), health },
        ...(health === 'healthy' ? { failCount: 0, lastFailureCode: null, lastFailureAt: null, rateLimitResetAt: null, reauthRequired: false } : {}),
      } as never);
      if (!updated) throw new Error('credential_update_failed');
      const persisted = credentialSummaryFromRow(input, normalizedProvider, updated as Record<string, unknown>);
      if (!persisted) throw new Error('credential_update_failed');
      return persisted;
    },
    async deleteProviderCredential(provider, credentialId) {
      const normalizedProvider = providerValue(provider);
      if (!normalizedProvider) throw new Error('unsupported_provider');
      await input.database.init?.(credentialResource, aiProviderResource);
      const current = await input.database.findById(credentialResource, credentialId) as Record<string, unknown> | null;
      const summary = current && credentialSummaryFromRow(input, normalizedProvider, current);
      if (!summary) return undefined;
      await input.database.deleteById(credentialResource, credentialId);
      return summary;
    },
    async readCredentialSecret(provider, credentialId) {
      const normalizedProvider = providerValue(provider);
      if (!normalizedProvider) throw new Error('unsupported_provider');
      const current = await input.database.findById(credentialResource, credentialId) as Record<string, unknown> | null;
      if (!current || !credentialSummaryFromRow(input, normalizedProvider, current)) {
        throw new Error('credential_not_found');
      }
      const secret = parsePlaintextSecret(input, normalizedProvider, credentialId, current.encryptedSecret);
      if (!secret) throw new Error('credential_secret_unavailable');
      return secret;
    },
    saveDiscoveredModels: (provider, credentialId, models) =>
      persistDiscoveredModels(input, provider, credentialId, models, 'replace'),
    upsertDiscoveredModels: (provider, credentialId, models) =>
      persistDiscoveredModels(input, provider, credentialId, models, 'upsert'),
    async saveModelSelection(provider, selections, credentialId, hostConnection) {
      const normalizedProvider = providerValue(provider);
      if (!normalizedProvider) throw new Error('unsupported_provider');
      // A scoped pick is the credential's own selection, stored as its own
      // relation document. The provider-level links are the unscoped selection
      // and are left alone: one credential changing its picks must not rewrite
      // what another credential (or the provider default) selected.
      if (credentialId && normalizedProvider !== 'custom') {
        await input.database.init?.(credentialResource, aiModelResource);
        let connectionRef: string | undefined;
        let scopedProviderId = providerResourceId(normalizedProvider);
        if (hostConnection) {
          if (hostConnection.provider !== normalizedProvider || hostConnection.id !== credentialId
            || !/^urn:xpod:execution-host-connection:[a-f0-9]{64}$/u.test(hostConnection.modelSelectionRef)) {
            throw new Error('credential_not_found');
          }
          connectionRef = hostConnection.modelSelectionRef;
        } else {
          const credential = await findCredentialRow(input, credentialId);
          const summary = credential && credentialSummaryFromRow(input, normalizedProvider, credential);
          if (!credential || !summary
            || stringValue(credential.service) !== 'ai'
            || stringValue(credential.status) === 'revoked') {
            throw new Error('credential_not_found');
          }
          connectionRef = credentialSelectionRef(input.podUrl, credential);
          if (!connectionRef || (credentialId !== summary.id && credentialId !== connectionRef)) {
            throw new Error('credential_not_found');
          }
          scopedProviderId = stringValue(credential.provider) ?? scopedProviderId;
        }
        const modelRows = mergeModelRows(await input.database
          .select()
          .from(aiModelResource)
          .execute() as Record<string, unknown>[], input.podUrl);
        const modelRefs = [...new Set(selections.map((selection) =>
          modelSelectionResourceId(
            normalizedProvider,
            selection,
            modelRows,
            scopedProviderId,
            input.podUrl,
          )))].map((modelResourceId) => {
            if (!modelRows.some((row) => modelRowResourceId(row, input.podUrl) === modelResourceId)) {
              throw new Error('invalid_model_selection_resource');
            }
            return aiModelResource.buildIri(input.podUrl, { id: modelResourceId });
          });
        if (!input.authenticatedFetch) throw new Error('model_selection_authenticated_fetch_required');
        await savePodConnectionModelSelection({
          database: input.database,
          fetch: input.authenticatedFetch,
          podUrl: input.podUrl,
          connectionRef,
          modelRefs,
        });
        return;
      }
      await input.database.init?.(aiProviderResource, aiModelResource);
      const scopedCredential = normalizedProvider === 'custom' && credentialId
        ? await findCredentialRow(input, credentialId)
        : null;
      if (normalizedProvider === 'custom' && credentialId && !scopedCredential) {
        throw new Error('credential_not_found');
      }
      const providerId = scopedCredential
        ? providerResourceIdForCredential(normalizedProvider, scopedCredential)
        : providerResourceId(normalizedProvider);
      await ensureProviderResourceRow(input.database, providerId, providerDisplayName(normalizedProvider), input.podUrl);
      const providerRows = await input.database
        .select()
        .from(aiProviderResource)
        .execute() as Record<string, unknown>[];
      const persistedProviderRow = providerRows.find(
        (row) => providerRowMatches(row, providerId, input.podUrl),
      );
      // The exact subject the read reported is the physical provider resource.
      // `row.id` for a custom instance decodes the encoded `#` in the document
      // name, so it must not become the subject of a selection write.
      const persistedProviderId = (persistedProviderRow && exactRowIri(persistedProviderRow))
        ?? providerId;
      const modelRows = mergeModelRows(await input.database
        .select()
        .from(aiModelResource)
        .execute() as Record<string, unknown>[], input.podUrl);
      const hasModel = [...new Set(selections.map((selection) =>
        modelSelectionResourceId(
          normalizedProvider,
          selection,
          modelRows,
          scopedCredential ? providerId : undefined,
          input.podUrl,
        )))];
      // URI arrays use the authenticated writer as their entire write. Sending
      // the ORM array update first leaves a literal, even if its row looks right.
      await persistModelSelectionLinks(input, persistedProviderId, hasModel);
    },
  };
}

async function persistResourceUriArrays(
  input: CreateXpodAiConnectionsPodStoreInput,
  resource: typeof aiProviderResource | typeof aiModelResource,
  resourceId: string,
  fields: Array<{ column: PodColumn; values: string[] }>,
): Promise<void> {
  if (fields.length === 0) return;
  if (!input.authenticatedFetch) throw new Error('uri_array_authenticated_fetch_required');
  const subject = absoluteResourceIri(resource, input.podUrl, resourceId);
  const iriTerm = (value: string) => {
    if (!/^[a-z][a-z0-9+.-]*:/iu.test(value) || /[\s<>"{}|^`\\]/u.test(value)) throw new Error('uri_array_invalid_iri');
    return `<${value}>`;
  };
  const operations = fields.flatMap(({ column, values }) => {
    const predicate = column.options.predicate;
    if (!column.options.isArray || column.options.baseType !== 'uri' || !predicate) throw new Error('uri_array_column_required');
    const relation = `${iriTerm(subject)} ${iriTerm(predicate)}`;
    const triples = [...new Set(values)].map(value => `${relation} ${iriTerm(value)} .`).join('\n');
    // Replace only this declared predicate; deleting all objects also removes
    // literals left by the documented old ORM array compiler.
    return [
      `DELETE WHERE { ${relation} ?previous . }`,
      ...(triples ? [`INSERT DATA { ${triples} }`] : []),
    ];
  });
  const response = await input.authenticatedFetch(subject.split('#', 1)[0]!, {
    method: 'PATCH', headers: { 'content-type': 'application/sparql-update' }, body: operations.join(';\n'),
  });
  if (!response.ok) throw new Error(`uri_array_persist_failed:${response.status}`);
}

async function persistModelSelectionLinks(
  input: CreateXpodAiConnectionsPodStoreInput,
  providerId: string,
  modelIds: string[],
): Promise<void> {
  await persistResourceUriArrays(input, aiProviderResource, providerId, [{
    column: aiProviderResource.columns.hasModel,
    values: modelIds.map(id => absoluteResourceIri(aiModelResource, input.podUrl, id)),
  }]);
}

function absoluteResourceIri(
  resource: typeof aiProviderResource | typeof aiModelResource,
  podUrl: string,
  id: string,
): string {
  if (/^https?:\/\//u.test(id)) return id;
  return resource.buildIri(podUrl, { id } as never);
}

function credentialSelectionRef(podUrl: string, row: Record<string, unknown>): string | undefined {
  const id = stringValue(row.id);
  if (!id) return undefined;
  const ref = credentialResource.buildIri(podUrl, { id });
  const exact = exactRowIri(row);
  return exact && exact !== ref ? undefined : ref;
}

async function findCredentialRow(
  input: CreateXpodAiConnectionsPodStoreInput,
  credentialIdOrIri: string,
): Promise<Record<string, unknown> | null> {
  const absolute = /^https?:\/\//u.test(credentialIdOrIri);
  const direct = absolute ? null
    : await input.database.findById(credentialResource, credentialIdOrIri) as Record<string, unknown> | null;
  if (direct) return direct;
  const rows = await input.database
    .select()
    .from(credentialResource)
    .execute() as Record<string, unknown>[];
  return rows.find((row) => {
    const id = stringValue(row.id);
    return absolute ? credentialSelectionRef(input.podUrl, row) === credentialIdOrIri
      : id === credentialIdOrIri;
  }) ?? null;
}

function providerSummariesFromPodRows(
  input: CreateXpodAiConnectionsPodStoreInput,
  credentialRows: Record<string, unknown>[],
  providerRows: Record<string, unknown>[],
  modelRows: Record<string, unknown>[],
  selections: ReadonlyMap<string, readonly string[]>,
  hostConnections: readonly AiConnectionsHostModelConnection[],
): AiProviderSummary[] {
  const activeRows = credentialRows
    .filter((row) => stringValue(row.service) === 'ai')
    .filter((row) => stringValue(row.status) !== 'revoked');

  return POD_PROVIDERS.map((provider) => {
    const credentials = activeRows
      .map((row) => credentialSummaryFromRow(input, provider, row))
      .filter(isDefined)
      .sort((left, right) => left.priority - right.priority || left.id.localeCompare(right.id));
    const selectionResources = [
      providerResourceId(provider),
      ...(provider === 'custom' ? activeRows
        .filter((row) => credentialSummaryFromRow(input, provider, row))
        .map((row) => stringValue(row.provider)).filter(isDefined) : []),
    ];
    // Custom credentials select models in their own provider resource. Read the
    // same declared relations the writer uses, so a refresh retains the picks.
    const legacyModels = providerRows
      .filter((row) => selectionResources.some((id) => providerRowMatches(row, id, input.podUrl)))
      .flatMap((row) => stringListValue(row.hasModel)
        .map((selectedId) => modelSummaryFromRows(provider, selectedId, modelRows, input.podUrl)));
    const selectedModelConnectionIds: string[] = [];
    const hosted = hostConnections.filter(connection => connection.provider === provider);
    const connections = activeRows.flatMap((row) => {
      const credential = credentialSummaryFromRow(input, provider, row);
      const modelSelectionRef = credential && credentialSelectionRef(input.podUrl, row);
      return credential && modelSelectionRef ? [{ ...credential, modelSelectionRef }] : [];
    });
    const scopedModels = provider === 'custom' ? [] : [...connections, ...hosted].flatMap((connection) => {
      const modelRefs = selections.get(connection.modelSelectionRef);
      if (!modelRefs) return [];
      selectedModelConnectionIds.push(connection.id);
      return modelRefs.flatMap((modelRef) => {
        const resourceId = resourceIdFromExactIri(aiModelResource, input.podUrl, modelRef);
        if (!resourceId) return [];
        const modelRow = modelRows.find(candidate => modelRowResourceId(candidate, input.podUrl) === resourceId);
        if (!modelRow || !modelRowBelongsToProvider(modelRow, providerResourceId(provider), provider)) return [];
        const relation = stringValue(modelRow.isProvidedBy);
        if (relation && /^https?:\/\//u.test(relation)
          && !resourceIdFromExactIri(aiProviderResource, input.podUrl, relation)) return [];
        const model = modelSummaryFromRow(modelRow, input.podUrl);
        if (!model || (model.offeringId && model.offeringId !== connection.offeringId)) return [];
        return [{ ...model, credentialId: connection.id }];
      });
    });
    const memberCount = credentials.length + hosted.length;
    const selectedModels = memberCount > 0 && selectedModelConnectionIds.length === memberCount
      ? scopedModels : [...legacyModels, ...scopedModels];
    return {
      id: provider,
      name: provider === 'custom'
        ? credentials.find((credential) => credential.label)?.label ?? providerDisplayName(provider)
        : providerDisplayName(provider),
      offerings: provider === 'custom'
        ? customProviderOfferings(activeRows.filter((row) => credentialSummaryFromRow(input, provider, row)))
        : providerOfferings(provider),
      credentials,
      selectedModels,
      ...(provider === 'custom' ? {} : { selectedModelConnectionIds }),
      status: providerStatus(credentials),
    };
  });
}

/**
 * Writes a credential row the credential-creation paths built.
 *
 * A live collection creates the row first - optimistically, from the models
 * descriptor - and then calls the store for the complete row at that same id,
 * because the secret envelope and the columns the descriptor does not declare
 * are the store's to write. That row already exists, so it is updated in place:
 * two writers must never race to insert one credential. Without a caller id the
 * row is new and the insert is the only write.
 */
async function writeCreatedCredentialRow(
  input: CreateXpodAiConnectionsPodStoreInput,
  id: string,
  row: Record<string, unknown>,
  upsert: boolean,
): Promise<void> {
  const existing = upsert
    ? await input.database.findById(credentialResource, id)
    : null;
  if (!existing) {
    await input.database.insert(credentialResource).values(row as never).execute();
    return;
  }
  const patch = { ...row };
  delete patch.id;
  const updated = await input.database.updateById(credentialResource, id, patch as never);
  if (!updated) throw new Error('credential_create_failed');
}

/**
 * The envelope format and the provider relation live in the capability package
 * (`@undefineds.co/ai-connections/client`), because the collection layer writes
 * the same rows through the models descriptor. This adapter only supplies the
 * account and Pod context they need.
 */
function plaintextEnvelope(
  input: CreateXpodAiConnectionsPodStoreInput,
  provider: AiConnectionsProvider,
  id: string,
  secret: Record<string, unknown>,
): string {
  return credentialSecretEnvelope({
    webId: input.webId,
    provider,
    credentialIri: credentialResource.buildIri(input.podUrl, { id }),
    secret,
  });
}

function matchesOAuthIdentity(
  incoming: { accountId?: string; accountSubject?: string },
  metadata: Record<string, unknown> | undefined,
  secret: Record<string, unknown> | undefined,
): boolean {
  let matched = false;
  for (const [value, candidates] of [
    [incoming.accountId, [metadata?.accountId, secret?.accountId]],
    [incoming.accountSubject, [metadata?.authoritativeSubject, secret?.accountSubject, secret?.authoritativeSubject]],
  ] as const) {
    const known = [...new Set(candidates.map(stringValue).filter(isDefined).filter((item) => item.trim()))];
    // Conflicting authoritative fields must never collapse distinct accounts.
    if (known.length > 1) return false;
    if (!value?.trim() || !known.length) continue;
    if (known[0] !== value) return false;
    matched = true;
  }
  return matched;
}

function credentialSummaryFromRow(
  input: CreateXpodAiConnectionsPodStoreInput,
  expectedProvider: AiConnectionsProvider,
  row: Record<string, unknown>,
): AiProviderCredentialSummary | undefined {
  const id = stringValue(row.id);
  if (!id) return undefined;
  const provider = providerFromRelation(stringValue(row.provider)) ?? providerFromCredentialId(id);
  if (provider !== expectedProvider) return undefined;
  const metadata = objectValue(row.metadata);
  const authMode = authModeValue(row.authMode);
  if (!authMode) return undefined;
  return {
    id,
    provider,
    offeringId: credentialOfferingIdFromRow(row, provider, authMode),
    authMode,
    label: stringValue(row.accountLabel) ?? stringValue(row.label),
    enabled: booleanValue(metadata?.enabled) ?? stringValue(row.status) === 'active',
    priority: numberValue(metadata?.priority) ?? 100,
    health: healthValue(metadata?.health) ?? (booleanValue(row.reauthRequired) ? 'expired' : 'healthy'),
    lastFailureCode: stringValue(row.lastFailureCode),
    lastFailureAt: isoStringValue(row.lastFailureAt),
    rateLimitResetAt: isoStringValue(row.rateLimitResetAt),
    failCount: numberValue(row.failCount),
    maskedHint: maskedHintFromEncryptedSecret(input, provider, id, row.encryptedSecret),
    baseUrl: stringValue(row.baseUrl),
    proxyUrl: redactProxyUrl(stringValue(row.proxyUrl) ?? stringValue(metadata?.proxyUrl)),
    compatibility: customCompatibilitySummary(metadata?.compatibility),
    expiresAt: isoStringValue(row.expiresAt),
    version: numberValue(row.keyVersion) ?? 0,
  };
}

function customCompatibilitySummary(value: unknown): 'auto' | 'openai' | 'anthropic' | undefined {
  return value === 'auto' || value === 'openai' || value === 'anthropic' ? value : undefined;
}

/**
 * Which offering a credential row declares.
 *
 * The offering is an attribute of the credential, so the row's own
 * `udfs:offeringId` wins. The two fallbacks cover only rows written before that
 * attribute existed, and both go away with the storage migration:
 *
 * 1. `metadata.offeringId` - the migration-window copy this store still writes
 *    for applet builds compiled against a models release that has no
 *    `offeringId` column (see `credentialOfferingMetadata`).
 * 2. the offering segment of the provider resource id - the old shape, where the
 *    offering was encoded in the provider document name
 *    (`providers/openai-official-subscription.ttl#this`). The migration script
 *    normalises those references to `providers/openai.ttl`.
 *
 * This is the single switch point for reading a credential's offering.
 */
function credentialOfferingIdFromRow(
  row: Record<string, unknown>,
  provider: AiConnectionsProvider,
  authMode: AiProviderCredentialSummary['authMode'],
): string {
  return stringValue(row.offeringId)
    ?? stringValue(objectValue(row.metadata)?.offeringId)
    ?? legacyOfferingFromProviderRelation(stringValue(row.provider))
    ?? defaultOfferingFor(provider, authMode);
}

function modelSummaryFromRows(
  provider: AiConnectionsProvider,
  selectedId: string,
  rows: Record<string, unknown>[],
  podUrl: string,
): AiGatewayModel {
  // A stored `hasModel` names the exact subject, so an exact-subject row is the
  // match; the reference comparison stays for rows read without subject
  // metadata and for selections written before the storage layout changed.
  const exactRow = rows.find((candidate) => exactRowIri(candidate) === selectedId)
    ?? rows.find((candidate) => (
      providerResourceReference(stringValue(candidate.id)) === providerResourceReference(selectedId)
    ));
  const exactProviderResource = stringValue(exactRow?.isProvidedBy);
  const selectedKey = exactRow
    ? modelKeyFromRowId(selectedId, exactProviderResource ?? provider) ?? selectedId
    : modelKeyFromRowId(selectedId, provider) ?? selectedId;
  const row = exactRow ?? rows.find((candidate) => {
    const rowId = stringValue(candidate.id);
    const rowProvider = stringValue(candidate.isProvidedBy);
    return rowId === selectedId
      || modelKeyFromRowId(rowId, provider) === selectedKey
      || (providerFromRelation(rowProvider) === provider && modelKeyFromRowId(rowId, rowProvider ?? provider) === selectedKey);
  });
  return {
    id: selectedKey,
    provider,
    // A model's document is its provider's, whatever offering discovered it, so
    // this is only set for rows that still live in a legacy offering document.
    offeringId: legacyOfferingFromProviderRelation(stringValue(row?.isProvidedBy)),
    credentialId: customCredentialIdFromProviderRelation(exactProviderResource),
    resourceId: (row && modelRowResourceId(row, podUrl)) ?? stringValue(row?.id) ?? selectedId,
    displayName: stringValue(row?.displayName),
    availability: stringValue(row?.status) === 'unavailable' || !row ? 'unavailable' : 'available',
  };
}

function modelSummaryFromRow(row: Record<string, unknown>, podUrl: string): AiGatewayModel | undefined {
  const providerResource = stringValue(row.isProvidedBy);
  const provider = providerFromRelation(providerResource);
  const resourceId = modelRowResourceId(row, podUrl);
  const id = provider && modelKeyFromRowId(resourceId, providerResource ?? provider);
  if (!provider || !id) return undefined;
  return {
    id,
    provider,
    offeringId: legacyOfferingFromProviderRelation(providerResource),
    credentialId: customCredentialIdFromProviderRelation(providerResource),
    resourceId,
    displayName: stringValue(row.displayName),
    availability: stringValue(row.status) === 'unavailable' ? 'unavailable' : 'available',
    ...modelTypeEvidence(row),
  };
}


type DiscoveredModelValues = Pick<InferInsertData<typeof aiModelResource>, 'id'> & Partial<Pick<InferInsertData<typeof aiModelResource>, 'displayName' | 'rdfType' | 'capabilities'>>;

function discoveredModelValue(value: unknown): DiscoveredModelValues | undefined {
  const row = objectValue(value);
  const id = stringValue(row?.id);
  if (!id) return undefined;
  // Undefined/null inputs default to chat in the shared compatibility helper;
  // only an explicit known API class can establish persisted class evidence.
  const declaredType = stringValue(row?.modelType)?.trim();
  const modelClass = declaredType ? toAIModelClassUri(declaredType) : undefined;
  return {
    id,
    displayName: stringValue(row?.displayName),
    ...(modelClass ? { rdfType: [aiModelResource.getType(), modelClass] } : {}),
    ...(Array.isArray(row?.capabilities) ? { capabilities: filterAIModelCapabilityUris(row.capabilities) } : {}),
  };
}

function providerResourceIdForCredential(
  provider: AiConnectionsProvider,
  credentialRow: Record<string, unknown> | null,
): string {
  // A custom credential keeps its own instance-scoped provider document: that
  // document is what keeps two user-defined endpoints' models apart, and it is
  // not an offering. Every catalog provider shares `providers/<provider>.ttl`;
  // the offering lives on the credential, never in this id.
  const instanceId = customCredentialIdFromProviderRelation(stringValue(credentialRow?.provider));
  if (instanceId) {
    return providerResourceIdForCustomCredential(instanceId);
  }
  return providerResourceId(provider);
}

/**
 * The provider document a product's rows live in: `providers/<provider>.ttl`.
 *
 * `id` expresses storage layout only. An offering is an attribute of the
 * credential (`udfs:offeringId`), so it must never appear here - a provider id
 * carrying an offering segment makes every offering a phantom provider document
 * and every `hasModel` entry in it a dangling reference.
 *
 * The relation itself is built by `@undefineds.co/ai-connections` (the same
 * helper the collection layer writes new rows with), so both writers agree on
 * the value by construction.
 */
function providerResourceId(provider: AiConnectionsProvider): string {
  return credentialProviderRelation(provider);
}

function providerResourceIdForCustomCredential(credentialId: string): string {
  return customCredentialProviderRelation(credentialId);
}

function customCredentialIdFromProviderRelation(value: string | undefined): string | undefined {
  const key = providerResourceKey(value);
  const encoded = key?.startsWith('custom-instance-') ? key.slice('custom-instance-'.length) : undefined;
  if (!encoded) return undefined;
  try {
    return decodeURIComponent(encoded);
  } catch {
    return undefined;
  }
}

function canonicalOfferingIdFor(
  provider: AiConnectionsProvider,
  offeringId: string | undefined,
): string | undefined {
  if (!offeringId) return undefined;
  const normalized = offeringId.trim().toLowerCase();
  if (provider === 'bailian') {
    if (normalized === 'token-plan') return 'token-plan-personal';
    if (normalized === 'coding-plan') return 'coding-plan-pro';
    if (normalized === 'payg') return 'pay-as-you-go';
  }
  return normalized;
}

function providerRelationMatches(value: string | undefined, expected: string): boolean {
  const actualReference = providerResourceReference(value);
  const expectedReference = providerResourceReference(expected);
  return actualReference !== undefined && actualReference === expectedReference;
}

/**
 * Whether a model row belongs to a provider's discovery scope.
 *
 * MIGRATION WINDOW: rows written before the offering left the provider id sit in
 * `<provider>-<offering>.ttl` documents, so discovery still has to see them to
 * retire models that disappeared upstream. New rows only ever match `providerId`,
 * and the migration moves the old ones into the provider's own document.
 */
function modelRowBelongsToProvider(
  row: Record<string, unknown>,
  providerId: string,
  provider: AiConnectionsProvider,
): boolean {
  const relation = stringValue(row.isProvidedBy);
  if (providerRelationMatches(relation, providerId)) return true;
  if (provider === 'custom') return false;
  return providerResourceKey(relation)?.startsWith(`${provider}-`) === true;
}

/** The model key a resource id names, whatever document the id lives in. */
function modelKeyFromResourceId(id: string | undefined): string | undefined {
  if (!id) return undefined;
  const index = id.lastIndexOf('#');
  if (index < 0 || index === id.length - 1) return undefined;
  const fragment = id.slice(index + 1);
  try {
    return decodeURIComponent(fragment);
  } catch {
    return fragment;
  }
}

async function ensureProviderResourceRow(
  database: SolidDatabase,
  providerId: string,
  displayName: string,
  podUrl: string,
): Promise<void> {
  const rows = await database.select().from(aiProviderResource).execute() as Record<string, unknown>[];
  if (rows.some((row) => providerRowMatches(row, providerId, podUrl))) return;
  await database.insert(aiProviderResource).values({
    id: providerId,
    displayName,
  } as never).execute();
}

async function persistDiscoveredModels(
  input: CreateXpodAiConnectionsPodStoreInput,
  provider: string,
  credentialId: string,
  models: unknown[],
  mode: 'replace' | 'upsert',
): Promise<void> {
  const normalizedProvider = providerValue(provider);
  if (!normalizedProvider) throw new Error('unsupported_provider');
  await input.database.init?.(credentialResource, aiProviderResource, aiModelResource);
  const credentialRow = await findCredentialRow(input, credentialId);
  const providerId = providerResourceIdForCredential(normalizedProvider, credentialRow);
  await ensureProviderResourceRow(input.database, providerId, providerDisplayName(normalizedProvider), input.podUrl);
  const existing = mergeModelRows(await input.database
    .select()
    .from(aiModelResource)
    .execute() as Record<string, unknown>[], input.podUrl);
  const existingById = new Map<string, Record<string, unknown>>();
  for (const row of existing) {
    const id = modelRowResourceId(row, input.podUrl);
    if (id) existingById.set(id, row);
  }
  const discovered = models
    .map(discoveredModelValue)
    .filter(isDefined);
  for (const model of discovered) {
    const previous = existingById.get(modelResourceId(providerId, model.id));
    if (mode === 'upsert' && previous) {
      if (stringValue(previous.status) === 'unavailable') {
        await updateModelRow(input.database, previous, input.podUrl, { status: 'active' });
      }
      continue;
    }
    await upsertModelRow(input, providerId, model, existingById);
  }
  // Apply absence only after all positive evidence has been written.
  if (mode === 'replace') {
    const discoveredIds = new Set(discovered.map((model) => model.id));
    for (const row of existing.filter((item) => modelRowBelongsToProvider(item, providerId, normalizedProvider))) {
      // `row.id` for a model document whose name contains an encoded `#`
      // (`custom-instance-…%23<credential>.ttl`) is decoded by the generic
      // template parser and no longer names the subject. The exact RDF subject
      // is intact on the same row, so identity and updates use it.
      const modelId = modelRowKey(row, input.podUrl)
        ?? modelKeyFromRowId(stringValue(row.id), providerId)
        ?? modelKeyFromResourceId(stringValue(row.id));
      if (modelId && !discoveredIds.has(modelId) && stringValue(row.status) !== 'unavailable') {
        await updateModelRow(input.database, row, input.podUrl, { status: 'unavailable' });
      }
    }
  }
}

async function upsertModelRow(
  input: CreateXpodAiConnectionsPodStoreInput,
  providerId: string,
  model: DiscoveredModelValues,
  existingById: Map<string, Record<string, unknown>>,
): Promise<void> {
  const id = modelResourceId(providerId, model.id);
  const previousRow = existingById.get(id);
  const exists = previousRow !== undefined;
  const previous = exists ? previousRow : undefined;
  const scalarPatch = { displayName: model.displayName ?? model.id, isProvidedBy: providerId, status: 'active' } satisfies Partial<InferInsertData<typeof aiModelResource>>;
  if (exists) {
    // Update the exact subject the read reported. A custom instance document
    // encodes the credential key into its file name, so its base-relative id
    // (`custom-instance-…%23…ttl#model`) decodes to a different, truncated
    // document when handed back to the generic id parser.
    await updateModelRow(input.database, previousRow, input.podUrl, scalarPatch);
  } else {
    // Only this hook-free resource and non-returning insert use the public plan
    // adapter. Keep the ORM's defaults/layout, omit URI arrays after defaults,
    // and execute the same plan through its session/converter/subject index.
    // Removal: docs/drizzle-solid-link-array-update-todo.md.
    const plan = input.database.insert(aiModelResource).values({ id, ...scalarPatch }).toIR();
    for (const row of plan.rows) { delete row.rdfType; delete row.capabilities; }
    await input.database.session.execute({ type: 'insert', table: aiModelResource, values: plan.rows[0], plan });
  }
  const fields: Array<{ column: PodColumn; values: string[] }> = [];
  if (!exists || model.rdfType) {
    const previousTypes = stringListValue(previous?.rdfType).filter(value => /^[a-z][a-z0-9+.-]*:/iu.test(value) && toAIModelClassUri(value) !== value);
    fields.push({ column: aiModelResource.columns.rdfType, values: [...new Set([aiModelResource.getType(), ...previousTypes, ...(model.rdfType ?? [])])] });
  }
  if (model.capabilities !== undefined) fields.push({ column: aiModelResource.columns.capabilities, values: model.capabilities });
  await persistResourceUriArrays(input, aiModelResource, id, fields);
  existingById.set(id, {
    ...(previousRow ?? {}),
    id,
    ...scalarPatch,
    ...(previousRow?.rdfType ? { rdfType: previousRow.rdfType } : {}),
  });
}

/** Project actual RDF class/capability evidence to the adapter-facing vocabulary. */
function modelTypeEvidence(row: Record<string, unknown>): Pick<AiGatewayModel, 'modelType' | 'capabilities'> {
  const rdfTypes = Array.isArray(row.rdfType) ? row.rdfType : [row.rdfType];
  // The shared class-name helper falls back to chat for unknown/base classes.
  // Guard canonical known classes first so absence never becomes evidence.
  const modelClass = rdfTypes.find((value): value is string => typeof value === 'string' && toAIModelClassUri(value) === value);
  const capabilities = withAIModelClassDefaultCapabilities({ rdfType: rdfTypes, capabilities: row.capabilities }).capabilities
    .map(toAIModelCapabilityName).filter(isDefined);
  return {
    ...(modelClass ? { modelType: toAIModelClassName(modelClass) } : {}),
    ...(capabilities.length > 0 ? { capabilities } : {}),
  };
}

function modelResourceId(provider: string, modelId: string): string {
  const providerResource = providerResourceReference(provider) ?? `${provider}.ttl`;
  const providerDocument = providerResource.split('#', 1)[0] ?? providerResource;
  return `${providerDocument}#${encodeURIComponent(modelId)}`;
}

function modelSelectionResourceId(
  provider: AiConnectionsProvider,
  selection: AiConnectionsModelSelection,
  rows: Record<string, unknown>[],
  scopedProviderId: string | undefined,
  podUrl: string,
): string {
  const resourceId = stringValue(selection.resourceId);
  // One provider document holds every offering's models, so a selection is
  // stored as `<provider>.ttl#<model>` whatever offering it was picked under.
  // Encoding the offering here is what produced the dangling `hasModel`
  // references to `openai-official-subscription.ttl#…`.
  const providerId = scopedProviderId ?? providerResourceId(provider);
  const selectionId = stringValue(selection.id);
  // A row's `id` is not always lossless (custom instance documents encode a
  // `#` in their file name); use the exact subject-derived resource id.
  const rowResourceId = (row: Record<string, unknown>) => modelRowResourceId(row, podUrl);
  const matchingRows = selectionId ? rows.filter((row) => {
    const rowProvider = stringValue(row.isProvidedBy);
    const rowProviderKey = providerResourceKey(rowProvider);
    // `startsWith` keeps rows written before the offering left the provider id
    // readable until the migration has moved them.
    const belongsToProduct = scopedProviderId
      ? providerRelationMatches(rowProvider, scopedProviderId)
      : rowProviderKey === provider
      || rowProviderKey?.startsWith(`${provider}-`) === true;
    return belongsToProduct
      && modelKeyFromRowId(rowResourceId(row), rowProvider ?? providerId) === selectionId;
  }) : [];
  const exactRow = scopedProviderId
    ? matchingRows[0]
    : matchingRows.length === 1 ? matchingRows[0] : undefined;
  if (resourceId) {
    const row = rows.find((candidate) => rowResourceId(candidate) === resourceId
      || stringValue(candidate.id) === resourceId);
    if (!row && exactRow) return rowResourceId(exactRow)!;
    const rowProvider = stringValue(row?.isProvidedBy);
    const rowProviderKey = providerResourceKey(rowProvider);
    const matchesProduct = scopedProviderId
      ? providerRelationMatches(rowProvider, scopedProviderId)
      : rowProviderKey === provider
      || rowProviderKey?.startsWith(`${provider}-`) === true;
    if (row && !matchesProduct) {
      throw new Error('invalid_model_selection_resource');
    }
    // A pinned selection can outlive the document it named: the storage model
    // has moved model documents between provider files, so a selection written
    // before that still points at the provider's older document name. It is
    // carried over to where the model lives now rather than failing the write,
    // which would strand every other model in the selection. A reference into
    // another product's documents is still rejected.
    if (!row) {
      const carriedId = selectionId ?? modelKeyFromResourceId(resourceId);
      const referencedProvider = providerResourceKey(resourceId);
      const belongsToProduct = scopedProviderId
        ? providerRelationMatches(referencedProvider, scopedProviderId)
        : referencedProvider === provider
        || referencedProvider?.startsWith(`${provider}-`) === true;
      if (!carriedId || !belongsToProduct) {
        throw new Error('invalid_model_selection_resource');
      }
      return modelResourceId(providerId, carriedId);
    }
    return rowResourceId(row)!;
  }

  if (!selectionId) throw new Error('invalid_model_selection_resource');
  return (exactRow && rowResourceId(exactRow)) ?? modelResourceId(providerId, selectionId);
}

function modelKeyFromRowId(id: string | undefined, provider: string): string | undefined {
  if (!id) return undefined;
  const providerResource = providerResourceReference(provider);
  const providerDocument = providerResource?.split('#', 1)[0] ?? provider;
  const marker = providerDocument.endsWith('.ttl') ? `${providerDocument}#` : `${providerDocument}.ttl#`;
  const index = id.lastIndexOf(marker);
  if (index < 0) return undefined;
  try {
    return decodeURIComponent(id.slice(index + marker.length));
  } catch {
    return id.slice(index + marker.length);
  }
}

function stringListValue(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(stringValue).filter(isDefined);
  const single = stringValue(value);
  return single ? [single] : [];
}


function customProviderOfferings(credentialRows: Record<string, unknown>[]): AiProviderOffering[] {
  const configured = new Map<string, AiProviderOffering>();
  for (const row of credentialRows) {
    const metadata = objectValue(row.metadata);
    const offeringId = credentialOfferingIdFromRow(row, 'custom', authModeValue(row.authMode) ?? 'apiKey');
    const compatibility = customCompatibilityValue(metadata?.compatibility, offeringId);
    const baseUrl = stringValue(row.baseUrl) ?? stringValue(metadata?.baseUrl);
    const base = CUSTOM_DEFAULT_OFFERINGS.find((offering) => offering.id === offeringId)
      ?? CUSTOM_DEFAULT_OFFERINGS.find((offering) => offering.id === `${compatibility}-compatible`)
      ?? CUSTOM_DEFAULT_OFFERINGS[0]!;
    configured.set(offeringId, {
      ...base,
      id: offeringId,
      endpoints: baseUrl
        ? [{ protocol: compatibility === 'anthropic' ? 'anthropic' : 'chatCompletions', baseUrl }]
        : base.endpoints,
      modelDiscovery: compatibility === 'anthropic'
        ? { strategy: 'anthropic', path: '/models', endpointProtocol: 'anthropic' }
        : { strategy: 'openaiCompatible', path: '/models', endpointProtocol: 'chatCompletions' },
    });
  }
  // An offering a configured connection may explicitly migrate into stays
  // listed even before the user chooses it. Without it the edit dialog could
  // only show the offering the credential already has, so the declared
  // transition would exist in the catalog but be unreachable in the product.
  // The declared transitions are catalog content: no endpoint matching and no
  // automatic switch happens here.
  for (const offeringId of [...configured.keys()]) {
    for (const target of CUSTOM_DEFAULT_OFFERINGS) {
      if (configured.has(target.id) || !canChangeCredentialOffering('custom', offeringId, target.id)) continue;
      configured.set(target.id, { ...target });
    }
  }
  return configured.size > 0 ? [...configured.values()] : CUSTOM_DEFAULT_OFFERINGS;
}

function providerStatus(credentials: AiProviderCredentialSummary[]): AiProviderSummary['status'] {
  if (credentials.some((credential) => credential.health === 'expired' || credential.health === 'invalid')) {
    return 'attention';
  }
  if (credentials.some((credential) => credential.enabled)) return 'available';
  return credentials.length > 0 ? 'configured' : 'unconfigured';
}


function maskedHintFromEncryptedSecret(
  input: CreateXpodAiConnectionsPodStoreInput,
  provider: AiConnectionsProvider,
  id: string,
  encryptedSecret: unknown,
): string | undefined {
  const parsed = parsePlaintextSecret(input, provider, id, encryptedSecret);
  const apiKey = stringValue(parsed?.apiKey);
  if (!apiKey) return undefined;
  return apiKey.length <= 8
    ? `${apiKey.slice(0, 2)}…`
    : `${apiKey.slice(0, 3)}...${apiKey.slice(-4)}`;
}

function parsePlaintextSecret(
  input: CreateXpodAiConnectionsPodStoreInput,
  provider: AiConnectionsProvider,
  id: string,
  encryptedSecret: unknown,
): Record<string, unknown> | undefined {
  return decodeCredentialSecret({
    webId: input.webId,
    provider,
    credentialIri: credentialResource.buildIri(input.podUrl, { id }),
    envelope: encryptedSecret,
  });
}

function providerFromRelation(value: string | undefined): AiConnectionsProvider | undefined {
  const key = providerResourceKey(value);
  const direct = providerValue(key);
  if (direct) return direct;
  return POD_PROVIDERS.find((provider) => key?.startsWith(`${provider}-`));
}

/**
 * MIGRATION WINDOW ONLY: the offering an old provider reference encoded in its
 * document name (`providers/openai-official-subscription.ttl`).
 *
 * New references are `providers/<provider>.ttl` and carry no offering, so this
 * returns `undefined` for everything written now. It stays until the migration
 * has normalised the references already in Pods, and it is the only place that
 * still reads an offering out of a resource id.
 */
function legacyOfferingFromProviderRelation(value: string | undefined): string | undefined {
  const key = providerResourceKey(value);
  if (!key) return undefined;
  if (key.startsWith('custom-instance-')) return undefined;
  if (key === 'bailian-token-plan-personal') return 'token-plan';
  if (key === 'bailian-token-plan-team') return 'token-plan-team';
  if (key === 'bailian-coding-plan-pro') return 'coding-plan';
  if (key === 'bailian-pay-as-you-go') return 'pay-as-you-go';
  for (const provider of POD_PROVIDERS) {
    if (key.startsWith(`${provider}-`)) return key.slice(provider.length + 1);
  }
  return undefined;
}

function providerFromCredentialId(id: string): AiConnectionsProvider | undefined {
  const match = /\/([^/#]+)\.ttl#/u.exec(id);
  return providerValue(match?.[1]);
}

function providerValue(value: unknown): AiConnectionsProvider | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'zhipu' || normalized.startsWith('zhipu-')) return 'zhipu';
  if ((POD_PROVIDERS as readonly string[]).includes(normalized)) {
    return normalized as AiConnectionsProvider;
  }
  for (const provider of POD_PROVIDERS) {
    if (normalized.startsWith(`${provider}-`)) return provider;
    if (provider === 'bailian' && (normalized === 'bailian-token-plan' || normalized === 'bailian-coding-plan')) {
      return provider;
    }
  }
  return undefined;
}

function normalizeProxyUrl(value: string | undefined | null): string | undefined {
  if (value === undefined || value === null || !value.trim()) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new Error('invalid_proxy_url');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)
    || parsed.username
    || parsed.password
    || parsed.hash
    || !parsed.hostname) {
    throw new Error('invalid_proxy_url');
  }
  return parsed.toString().replace(/\/$/u, '');
}

function redactProxyUrl(value: string | undefined | null): string | undefined {
  if (value === undefined || value === null || !value.trim()) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    return undefined;
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname) return undefined;
  parsed.username = '';
  parsed.password = '';
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString().replace(/\/$/u, '');
}

function authModeValue(value: unknown): AiProviderCredentialSummary['authMode'] | undefined {
  if (value === 'oauth' || value === 'deviceCode' || value === 'apiKey' || value === 'local') {
    return value;
  }
  if (value === 'deviceCodeOAuth') return 'deviceCode';
  return undefined;
}

function healthValue(value: unknown): AiProviderCredentialSummary['health'] | undefined {
  if (value === 'healthy' || value === 'expired' || value === 'invalid' || value === 'unknown') {
    return value;
  }
  if (value === 'reauthRequired') return 'expired';
  if (value === 'disabled') return 'unknown';
  return undefined;
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function booleanValue(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return undefined;
}

function isoStringValue(value: unknown): string | undefined {
  if (value instanceof Date) return value.toISOString();
  return stringValue(value);
}

function isDefined<T>(value: T | undefined): value is T {
  return value !== undefined;
}
