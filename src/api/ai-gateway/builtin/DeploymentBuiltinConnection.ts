import type { AuthContext } from '../../auth/AuthContext';
import { getWebId } from '../../auth/AuthContext';
import { readBoundedResponseBytes } from '../audio';
import { CloudGatewayModelsClient } from '../CloudGatewayModelsClient';
import {
  buildDecisionEndpointUrl,
  deriveDecisionWireFormat,
  MAX_DECISION_RESPONSE_BYTES,
  parseDecisionUpstreamResponse,
  serializeDecisionUpstreamBody,
  type DecisionRequest,
  type DecisionResponse,
  type DecisionWireFormat,
} from '../decisions';
import { GatewayProtocolError } from '../errors';
import { gatewayInvocationHeaders, type GatewayInvocationMetadata } from '../InvocationMetadata';
import type { GatewayModelProjection } from '../routing/ModelRouter';

/** Provider id reported for the deployment built-in connection. */
export const DEPLOYMENT_BUILTIN_CONNECTION_ID = 'xpod-builtin';
/** The platform chat entry models every Cloud deployment offers. */
export const DEPLOYMENT_BUILTIN_MODEL_IDS = ['linx', 'linx-lite'] as const;
/** The platform free default decision model id when decision upstream is configured. */
export const DEPLOYMENT_BUILTIN_DECISION_MODEL_ID = 'linx-decision' as const;
const DEFAULT_UPSTREAM_DECISION_MODEL = 'decision-model-stable';

export interface DeploymentBuiltinDecisionConfig {
  /** Upstream decisions or systemone endpoint base URL. */
  apiBase: string;
  /** Deployment-owned key; sent upstream only, never returned or logged. */
  apiKey: string;
  /** Physical upstream decision model id. */
  model: string;
  /** Auto-derived from URL path (`/systemone` vs `/decisions`) unless explicitly provided. */
  wireFormat: DecisionWireFormat;
}

export interface DeploymentBuiltinConnectionConfig {
  /** Upstream OpenAI-compatible base, for example `http://ai-gateway/v1`. Optional for decision-only deployments. */
  apiBase?: string;
  /** Deployment-owned key; sent upstream only, never returned or logged. Optional for decision-only deployments. */
  apiKey?: string;
  /** Public model id -> upstream model id. Defaults to identity. */
  modelMap: Readonly<Record<string, string>>;
  /** Optional deployment-owned decision model config for `linx-decision`. */
  decision?: DeploymentBuiltinDecisionConfig;
}

/**
 * Reads the built-in connection from deployment env. It exists only on Cloud when either:
 * - both `DEFAULT_API_BASE` and `DEFAULT_API_KEY` are set (chat builtin `linx`, `linx-lite`), or
 * - decision builtin config (`DEFAULT_DECISION_API_BASE` + `DEFAULT_DECISION_API_KEY`) is set
 *   (decision-only deployment offering `linx-decision`).
 */
export function resolveDeploymentBuiltinConfig(
  edition: string,
  env: NodeJS.ProcessEnv = process.env,
): DeploymentBuiltinConnectionConfig | undefined {
  if (edition !== 'cloud') {
    return undefined;
  }
  const apiBase = env.DEFAULT_API_BASE?.trim();
  const apiKey = env.DEFAULT_API_KEY?.trim();
  const hasChat = Boolean(apiBase && apiKey);
  const decision = resolveDeploymentBuiltinDecisionConfig(edition, env);
  if (!hasChat && !decision) {
    return undefined;
  }
  return {
    ...(hasChat ? { apiBase, apiKey } : {}),
    modelMap: parseModelMap(env.DEFAULT_API_MODEL_MAP),
    ...(decision ? { decision } : {}),
  };
}

/**
 * Reads the built-in free decision model config from deployment env (Cloud-only).
 *
 * Enabled when:
 * 1. `DEFAULT_DECISION_API_BASE` is set (key: `DEFAULT_DECISION_API_KEY || DEFAULT_API_KEY`;
 *    upstream model: `DEFAULT_DECISION_MODEL || modelMap['linx-decision'] || 'decision-model-stable'`), OR
 * 2. `DEFAULT_API_BASE` + `DEFAULT_API_KEY` are set and `DEFAULT_API_MODEL_MAP` explicitly maps
 *    `'linx-decision'`.
 *
 * The wire dialect (`systemone` vs `decisions`) is auto-derived from the URL path.
 */
export function resolveDeploymentBuiltinDecisionConfig(
  edition: string,
  env: NodeJS.ProcessEnv = process.env,
): DeploymentBuiltinDecisionConfig | undefined {
  if (edition !== 'cloud') {
    return undefined;
  }
  const fullMap = parseRawModelMap(env.DEFAULT_API_MODEL_MAP);
  const mappedDecisionModel = fullMap[DEPLOYMENT_BUILTIN_DECISION_MODEL_ID];
  const decisionApiBase = env.DEFAULT_DECISION_API_BASE?.trim();
  if (decisionApiBase) {
    const apiKey = env.DEFAULT_DECISION_API_KEY?.trim() || env.DEFAULT_API_KEY?.trim();
    if (!apiKey) {
      return undefined;
    }
    const model = env.DEFAULT_DECISION_MODEL?.trim()
      || mappedDecisionModel
      || DEFAULT_UPSTREAM_DECISION_MODEL;
    return {
      apiBase: decisionApiBase,
      apiKey,
      model,
      wireFormat: deriveDecisionWireFormat(decisionApiBase),
    };
  }
  const apiBase = env.DEFAULT_API_BASE?.trim();
  const apiKey = env.DEFAULT_API_KEY?.trim();
  if (apiBase && apiKey && mappedDecisionModel) {
    return {
      apiBase,
      apiKey,
      model: mappedDecisionModel,
      wireFormat: deriveDecisionWireFormat(apiBase),
    };
  }
  return undefined;
}

function parseRawModelMap(raw: string | undefined): Record<string, string> {
  if (!raw?.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const map: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string' && value.trim()) {
        map[key] = value.trim();
      }
    }
    return map;
  } catch {
    return {};
  }
}

function parseModelMap(raw: string | undefined): Record<string, string> {
  const full = parseRawModelMap(raw);
  const map: Record<string, string> = {};
  for (const key of DEPLOYMENT_BUILTIN_MODEL_IDS) {
    if (full[key]) {
      map[key] = full[key];
    }
  }
  return map;
}

/**
 * First-class AI Connection owned by the deployment (not by any Pod): exposes `linx` and
 * `linx-lite` (when chat builtin is configured) and `linx-decision` (when decision config is
 * present) to every verified Solid caller, routed through the deployment's upstream with the
 * deployment key. No Pod access is involved.
 */
export class DeploymentBuiltinConnection {
  public readonly id = DEPLOYMENT_BUILTIN_CONNECTION_ID;
  public readonly label = 'Xpod';
  private readonly client?: CloudGatewayModelsClient;
  private readonly modelMap: Readonly<Record<string, string>>;
  private readonly decision?: DeploymentBuiltinDecisionConfig;
  private readonly fetchImpl: typeof fetch;

  public constructor(config: DeploymentBuiltinConnectionConfig, options: { fetch?: typeof fetch } = {}) {
    this.modelMap = config.modelMap;
    this.decision = config.decision;
    this.fetchImpl = options.fetch ?? fetch;
    if (config.apiBase && config.apiKey) {
      const apiKey = config.apiKey;
      this.client = new CloudGatewayModelsClient({
        cloudGatewayOrigin: new URL(config.apiBase).origin,
        apiBaseUrl: config.apiBase,
        deploymentOwned: true,
        fetch: options.fetch,
        authorize: (auth) => (getWebId(auth) ? `Bearer ${apiKey}` : undefined),
        rewriteBody: (body, auth) => this.rewrite(body, auth),
      });
    }
  }

  public get modelIds(): readonly string[] {
    return this.client ? DEPLOYMENT_BUILTIN_MODEL_IDS : [];
  }

  public hasDecisionModel(): boolean {
    return this.decision !== undefined;
  }

  /**
   * Bare canonical id for a chat model this connection owns, else undefined.
   *
   * The provider pool advertises this built-in as `xpod-builtin`, so a client
   * following that provider/model reference sends `xpod-builtin/linx`. Its OWN
   * prefix is stripped once; a bare declared id is returned as-is. Anything
   * else (another provider's prefix, `custom/linx`, an undeclared id, empty)
   * yields undefined so callers leave the reference untouched.
   */
  public canonicalModel(model: string | undefined): string | undefined {
    if (!this.client || typeof model !== 'string') return undefined;
    const trimmed = model.trim();
    if (!trimmed) return undefined;
    const prefix = `${this.id}/`;
    // Only declared ids qualify; `xpod-builtin/other` must not become `other`.
    const bare = trimmed.startsWith(prefix) ? trimmed.slice(prefix.length) : trimmed;
    return (DEPLOYMENT_BUILTIN_MODEL_IDS as readonly string[]).includes(bare) ? bare : undefined;
  }

  /** Bare canonical id for the built-in decision model when configured, else undefined. */
  public canonicalDecisionModel(model: string | undefined): string | undefined {
    if (!this.decision || typeof model !== 'string') return undefined;
    const trimmed = model.trim();
    if (!trimmed) return undefined;
    const prefix = `${this.id}/`;
    const bare = trimmed.startsWith(prefix) ? trimmed.slice(prefix.length) : trimmed;
    return bare === DEPLOYMENT_BUILTIN_DECISION_MODEL_ID ? DEPLOYMENT_BUILTIN_DECISION_MODEL_ID : undefined;
  }

  /** True only for this connection's bare chat ids or its own qualified namespace. */
  public owns(model: string | undefined): boolean {
    return this.canonicalModel(model) !== undefined;
  }

  /** True only when the deployment decision model is configured and matches the requested model. */
  public ownsDecision(model: string | undefined): boolean {
    return this.canonicalDecisionModel(model) !== undefined;
  }

  /** Static projection: listing never depends on upstream reachability or the caller's Pod. */
  public listModels(): GatewayModelProjection[] {
    const models: GatewayModelProjection[] = this.client
      ? DEPLOYMENT_BUILTIN_MODEL_IDS.map((id) => ({
          id,
          object: 'model' as const,
          owned_by: this.id,
          display_name: id,
          protocols: ['chatCompletions' as const, 'responses' as const],
        }))
      : [];
    if (this.decision) {
      models.push({
        id: DEPLOYMENT_BUILTIN_DECISION_MODEL_ID,
        object: 'model' as const,
        owned_by: this.id,
        display_name: DEPLOYMENT_BUILTIN_DECISION_MODEL_ID,
        protocols: ['decisions' as const],
        capabilities: { decision: true },
        custom_capabilities: ['decision'],
      });
    }
    return models;
  }

  public completeJson(input: Parameters<CloudGatewayModelsClient['completeJson']>[0]): ReturnType<CloudGatewayModelsClient['completeJson']> {
    if (!this.client) {
      return Promise.reject(new GatewayProtocolError('Deployment chat model is not configured', {
        code: 'model_not_available',
        status: 404,
      }));
    }
    return this.client.completeJson(input);
  }

  public executeStream(input: Parameters<CloudGatewayModelsClient['executeStream']>[0]): ReturnType<CloudGatewayModelsClient['executeStream']> {
    if (!this.client) {
      throw new GatewayProtocolError('Deployment chat model is not configured', {
        code: 'model_not_available',
        status: 404,
      });
    }
    return this.client.executeStream(input);
  }

  public async executeDecision(input: {
    auth: AuthContext;
    request: DecisionRequest;
    signal?: AbortSignal;
    invocationMetadata?: GatewayInvocationMetadata;
  }): Promise<DecisionResponse> {
    if (!this.decision) {
      throw new GatewayProtocolError('Deployment decision model is not configured', {
        code: 'model_not_available',
        status: 404,
      });
    }
    const webId = getWebId(input.auth);
    if (!webId) {
      throw new GatewayProtocolError('Deployment decision inference requires a verified Solid identity', {
        code: 'credential_unavailable',
        status: 403,
      });
    }
    const url = buildDecisionEndpointUrl(this.decision.apiBase, this.decision.wireFormat);
    const body = serializeDecisionUpstreamBody(input.request, this.decision.wireFormat, this.decision.model);
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          ...gatewayInvocationHeaders(input.invocationMetadata),
          accept: 'application/json',
          authorization: `Bearer ${this.decision.apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: input.signal,
        redirect: 'error',
      });
    } catch {
      if (input.signal?.aborted) {
        throw input.signal.reason ?? new Error('aborted');
      }
      throw new GatewayProtocolError('Deployment decision model is unreachable', {
        code: 'provider_error',
        status: 502,
      });
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new GatewayProtocolError('Deployment decision model failed', {
        code: 'provider_error',
        status: response.status >= 400 && response.status <= 599 ? response.status : 502,
      });
    }
    let rawBytes: Uint8Array;
    try {
      rawBytes = await readBoundedResponseBytes(response, MAX_DECISION_RESPONSE_BYTES, {
        failOnTruncate: true,
        errorMessage: 'Deployment decision response exceeded maximum allowed size',
      });
    } catch (error) {
      if (input.signal?.aborted) {
        throw input.signal.reason ?? new Error('aborted');
      }
      if (error instanceof GatewayProtocolError) {
        throw error;
      }
      throw new GatewayProtocolError('Deployment decision model failed', {
        code: 'provider_error',
        status: 502,
      });
    }
    let payload: unknown;
    try {
      payload = JSON.parse(new TextDecoder().decode(rawBytes));
    } catch {
      payload = undefined;
    }
    return parseDecisionUpstreamResponse(payload, input.request, {
      model: DEPLOYMENT_BUILTIN_DECISION_MODEL_ID,
    });
  }

  private rewrite(body: unknown, auth: AuthContext): unknown {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
    const record = { ...(body as Record<string, unknown>) };
    // Normalize the caller's own-qualified reference to the bare canonical id
    // BEFORE the deployment model map, so the upstream receives the configured
    // physical model and never `xpod-builtin/linx`.
    const model = this.canonicalModel(typeof record.model === 'string' ? record.model : undefined)
      ?? (typeof record.model === 'string' ? record.model.trim() : '');
    record.model = this.modelMap[model] ?? model;
    // Attribution for the ai-gateway (LiteLLM treats `user` as the end user): the verified WebID.
    const webId = getWebId(auth);
    if (webId) record.user = webId;
    return record;
  }
}
