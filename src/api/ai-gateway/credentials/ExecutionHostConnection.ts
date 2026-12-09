import { createHash } from 'node:crypto';
import type { AuthContext } from '../../auth/AuthContext';
import type { StoredGatewayCredential } from '../AiGatewayService';
import type { AiProviderCredentialSummary } from '../connect';
import type { DiscoveredProviderModel } from '../models/ProviderModelsAdapter';
import type { ProviderAuthMode, ProviderRegistry } from '../providers/ProviderRegistry';
import type { ProviderRuntimeServerPolicy } from '../providers/ProviderRuntimeAdapter';
import type { ModelRouterCredentialLookupInput } from '../routing/ModelRouter';

/** A connection resolved on its owning execution host, with no token in its metadata. */
export interface ExecutionHostConnection {
  id: string;
  provider: string;
  offeringId: string;
  authMode: ProviderAuthMode;
  enabled: boolean;
  /** Nonsecret Pod model-selection identity bound by the owning host. */
  modelSelectionRef?: string;
  discoverModels(signal?: AbortSignal, options?: { allowCached: boolean }): Promise<DiscoveredProviderModel[]>;
  openAccess(signal?: AbortSignal): Promise<{
    accessToken: string;
    serverPolicy: ProviderRuntimeServerPolicy;
  }>;
}

/** Derive only after validating the owner, Pod, host and returned connection. */
export function executionHostModelSelectionRef(input: {
  webId: string;
  podUrl: string;
  hostId: string;
  connectionId: string;
}): string {
  const key = createHash('sha256').update(JSON.stringify([
    input.webId, input.podUrl.replace(/\/+$/u, ''), input.hostId, input.connectionId,
  ])).digest('hex');
  return `urn:xpod:execution-host-connection:${key}`;
}

export interface ExecutionHostCredentialScope {
  webId: string;
  deployment: string;
  auth?: AuthContext;
}

export type ResolveExecutionHostConnection = (input: ExecutionHostCredentialScope & {
  credentialId: string;
}) => Promise<ExecutionHostConnection | undefined>;

export interface ExecutionHostCredentialPool {
  readonly provider: string;
  readonly offeringId: string;
  recognizes(credentialId: string): boolean;
  resolve: ResolveExecutionHostConnection;
  list(input: ExecutionHostCredentialScope): Promise<AiProviderCredentialSummary[]>;
  revoke(input: ExecutionHostCredentialScope & { credentialId: string }): Promise<AiProviderCredentialSummary | undefined>;
}

export function executionHostConnectionAdmitted(
  registry: ProviderRegistry | undefined,
  connection: ExecutionHostConnection,
  deployment: string,
): boolean {
  return deployment === 'local' && registry?.admissionForCredential({
    provider: connection.provider,
    offeringId: connection.offeringId,
    authMode: connection.authMode,
    deployment,
  })?.decision.status === 'admitted';
}

/** Exact host connections use the same model router as the ordinary credential store. */
export function withExecutionHostCredentialLookup(options: {
  registry: ProviderRegistry;
  credentials(input: ModelRouterCredentialLookupInput): Promise<StoredGatewayCredential[]>;
  resolve: ResolveExecutionHostConnection;
  recognizes?(credentialId: string): boolean;
  selectedModels(input: ModelRouterCredentialLookupInput, connection: ExecutionHostConnection): Promise<string[]>;
}): (input: ModelRouterCredentialLookupInput) => Promise<StoredGatewayCredential[]> {
  return async (input) => {
    if (!input.explicitCredentialId) return options.credentials(input);
    const reserved = options.recognizes?.(input.explicitCredentialId);
    if (reserved === false) return options.credentials(input);
    if (input.deployment !== 'local') return reserved ? [] : options.credentials(input);
    input.signal?.throwIfAborted();
    const connection = await options.resolve({ ...input, credentialId: input.explicitCredentialId });
    if (!connection || connection.id !== input.explicitCredentialId) return reserved ? [] : options.credentials(input);

    const models = connection.enabled && executionHostConnectionAdmitted(options.registry, connection, input.deployment)
      ? await options.selectedModels(input, connection)
      : [];
    // Preserve the exact candidate even when unavailable so an identically
    // named ordinary row can never take over a host connection.
    return [{
      id: connection.id,
      credentialIri: connection.id,
      provider: connection.provider,
      authMode: connection.authMode,
      enabled: connection.enabled,
      models,
      metadata: { offeringId: connection.offeringId },
      executionHostConnection: connection,
    }];
  };
}
