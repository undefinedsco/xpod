import type { StoreContext } from '../chatkit/store';
import { RdfRunContextRetriever, type RdfRunContextRetrieverOptions } from '../runs/RdfRunContextRetriever';
import type { RunContextRetriever } from '../runs/RunExecutionBackend';
import { PostgresRdfEngine } from '../../storage/rdf/PostgresRdfEngine';
import { SolidRdfEngine } from '../../storage/rdf/SolidRdfEngine';
import type { RdfAccessScope } from '../../storage/rdf/RdfAccessScope';
import type { RdfEngineLike } from '../../storage/rdf/types';
import type { ApiContainerConfig } from './types';
import type { PodChatKitStore } from '../chatkit';
import type { EmbeddingService } from '../../ai/service';
import type { AuthContext } from '../auth/AuthContext';
import { hasSolidClientCredentialsAuthority } from '../auth/AuthContext';
import { PodRdfAccessScopeResolver } from '../runs/PodRdfAccessScopeResolver';
import type { AiGatewayService } from '../ai-gateway/AiGatewayService';
import type { PodAccessFetchProvider } from '../ai-gateway/pod/OwnerPodAccess';
import type { PodBaseUrlResolver } from '../ai-gateway/pod/PodBaseUrlResolver';
import {
  DEFAULT_RDF_VECTOR_PROJECTION_POLICY_VERSION,
  normalizeRdfVectorModelVersion,
  RdfSearchIndexingService,
} from '../service/RdfSearchIndexingService';

export interface ApiRunContextRetrieverDependencies {
  podAccess?: PodAccessFetchProvider;
  podBaseUrlResolver?: PodBaseUrlResolver;
  chatKitStore?: Pick<PodChatKitStore, 'getAiConfig'>;
  embeddingService?: Partial<Pick<EmbeddingService, 'embed' | 'embedBatch'>>;
  gateway?: Pick<AiGatewayService, 'runInteractiveEmbedding'>;
}

export function createApiRdfEngine(config: ApiContainerConfig): RdfEngineLike | undefined {
  const connectionString = config.edition === 'local' && config.rdfIndexPath
    ? `sqlite:${config.rdfIndexPath}`
    : config.sparqlEndpoint;
  if (!connectionString) return undefined;

  if (isSqliteConnectionString(connectionString)) {
    const path = sqlitePathFromConnectionString(connectionString);
    return new SolidRdfEngine({
      index: { path },
      textIndex: { path },
      vectorIndex: { path },
    });
  }

  if (!isPostgresConnectionString(connectionString)) {
    return undefined;
  }

  return new PostgresRdfEngine({
    driver: 'pg',
    connectionString,
    rdfAccelerationProfile: 'pg-hot-operators',
    maintenanceIntervalMs: 0,
    textIndex: {
      driver: 'pg',
      connectionString,
      textSearchBackend: 'pg-native-fts',
    },
    vectorIndex: {
      driver: 'pg',
      connectionString,
      backend: 'component',
    },
  });
}

export function createApiRunContextRetriever(
  rdfEngine: RdfEngineLike | undefined,
  dependencies: ApiRunContextRetrieverDependencies = {},
): RunContextRetriever<StoreContext> | undefined {
  if (!rdfEngine) {
    return undefined;
  }

  const scopeResolver = dependencies.podAccess ? new PodRdfAccessScopeResolver({
    rdfEngine, podAccess: dependencies.podAccess, podBaseUrlResolver: dependencies.podBaseUrlResolver,
  }) : undefined;
  return new RdfRunContextRetriever({
    rdfEngine,
    embedding: createRunContextEmbeddingProvider(dependencies),
    accessScope: (input) => scopeResolver ? scopeResolver.resolve(input) : contextRdfAccessScope(input.context),
  });
}

export function createApiRdfSearchIndexingService(
  rdfEngine: RdfEngineLike | undefined,
  dependencies: ApiRunContextRetrieverDependencies = {},
): RdfSearchIndexingService | undefined {
  const { embeddingService } = dependencies;
  const embedBatch = embeddingService?.embedBatch?.bind(embeddingService);
  if (!rdfEngine || !embedBatch) {
    return undefined;
  }

  return new RdfSearchIndexingService({
    rdfEngine,
    embeddingService: { embedBatch },
  });
}

function createRunContextEmbeddingProvider(
  dependencies: ApiRunContextRetrieverDependencies,
): RdfRunContextRetrieverOptions<StoreContext>['embedding'] | undefined {
  const { chatKitStore, embeddingService, gateway } = dependencies;
  const embed = embeddingService?.embed?.bind(embeddingService);
  if (!chatKitStore || !embed) {
    return undefined;
  }

  return async (input) => {
    const auth = input.context.auth as AuthContext | undefined;
    if (!hasSolidClientCredentialsAuthority(auth)) {
      return undefined;
    }

    const config = await chatKitStore.getAiConfig({
      ...input.context,
      userId: auth.webId,
      auth,
    });
    if (!config?.embeddingModel || !config.apiKey) {
      return undefined;
    }

    const credential = {
      provider: config.providerId,
      apiKey: config.apiKey,
      baseUrl: config.baseUrl,
      proxyUrl: config.proxyUrl,
    };
    const model = config.embeddingModel;
    const embedding = gateway ? await gateway.runInteractiveEmbedding({
      webId: auth.webId, provider: config.providerId, credentialIri: config.credentialIri,
    }, (signal) => embed(input.prompt, credential, model, signal))
      : await embed(input.prompt, credential, model);
    return {
      embedding,
      provider: config.providerId,
      model: config.embeddingModel,
      modelVersion: normalizeRdfVectorModelVersion(config.embeddingModelVersion),
      inputKind: 'semantic',
      projectionPolicyVersion: DEFAULT_RDF_VECTOR_PROJECTION_POLICY_VERSION,
    };
  };
}

export function isPostgresConnectionString(value: string): boolean {
  return value.startsWith('postgres://') || value.startsWith('postgresql://');
}

export function isSqliteConnectionString(value: string): boolean {
  return value.startsWith('sqlite:');
}

function sqlitePathFromConnectionString(value: string): string {
  return value.slice('sqlite:'.length);
}

function contextRdfAccessScope(context: StoreContext): RdfAccessScope | undefined {
  const candidate = context.rdfAccessScope;
  if (!candidate || typeof candidate !== 'object') {
    return undefined;
  }
  const scope = candidate as Partial<RdfAccessScope>;
  if (typeof scope.basePath !== 'string' || !scope.basePath || typeof scope.mode !== 'string') {
    return undefined;
  }
  return scope as RdfAccessScope;
}
