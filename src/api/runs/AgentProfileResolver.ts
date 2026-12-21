import { getLoggerFor } from 'global-logger-factory';
import { isRuntimeKind, resolveAgentConfig } from '../../agents/config/resolve';
import type { ResolvedAgentConfig } from '../../agents/config/types';
import type { AuthContext } from '../auth/AuthContext';
import type { PodAccessFetchProvider, PodAccessRequestContext } from '../ai-gateway/pod/OwnerPodAccess';
import type { StoreContext } from '../chatkit/store';
import type { AgentRole, AgentRuntimeConfig } from './AgentRuntimeTypes';
import { SUPERAGENT_ORCHESTRATION_TOOL_NAMES } from './SuperAgentTools';

const logger = getLoggerFor('AgentProfileResolver');

export interface PodAgentProfileResolveDependencies {
  podAccess?: PodAccessFetchProvider;
  podBaseUrlResolver?: (webId: string) => Promise<string | undefined>;
  resolveConfig?: typeof resolveAgentConfig;
}

export type PodAgentProfileResolver<TContext = StoreContext> = (
  agentId: string | undefined,
  context: TContext | undefined,
) => Promise<ResolvedAgentConfig | null>;

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isHttpUrl(value: string | undefined): value is string {
  if (!value) {
    return false;
  }
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function extractWebId(context: StoreContext): string | undefined {
  const auth = context.auth as { type?: unknown; webId?: unknown } | undefined;
  if (auth?.type === 'solid') {
    const webId = nonEmptyString(auth.webId);
    if (webId) {
      return webId;
    }
  }
  return nonEmptyString(context.webId) ?? nonEmptyString(context._cachedWebId);
}

function extractExplicitPodBaseUrl(context: StoreContext): string | undefined {
  const candidates = [
    nonEmptyString(context.podUrl),
    nonEmptyString(context.podBaseUrl),
    nonEmptyString(context._cachedPodBaseUrl),
  ];
  return candidates.find((candidate) => isHttpUrl(candidate));
}

function extractExplicitFetch(context: StoreContext): typeof fetch | undefined {
  if (typeof context.authenticatedFetch === 'function') {
    return context.authenticatedFetch as typeof fetch;
  }
  if (typeof context._cachedFetch === 'function') {
    return context._cachedFetch as typeof fetch;
  }
  return undefined;
}

/**
 * Resolve a Pod-hosted Agent Profile (`/agents/<agentId>/AGENTS.md` + `.meta`)
 * for a Run execution context.
 *
 * Strictly backward-compatible: returns `null` quietly whenever `agentId` is
 * missing, Pod access / `podBaseUrl` is unavailable, `.meta` does not exist,
 * or Pod profile loading fails.
 */
export async function resolvePodAgentProfileForRun(
  agentId: string | undefined,
  storeContext: StoreContext | undefined,
  deps: PodAgentProfileResolveDependencies = {},
): Promise<ResolvedAgentConfig | null> {
  const normalizedAgentId = nonEmptyString(agentId);
  if (!normalizedAgentId || !storeContext || typeof storeContext !== 'object') {
    return null;
  }

  const webId = extractWebId(storeContext);

  let podBaseUrl = extractExplicitPodBaseUrl(storeContext);
  if (!podBaseUrl && webId && deps.podBaseUrlResolver) {
    try {
      const resolved = nonEmptyString(await deps.podBaseUrlResolver(webId));
      if (isHttpUrl(resolved)) {
        podBaseUrl = resolved;
      }
    } catch (error) {
      logger.debug(`Quietly skipping Pod agent profile "${normalizedAgentId}": podBaseUrl lookup failed: ${String(error)}`);
      return null;
    }
  }
  if (!podBaseUrl) {
    return null;
  }

  let authenticatedFetch = extractExplicitFetch(storeContext);
  if (!authenticatedFetch && webId && deps.podAccess) {
    try {
      const auth = storeContext.auth as AuthContext | undefined;
      const taskCredential = storeContext.taskCredential as PodAccessRequestContext['taskCredential'];
      authenticatedFetch = await deps.podAccess.getPodFetch(webId, {
        auth,
        ...(taskCredential ? { taskCredential } : {}),
      });
    } catch (error) {
      logger.debug(`Quietly skipping Pod agent profile "${normalizedAgentId}": Pod fetch unavailable: ${String(error)}`);
      return null;
    }
  }
  if (!authenticatedFetch) {
    return null;
  }

  const loader = deps.resolveConfig ?? resolveAgentConfig;
  try {
    return await loader(normalizedAgentId, {
      podBaseUrl,
      authenticatedFetch,
      ...(webId ? { webId } : {}),
    });
  } catch (error) {
    logger.warn(`Failed to load Pod agent profile "${normalizedAgentId}", falling back to default runtime config: ${String(error)}`);
    return null;
  }
}

export function createPodAgentProfileResolver(
  deps: PodAgentProfileResolveDependencies,
): PodAgentProfileResolver<StoreContext> {
  return (agentId, context) => resolvePodAgentProfileForRun(agentId, context, deps);
}

function normalizeToolList(values: unknown): string[] | undefined {
  if (!Array.isArray(values)) {
    return undefined;
  }
  const normalized = values
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  return normalized.length > 0 ? Array.from(new Set(normalized)) : undefined;
}

function intersectToolLists(base: string[] | undefined, override: string[] | undefined): string[] | undefined {
  if (!base?.length) {
    return override;
  }
  if (!override?.length) {
    return base;
  }
  const overrideLower = new Set(override.map((tool) => tool.toLowerCase()));
  return base.filter((tool) => overrideLower.has(tool.toLowerCase()));
}

function unionToolLists(base: string[] | undefined, extra: string[] | undefined): string[] | undefined {
  const merged = [...(base ?? []), ...(extra ?? [])];
  return merged.length > 0 ? Array.from(new Set(merged)) : undefined;
}

export interface MergeAgentProfileInput {
  runtimeConfig: AgentRuntimeConfig;
  agentId?: string;
  profile?: ResolvedAgentConfig | null;
  explicitRole?: AgentRole;
  allowedTools?: string[];
  disallowedTools?: string[];
  model?: string;
}

/**
 * Merge a resolved Pod Agent Profile and optional task/thread overrides into
 * `AgentRuntimeConfig` while enforcing SuperAgent role & plan-mode invariants.
 */
export function mergeAgentProfileIntoRuntimeConfig(input: MergeAgentProfileInput): AgentRuntimeConfig {
  const { runtimeConfig, profile } = input;
  const normalizedAgentId = nonEmptyString(input.agentId)
    ?? nonEmptyString(profile?.id)
    ?? nonEmptyString(runtimeConfig.agentConfig?.id);
  const explicitRole = input.explicitRole ?? runtimeConfig.agentRole;
  const isCanonicalSuperAgent = normalizedAgentId?.toLowerCase() === 'superagent';
  const profileRole = profile?.agentRole ?? runtimeConfig.agentConfig?.agentRole;

  let effectiveRole: AgentRole | undefined;
  if (explicitRole === 'worker' && !isCanonicalSuperAgent) {
    // Dispatched workers are hard-locked to 'worker' even if a Pod profile says otherwise.
    effectiveRole = 'worker';
  } else if (
    isCanonicalSuperAgent
    || explicitRole === 'superagent'
    || profileRole === 'superagent'
  ) {
    effectiveRole = 'superagent';
  } else if (profileRole === 'worker') {
    effectiveRole = 'worker';
  }

  const baseConfig = profile ?? runtimeConfig.agentConfig;
  const overrideAllowed = normalizeToolList(input.allowedTools);
  const overrideDisallowed = normalizeToolList(input.disallowedTools);
  const baseAllowed = normalizeToolList(baseConfig?.allowedTools);
  const baseDisallowed = normalizeToolList(baseConfig?.disallowedTools);

  let mergedAllowed = intersectToolLists(baseAllowed, overrideAllowed);
  let mergedDisallowed = unionToolLists(baseDisallowed, overrideDisallowed);
  if (effectiveRole === 'worker') {
    mergedAllowed = mergedAllowed?.filter((tool) => !SUPERAGENT_ORCHESTRATION_TOOL_NAMES.has(tool.toLowerCase()));
  }

  const effectivePermissionMode = effectiveRole === 'superagent'
    ? 'plan'
    : baseConfig?.permissionMode;
  const effectiveModel = nonEmptyString(input.model)
    ?? nonEmptyString(baseConfig?.model);

  let mergedAgentConfig: ResolvedAgentConfig | undefined;
  if (baseConfig) {
    mergedAgentConfig = {
      ...baseConfig,
      ...(effectiveRole ? { agentRole: effectiveRole } : {}),
      ...(effectiveModel ? { model: effectiveModel } : {}),
      ...(effectivePermissionMode ? { permissionMode: effectivePermissionMode } : {}),
      ...(mergedAllowed !== undefined ? { allowedTools: mergedAllowed } : {}),
      ...(mergedDisallowed !== undefined ? { disallowedTools: mergedDisallowed } : {}),
    };
  } else if (
    effectiveRole === 'superagent'
    || normalizedAgentId
    || effectiveModel
    || mergedAllowed !== undefined
    || mergedDisallowed !== undefined
  ) {
    const id = normalizedAgentId ?? (effectiveRole === 'superagent' ? 'superagent' : 'worker');
    mergedAgentConfig = {
      id,
      displayName: id,
      systemPrompt: '',
      executorType: isRuntimeKind(runtimeConfig.runner.type) ? runtimeConfig.runner.type : 'pi',
      ...(effectiveRole ? { agentRole: effectiveRole } : {}),
      ...(effectiveModel ? { model: effectiveModel } : {}),
      ...(effectivePermissionMode ? { permissionMode: effectivePermissionMode } : {}),
      ...(mergedAllowed !== undefined ? { allowedTools: mergedAllowed } : {}),
      ...(mergedDisallowed !== undefined ? { disallowedTools: mergedDisallowed } : {}),
      mcpServers: {},
      skills: [],
      enabled: true,
    };
  }

  return {
    ...runtimeConfig,
    ...(effectiveRole ? { agentRole: effectiveRole } : {}),
    ...(mergedAgentConfig ? { agentConfig: mergedAgentConfig } : {}),
  };
}
