import type { AuthContext } from '../../auth/AuthContext';
import { getWebId } from '../../auth/AuthContext';
import { readBoundedResponseBytes, type SpeechRequest } from '../audio';
import {
  createDefaultAudioUpstreamAdapterRegistry,
  deriveAudioUpstreamDialect,
  type AudioUpstreamAdapterRegistry,
  type AudioUpstreamDialect,
  type AudioUpstreamHttpRequest,
} from '../audio-adapters';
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
/** The platform free default speech-to-text model id when STT upstream is configured. */
export const DEPLOYMENT_BUILTIN_STT_MODEL_ID = 'linx-stt' as const;
/** The platform free default text-to-speech model id when TTS upstream is configured. */
export const DEPLOYMENT_BUILTIN_TTS_MODEL_ID = 'linx-tts' as const;
const DEFAULT_UPSTREAM_DECISION_MODEL = 'decision-model-stable';
const DEFAULT_UPSTREAM_STT_OPENAI_MODEL = 'whisper-large-v3-turbo';
const DEFAULT_UPSTREAM_STT_DASHSCOPE_MODEL = 'qwen3-asr-flash';
const DEFAULT_UPSTREAM_TTS_OPENAI_MODEL = 'gpt-4o-mini-tts';
const DEFAULT_UPSTREAM_TTS_DASHSCOPE_MODEL = 'qwen3-tts-flash';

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

export interface DeploymentBuiltinAudioConfig {
  /** Upstream OpenAI-compatible or DashScope base URL. */
  apiBase: string;
  /** Deployment-owned key; sent upstream only, never returned or logged. */
  apiKey: string;
  /** Physical upstream audio model id. */
  model: string;
  /** Audio upstream adapter dialect (`openai` or `dashscope`). */
  dialect: AudioUpstreamDialect;
}

export interface DeploymentBuiltinConnectionConfig {
  /** Upstream OpenAI-compatible base, for example `http://ai-gateway/v1`. Optional for decision/audio-only deployments. */
  apiBase?: string;
  /** Deployment-owned key; sent upstream only, never returned or logged. Optional for decision/audio-only deployments. */
  apiKey?: string;
  /** Public model id -> upstream model id. Defaults to identity. */
  modelMap: Readonly<Record<string, string>>;
  /** Optional deployment-owned decision model config for `linx-decision`. */
  decision?: DeploymentBuiltinDecisionConfig;
  /** Optional deployment-owned STT model config for `linx-stt`. */
  stt?: DeploymentBuiltinAudioConfig;
  /** Optional deployment-owned TTS model config for `linx-tts`. */
  tts?: DeploymentBuiltinAudioConfig;
}

/**
 * Reads the built-in connection from deployment env. It exists only on Cloud when at least one of:
 * - both `DEFAULT_API_BASE` and `DEFAULT_API_KEY` are set (chat builtin `linx`, `linx-lite`),
 * - decision builtin config (`DEFAULT_DECISION_API_BASE` + key fallback) is set (`linx-decision`),
 * - STT builtin config (`DEFAULT_STT_API_BASE` + key fallback, or mapped `linx-stt`) is set (`linx-stt`), or
 * - TTS builtin config (`DEFAULT_TTS_API_BASE` + key fallback, or mapped `linx-tts`) is set (`linx-tts`).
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
  const stt = resolveDeploymentBuiltinSttConfig(edition, env);
  const tts = resolveDeploymentBuiltinTtsConfig(edition, env);
  if (!hasChat && !decision && !stt && !tts) {
    return undefined;
  }
  return {
    ...(hasChat ? { apiBase, apiKey } : {}),
    modelMap: parseModelMap(env.DEFAULT_API_MODEL_MAP),
    ...(decision ? { decision } : {}),
    ...(stt ? { stt } : {}),
    ...(tts ? { tts } : {}),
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

/**
 * Reads the built-in free STT model config (`linx-stt`) from deployment env (Cloud-only).
 *
 * Enabled when:
 * 1. `DEFAULT_STT_API_BASE` is set (key: `DEFAULT_STT_API_KEY || DEFAULT_DECISION_API_KEY || DEFAULT_API_KEY`;
 *    model: `DEFAULT_STT_MODEL || modelMap['linx-stt'] || (dialect === 'dashscope' ? 'qwen3-asr-flash' : 'whisper-large-v3-turbo')`), OR
 * 2. `DEFAULT_API_BASE` + `DEFAULT_API_KEY` are set and `DEFAULT_API_MODEL_MAP` explicitly maps `'linx-stt'`.
 */
export function resolveDeploymentBuiltinSttConfig(
  edition: string,
  env: NodeJS.ProcessEnv = process.env,
): DeploymentBuiltinAudioConfig | undefined {
  if (edition !== 'cloud') {
    return undefined;
  }
  const fullMap = parseRawModelMap(env.DEFAULT_API_MODEL_MAP);
  const mappedModel = fullMap[DEPLOYMENT_BUILTIN_STT_MODEL_ID];
  const sttApiBase = env.DEFAULT_STT_API_BASE?.trim();
  if (sttApiBase) {
    const apiKey = env.DEFAULT_STT_API_KEY?.trim()
      || env.DEFAULT_DECISION_API_KEY?.trim()
      || env.DEFAULT_API_KEY?.trim();
    if (!apiKey) {
      return undefined;
    }
    const dialect = deriveAudioUpstreamDialect(sttApiBase);
    const defaultModel = dialect === 'dashscope'
      ? DEFAULT_UPSTREAM_STT_DASHSCOPE_MODEL
      : DEFAULT_UPSTREAM_STT_OPENAI_MODEL;
    const model = env.DEFAULT_STT_MODEL?.trim() || mappedModel || defaultModel;
    return {
      apiBase: sttApiBase,
      apiKey,
      model,
      dialect,
    };
  }
  const apiBase = env.DEFAULT_API_BASE?.trim();
  const apiKey = env.DEFAULT_API_KEY?.trim();
  if (apiBase && apiKey && mappedModel) {
    return {
      apiBase,
      apiKey,
      model: mappedModel,
      dialect: deriveAudioUpstreamDialect(apiBase),
    };
  }
  return undefined;
}

/**
 * Reads the built-in free TTS model config (`linx-tts`) from deployment env (Cloud-only).
 *
 * Enabled when:
 * 1. `DEFAULT_TTS_API_BASE` is set (key: `DEFAULT_TTS_API_KEY || DEFAULT_STT_API_KEY || DEFAULT_DECISION_API_KEY || DEFAULT_API_KEY`;
 *    model: `DEFAULT_TTS_MODEL || modelMap['linx-tts'] || (dialect === 'dashscope' ? 'qwen3-tts-flash' : 'gpt-4o-mini-tts')`), OR
 * 2. `DEFAULT_API_BASE` + `DEFAULT_API_KEY` are set and `DEFAULT_API_MODEL_MAP` explicitly maps `'linx-tts'`.
 */
export function resolveDeploymentBuiltinTtsConfig(
  edition: string,
  env: NodeJS.ProcessEnv = process.env,
): DeploymentBuiltinAudioConfig | undefined {
  if (edition !== 'cloud') {
    return undefined;
  }
  const fullMap = parseRawModelMap(env.DEFAULT_API_MODEL_MAP);
  const mappedModel = fullMap[DEPLOYMENT_BUILTIN_TTS_MODEL_ID];
  const ttsApiBase = env.DEFAULT_TTS_API_BASE?.trim();
  if (ttsApiBase) {
    const apiKey = env.DEFAULT_TTS_API_KEY?.trim()
      || env.DEFAULT_STT_API_KEY?.trim()
      || env.DEFAULT_DECISION_API_KEY?.trim()
      || env.DEFAULT_API_KEY?.trim();
    if (!apiKey) {
      return undefined;
    }
    const dialect = deriveAudioUpstreamDialect(ttsApiBase);
    const defaultModel = dialect === 'dashscope'
      ? DEFAULT_UPSTREAM_TTS_DASHSCOPE_MODEL
      : DEFAULT_UPSTREAM_TTS_OPENAI_MODEL;
    const model = env.DEFAULT_TTS_MODEL?.trim() || mappedModel || defaultModel;
    return {
      apiBase: ttsApiBase,
      apiKey,
      model,
      dialect,
    };
  }
  const apiBase = env.DEFAULT_API_BASE?.trim();
  const apiKey = env.DEFAULT_API_KEY?.trim();
  if (apiBase && apiKey && mappedModel) {
    return {
      apiBase,
      apiKey,
      model: mappedModel,
      dialect: deriveAudioUpstreamDialect(apiBase),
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
 * `linx-lite` (when chat builtin is configured), `linx-decision` (when decision config is
 * present), `linx-stt` (when STT config is present), and `linx-tts` (when TTS config is
 * present) to every verified Solid caller, routed through the deployment's upstream with the
 * deployment key. No Pod access is involved.
 */
export class DeploymentBuiltinConnection {
  public readonly id = DEPLOYMENT_BUILTIN_CONNECTION_ID;
  public readonly label = 'Xpod';
  private readonly client?: CloudGatewayModelsClient;
  private readonly modelMap: Readonly<Record<string, string>>;
  private readonly decision?: DeploymentBuiltinDecisionConfig;
  private readonly stt?: DeploymentBuiltinAudioConfig;
  private readonly tts?: DeploymentBuiltinAudioConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly audioAdapters: AudioUpstreamAdapterRegistry;
  private readonly allowPrivateNetwork: boolean;

  public constructor(
    config: DeploymentBuiltinConnectionConfig,
    options: {
      fetch?: typeof fetch;
      audioAdapters?: AudioUpstreamAdapterRegistry;
      allowPrivateNetwork?: boolean;
    } = {},
  ) {
    this.modelMap = config.modelMap;
    this.decision = config.decision;
    this.stt = config.stt;
    this.tts = config.tts;
    this.fetchImpl = options.fetch ?? fetch;
    this.audioAdapters = options.audioAdapters ?? createDefaultAudioUpstreamAdapterRegistry();
    this.allowPrivateNetwork = options.allowPrivateNetwork === true;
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

  public hasSttModel(): boolean {
    return this.stt !== undefined;
  }

  public hasTtsModel(): boolean {
    return this.tts !== undefined;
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
    return this.canonicalSpecialModel(this.decision !== undefined, DEPLOYMENT_BUILTIN_DECISION_MODEL_ID, model);
  }

  /** Bare canonical id for the built-in STT model when configured, else undefined. */
  public canonicalSttModel(model: string | undefined): string | undefined {
    return this.canonicalSpecialModel(this.stt !== undefined, DEPLOYMENT_BUILTIN_STT_MODEL_ID, model);
  }

  /** Bare canonical id for the built-in TTS model when configured, else undefined. */
  public canonicalTtsModel(model: string | undefined): string | undefined {
    return this.canonicalSpecialModel(this.tts !== undefined, DEPLOYMENT_BUILTIN_TTS_MODEL_ID, model);
  }

  /** True only for this connection's bare chat ids or its own qualified namespace. */
  public owns(model: string | undefined): boolean {
    return this.canonicalModel(model) !== undefined;
  }

  /** True only when the deployment decision model is configured and matches the requested model. */
  public ownsDecision(model: string | undefined): boolean {
    return this.canonicalDecisionModel(model) !== undefined;
  }

  /** True only when the deployment STT model is configured and matches the requested model. */
  public ownsStt(model: string | undefined): boolean {
    return this.canonicalSttModel(model) !== undefined;
  }

  /** True only when the deployment TTS model is configured and matches the requested model. */
  public ownsTts(model: string | undefined): boolean {
    return this.canonicalTtsModel(model) !== undefined;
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
    if (this.stt) {
      models.push({
        id: DEPLOYMENT_BUILTIN_STT_MODEL_ID,
        object: 'model' as const,
        owned_by: this.id,
        display_name: DEPLOYMENT_BUILTIN_STT_MODEL_ID,
        protocols: ['audioTranscriptions' as const],
        capabilities: { audioTranscriptions: true },
        custom_capabilities: ['speech_recognition'],
      });
    }
    if (this.tts) {
      models.push({
        id: DEPLOYMENT_BUILTIN_TTS_MODEL_ID,
        object: 'model' as const,
        owned_by: this.id,
        display_name: DEPLOYMENT_BUILTIN_TTS_MODEL_ID,
        protocols: ['audioSpeech' as const],
        capabilities: { audioSpeech: true },
        custom_capabilities: ['speech_synthesis'],
      });
    }
    return models;
  }

  private canonicalSpecialModel(
    enabled: boolean,
    canonicalId: string,
    model: string | undefined,
  ): string | undefined {
    if (!enabled || typeof model !== 'string') return undefined;
    const trimmed = model.trim();
    if (!trimmed) return undefined;
    const prefix = `${this.id}/`;
    const bare = trimmed.startsWith(prefix) ? trimmed.slice(prefix.length) : trimmed;
    return bare === canonicalId ? canonicalId : undefined;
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

  public async transcribeAudio(input: {
    auth: AuthContext;
    file: File;
    fields: Array<[string, string]>;
    signal?: AbortSignal;
    invocationMetadata?: GatewayInvocationMetadata;
  }): Promise<{ status: number; contentType: string; body: Uint8Array; model: string }> {
    if (!this.stt) {
      throw new GatewayProtocolError('Deployment STT model is not configured', {
        code: 'model_not_available',
        status: 404,
      });
    }
    if (!getWebId(input.auth)) {
      throw new GatewayProtocolError('Deployment STT inference requires a verified Solid identity', {
        code: 'credential_unavailable',
        status: 403,
      });
    }
    const adapter = this.audioAdapters.resolve(this.stt.apiBase, this.stt.dialect);
    try {
      const result = await adapter.transcribe(
        {
          apiBase: this.stt.apiBase,
          apiKey: this.stt.apiKey,
          model: this.stt.model,
          providerId: this.id,
          allowPrivateNetwork: this.allowPrivateNetwork,
          file: input.file,
          fields: input.fields,
          signal: input.signal,
          invocationMetadata: input.invocationMetadata,
        },
        this.audioHttpRequest(),
      );
      return {
        ...result,
        model: DEPLOYMENT_BUILTIN_STT_MODEL_ID,
      };
    } catch (error) {
      if (input.signal?.aborted) {
        throw input.signal.reason ?? new Error('aborted');
      }
      if (error instanceof GatewayProtocolError) {
        throw error;
      }
      throw new GatewayProtocolError('Deployment STT model is unreachable', {
        code: 'provider_error',
        status: 502,
      });
    }
  }

  public async synthesizeSpeech(input: {
    auth: AuthContext;
    request: SpeechRequest;
    signal?: AbortSignal;
    invocationMetadata?: GatewayInvocationMetadata;
  }): Promise<{ status: number; contentType: string; response: Response; model: string }> {
    if (!this.tts) {
      throw new GatewayProtocolError('Deployment TTS model is not configured', {
        code: 'model_not_available',
        status: 404,
      });
    }
    if (!getWebId(input.auth)) {
      throw new GatewayProtocolError('Deployment TTS inference requires a verified Solid identity', {
        code: 'credential_unavailable',
        status: 403,
      });
    }
    const adapter = this.audioAdapters.resolve(this.tts.apiBase, this.tts.dialect);
    try {
      const result = await adapter.synthesize(
        {
          apiBase: this.tts.apiBase,
          apiKey: this.tts.apiKey,
          model: this.tts.model,
          providerId: this.id,
          allowPrivateNetwork: this.allowPrivateNetwork,
          request: input.request,
          signal: input.signal,
          invocationMetadata: input.invocationMetadata,
        },
        this.audioHttpRequest(),
      );
      return {
        ...result,
        model: DEPLOYMENT_BUILTIN_TTS_MODEL_ID,
      };
    } catch (error) {
      if (input.signal?.aborted) {
        throw input.signal.reason ?? new Error('aborted');
      }
      if (error instanceof GatewayProtocolError) {
        throw error;
      }
      throw new GatewayProtocolError('Deployment TTS model is unreachable', {
        code: 'provider_error',
        status: 502,
      });
    }
  }

  private audioHttpRequest(): AudioUpstreamHttpRequest {
    return (request) => this.fetchImpl(request.url, {
      method: request.method,
      headers: request.headers,
      ...(request.body !== undefined ? { body: request.body } : {}),
      signal: request.signal,
      redirect: request.redirect,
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
