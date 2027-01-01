import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { createXpodAiConnectionsClient } from '../../../api/ai-connections';
import {
  fetchAiConfig,
  scheduleAiConfigRebuild,
  updateAiConfig,
  type AiConfigCapabilities,
  type AiConfigPolicy,
  type AiConfigPolicyPatch,
  type AiConfigLifecycleSnapshot,
  type AiConfigRebuildTarget,
} from '../../../api/ai-config';
import { useXpodSolidRuntime } from '../../../solid/useXpodSolidRuntime';
import { aiModelResource, AI_MODEL_CLASS_DEFAULT_CAPABILITY, toAIModelClassUri, toAIModelCapabilityUri, toAIModelCapabilityName } from '@undefineds.co/models';
import { aiConfigModelRef } from '@undefineds.co/models/ai-config';
import { AiConnectionsRequestError, type AiGatewayCatalogModel, type AiGatewayModel } from '@undefineds.co/ai-connections/client';
import { createXpodAiConnectionsPodStore, podModelReference } from '../../../extensions/XpodAiConnectionsPodStore';

interface AiConfigContextValue {
  config?: AiConfigPolicy;
  capabilities?: AiConfigCapabilities;
  lifecycle?: AiConfigLifecycleSnapshot;
  models: AiConfigModelOption[];
  gatewayCatalog: { status: 'loading' | 'available' | 'unauthorized' | 'error'; models: AiGatewayCatalogModel[] };
  loading: boolean;
  saving: boolean;
  rebuilding: boolean;
  error?: string;
  reload(): void;
  save(patch: AiConfigPolicyPatch): Promise<void>;
  rebuild(target: AiConfigRebuildTarget): Promise<void>;
  saveAndRebuild(patch: AiConfigPolicyPatch, target: AiConfigRebuildTarget): Promise<void>;
}

const AiConfigContext = createContext<AiConfigContextValue | undefined>(undefined);

/**
 * How often a queued rebuild is polled while the page is waiting on it.
 *
 * The queue is drained by the API service, so the page can only learn a job's
 * outcome by asking again; two seconds keeps the progress line moving without
 * turning the settings page into a busy loop.
 */
const REBUILD_POLL_INTERVAL_MS = 2_000;

export function AiConfigProvider({ children }: { children: ReactNode }) {
  const runtime = useXpodSolidRuntime();
  const [config, setConfig] = useState<AiConfigPolicy>();
  const [capabilities, setCapabilities] = useState<AiConfigCapabilities>();
  const [models, setModels] = useState<AiConfigModelOption[]>([]);
  const [gatewayCatalog, setGatewayCatalog] = useState<AiConfigContextValue['gatewayCatalog'] & { webId: string; podUrl: string }>();
  const [lifecycle, setLifecycle] = useState<AiConfigLifecycleSnapshot>();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [rebuilding, setRebuilding] = useState(false);
  const [error, setError] = useState<string>();
  const [loadRequest, setLoadRequest] = useState(0);
  const hasRuntimeTarget = Boolean(runtime.webId && runtime.currentPod);

  useEffect(() => {
    if (!runtime.webId || !runtime.currentPod) {
      return;
    }
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled || !runtime.webId || !runtime.currentPod) return;
      setLoading(true);
      setError(undefined);
      setGatewayCatalog({ webId: runtime.webId, podUrl: runtime.currentPod.podUrl, status: 'loading', models: [] });
      const client = createXpodAiConnectionsClient({
        webId: runtime.webId,
        podUrl: runtime.currentPod.podUrl,
        authenticatedFetch: runtime.fetch,
      });
      const gatewayScope = { webId: runtime.webId, podUrl: runtime.currentPod.podUrl };
      if (client.listGatewayCatalogModels) {
        void client.listGatewayCatalogModels().then(models => {
          if (!cancelled) setGatewayCatalog({ ...gatewayScope, status: 'available', models });
        }).catch((reason: unknown) => {
          if (!cancelled) setGatewayCatalog({ ...gatewayScope, models: [], status: reason instanceof AiConnectionsRequestError && (reason.status === 401 || reason.status === 403) ? 'unauthorized' : 'error' });
        });
      } else {
        setGatewayCatalog({ ...gatewayScope, status: 'error', models: [] });
      }
      // The routing projection publishes what the account picked; the Pod
      // catalog holds every model a sync discovered. A Pod that only picked chat
      // models would otherwise offer no embedding model at all, which is exactly
      // the assignment this page exists to make.
      const podModelsPromise = createXpodAiConnectionsPodStore({
        database: runtime.currentPod.database,
        authenticatedFetch: runtime.fetch,
        podUrl: runtime.currentPod.podUrl,
        webId: runtime.currentPod.webId,
      }).listModels?.() as Promise<AiGatewayModel[]> | undefined;
      const catalogModels = podModelsPromise?.catch(() => [] as AiGatewayModel[])
        ?? Promise.resolve([] as AiGatewayModel[]);
      void Promise.all([
        fetchAiConfig(runtime.fetch),
        client.listModels().catch(() => []),
        catalogModels,
      ]).then(([result, publishedModels, catalogModels]) => {
        if (cancelled) return;
        setConfig(result.config);
        setCapabilities(result.capabilities);
        setLifecycle(result.lifecycle);
        setModels(toAiConfigModelOptions(mergeModelCatalog(catalogModels, publishedModels), gatewayScope.podUrl));
      }).catch((reason: unknown) => {
        if (!cancelled) setError(reason instanceof Error ? reason.message : String(reason));
      }).finally(() => {
        if (!cancelled) setLoading(false);
      });
    });
    return () => { cancelled = true; };
  }, [loadRequest, runtime.currentPod, runtime.fetch, runtime.webId]);

  const reload = useCallback(() => {
    setLoadRequest((current) => current + 1);
  }, []);

  /**
   * Follow a queued rebuild to its outcome.
   *
   * A model switch only takes effect once the derived index is rebuilt with the
   * new model, so the page that asked for the rebuild has to show it running
   * instead of leaving the user on a saved form. Only the lifecycle is replaced
   * here: re-applying `config` would discard the unsaved edits the panels hold
   * while the rebuild is in flight.
   */
  const pendingRebuilds = lifecycle?.pending ?? 0;
  useEffect(() => {
    if (pendingRebuilds <= 0 || !runtime.webId || !runtime.currentPod) {
      return;
    }
    let cancelled = false;
    const timer = setInterval(() => {
      void fetchAiConfig(runtime.fetch)
        .then((result) => { if (!cancelled) setLifecycle(result.lifecycle); })
        .catch(() => undefined);
    }, REBUILD_POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [pendingRebuilds, runtime.currentPod, runtime.fetch, runtime.webId]);

  const save = useCallback(async (patch: AiConfigPolicyPatch) => {
    setSaving(true);
    setError(undefined);
    try {
      const result = await updateAiConfig(runtime.fetch, patch);
      setConfig(result.config);
      setCapabilities(result.capabilities);
      setLifecycle(result.lifecycle);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      throw reason;
    } finally {
      setSaving(false);
    }
  }, [runtime.fetch]);

  const rebuild = useCallback(async (target: AiConfigRebuildTarget) => {
    setRebuilding(true);
    setError(undefined);
    try {
      const job = await scheduleAiConfigRebuild(runtime.fetch, target);
      setLifecycle((current) => ({
        configurationVersion: current?.configurationVersion,
        pending: (current?.pending ?? 0) + 1,
        recent: [job, ...(current?.recent ?? [])].slice(0, 20),
      }));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      throw reason;
    } finally {
      setRebuilding(false);
    }
  }, [runtime.fetch]);

  const saveAndRebuild = useCallback(async (patch: AiConfigPolicyPatch, target: AiConfigRebuildTarget) => {
    await save(patch);
    await rebuild(target);
  }, [rebuild, save]);

  const effectiveLoading = hasRuntimeTarget ? loading : false;
  const activeGatewayCatalog = useMemo<AiConfigContextValue['gatewayCatalog']>(() => !hasRuntimeTarget
    ? { status: 'unauthorized', models: [] }
    : gatewayCatalog && gatewayCatalog.webId === runtime.webId && gatewayCatalog.podUrl === runtime.currentPod?.podUrl
      ? gatewayCatalog
      : { status: 'loading', models: [] }, [hasRuntimeTarget, gatewayCatalog, runtime.webId, runtime.currentPod?.podUrl]);
  const value = useMemo(() => ({ config, capabilities, lifecycle, models, gatewayCatalog: activeGatewayCatalog, loading: effectiveLoading, saving, rebuilding, error, reload, save, rebuild, saveAndRebuild }), [
    capabilities, config, effectiveLoading, error, lifecycle, models, activeGatewayCatalog, rebuild, rebuilding, reload, save, saveAndRebuild, saving,
  ]);
  return <AiConfigContext.Provider value={value}>{children}</AiConfigContext.Provider>;
}

export interface AiConfigModelOption {
  id: string;
  displayName?: string;
  owner: string;
  ref: string;
  capabilities: string[];
  /**
   * Gateway-issued request id confirmed for exactly this owner+model.
   *
   * A bare model id cannot select one owner when two connections publish the
   * same id; this qualifier can. It is deliberately separate from `ref`: the
   * saved Pod reference and its provider stay the exact assignment identity.
   */
  routeId?: string;
}

/**
 * Pod catalog first, published projection as the enrichment.
 *
 * One model can arrive from both sources: the Pod row carries the stored type and
 * the identity it is stored under, the projection carries the catalog's
 * capability set. Folding them keeps the union of both, so an embedding model
 * stays recognizable and a chat model keeps every mark the catalog declares.
 *
 * The Pod supplies the resource key for assignments. Routing metadata comes from
 * the published projection for the same owner and model.
 */
// eslint-disable-next-line react-refresh/only-export-components -- pure helper exported for focused tests and model assignment controls.
export function mergeModelCatalog(catalog: AiGatewayModel[], published: AiGatewayModel[]): AiGatewayModel[] {
  const merged = new Map<string, AiGatewayModel>()
  const keyOf = (model: AiGatewayModel): string => `${model.provider}\u0000${modelCatalogId(model.id)}`
  const routes = new Map<string, Set<string>>()
  for (const model of published) {
    if (!model.routeId) continue
    const key = keyOf(model)
    const ids = routes.get(key) ?? new Set<string>()
    ids.add(model.routeId)
    routes.set(key, ids)
  }
  for (const model of [...catalog, ...published.map(model => ({ ...model, resourceId: undefined }))]) {
    const key = keyOf(model)
    const existing = merged.get(key)
    if (!existing) {
      merged.set(key, { ...model, id: modelCatalogId(model.id) })
      continue
    }
    const capabilities = [...new Set([...(existing.capabilities ?? []), ...(model.capabilities ?? [])])]
    merged.set(key, {
      ...existing,
      ...model,
      id: modelCatalogId(model.id),
      resourceId: existing.resourceId ?? model.resourceId,
      displayName: existing.displayName ?? model.displayName,
      availability: existing.availability === 'available' ? existing.availability : model.availability,
      modelType: existing.modelType ?? model.modelType,
      ...(capabilities.length > 0 ? { capabilities } : {}),
      ...(existing.inputModalities ?? model.inputModalities
        ? { inputModalities: existing.inputModalities ?? model.inputModalities }
        : {}),
    })
  }
  for (const [key, model] of merged) {
    const ids = routes.get(key)
    if (ids?.size === 1) model.routeId = ids.values().next().value
    else delete model.routeId
  }
  return [...merged.values()]
}

/** A model id is the fragment it names, whatever document it is stored under. */
function modelCatalogId(id: string): string {
  const fragment = id.lastIndexOf('#')
  return fragment >= 0 ? id.slice(fragment + 1) : id
}

// eslint-disable-next-line react-refresh/only-export-components -- pure helper exported for focused tests and model assignment controls.
export function toAiConfigModelOptions(models: AiGatewayModel[], podUrl: string): AiConfigModelOption[] {
  return models.flatMap((model) => {
    const resourceId = model.resourceId ?? aiModelResource.parseRef(aiConfigModelRef(model.provider, model.id))?.resourceId;
    const ref = resourceId && podModelReference(podUrl, resourceId);
    if (!ref) return [];
    const capabilities = [...(model.capabilities ?? [])];
    const modelClass = model.modelType ? toAIModelClassUri(model.modelType) : undefined;
    const defaultCapability = modelClass ? AI_MODEL_CLASS_DEFAULT_CAPABILITY[modelClass] : undefined;
    if (defaultCapability && !capabilities.some(value => toAIModelCapabilityUri(value) === defaultCapability)) {
      capabilities.push(toAIModelCapabilityName(defaultCapability)!);
    }
    return [{
      id: model.id,
      displayName: model.displayName,
      owner: model.provider,
      ref,
      capabilities,
      ...(model.routeId ? { routeId: model.routeId } : {}),
    }];
  });
}

/** Identity facts a bounded probe needs to address one model owner. */
export interface AiConfigModelRoute {
  id: string;
  owner?: string;
  /** Gateway-issued qualifier, confirmed for exactly this owner+model. */
  routeId?: string;
}

/**
 * The wire id a probe may send, or `undefined` when the raw id is known to be
 * shared by more than one owner and no qualifier was confirmed for this owner.
 *
 * A route is read from this exact owner+model only: two providers that publish
 * the same raw id remain distinct models, and a sibling owner's route is never
 * borrowed. Conflicting routes for the same owner+model are not "confirmed"
 * either. Without any qualifier the old unit-owner behaviour is kept by sending
 * the raw id; only an already ambiguous raw id is refused, because no probe
 * could prove which owner it reached.
 */
// eslint-disable-next-line react-refresh/only-export-components -- pure helper shared by the settings and Pod pages.
export function confirmedModelRoute(
  model: AiConfigModelRoute,
  models: ReadonlyArray<AiConfigModelRoute>,
): string | undefined {
  const owner = model.owner?.trim() || undefined;
  const routes = new Set<string>();
  if (model.routeId) routes.add(model.routeId);
  if (owner) {
    // A route is only confirmed for the same owner+model. Another owner's
    // qualifier - even for the identical raw id - is a different identity.
    for (const candidate of models) {
      if (candidate.id === model.id
        && candidate.routeId
        && (candidate.owner?.trim() || undefined) === owner) {
        routes.add(candidate.routeId);
      }
    }
  }
  if (routes.size === 1) return [...routes][0];
  if (routes.size > 1) return undefined;
  // Without a qualifier only a unit-owner raw id keeps the old safe behaviour;
  // an id another owner also publishes cannot be addressed individually.
  const sharedById = models.some((candidate) => candidate.id === model.id
    && (candidate.owner?.trim() || undefined) !== owner);
  return sharedById ? undefined : model.id;
}

export interface AiConfigModelProbe {
  id: string;
  capabilities: string[];
}

/** The bounded readiness probe for a purpose assignment, or `undefined` when it cannot be addressed. */
// eslint-disable-next-line react-refresh/only-export-components -- pure helper shared by the settings and Pod pages.
export function aiConfigModelProbe(
  model: AiConfigModelRoute & { capabilities: string[] },
  routeFacts: ReadonlyArray<AiConfigModelRoute>,
): AiConfigModelProbe | undefined {
  const id = confirmedModelRoute(model, routeFacts);
  return id ? { id, capabilities: model.capabilities } : undefined;
}

/**
 * Every identity fact a purpose probe may consult: the selectable Pod models
 * plus the deployment directory, which can hold the same raw id under another
 * owner even when that row is not itself a purpose option.
 */
// eslint-disable-next-line react-refresh/only-export-components -- pure helper shared by the settings and Pod pages.
export function aiConfigRouteFacts(
  models: ReadonlyArray<AiConfigModelOption>,
  catalog: ReadonlyArray<AiGatewayCatalogModel> = [],
): AiConfigModelRoute[] {
  return [
    ...models,
    ...catalog.map(({ id, provider, routeId }) => ({ id, owner: provider, routeId })),
  ];
}

// eslint-disable-next-line react-refresh/only-export-components -- pure helper exported for focused tests and model assignment controls.
export function modelsForAssignment(models: AiConfigModelOption[], assignment: import('../../../api/ai-config').AiConfigModelAssignment): AiConfigModelOption[] {
  const required: Partial<Record<typeof assignment, string[]>> = {
    chatModel: ['chat'],
    ocrModel: ['ocr'], readerModel: ['document-understanding', 'documentunderstanding'],
    embeddingModel: ['embedding'], indexerModel: ['indexing'], rerankerModel: ['reranking', 'reranker'],
    decisionModel: ['decision'],
  };
  const accepted = required[assignment];
  if (!accepted) return models;
  return models.filter((model) => model.capabilities.some((capability) => accepted.includes(capability.toLowerCase())));
}

// eslint-disable-next-line react-refresh/only-export-components -- hook is intentionally colocated with its provider context.
export function useAiConfig(): AiConfigContextValue {
  const value = useContext(AiConfigContext);
  if (!value) throw new Error('useAiConfig must be used within AiConfigProvider');
  return value;
}
