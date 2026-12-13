import { useMemo, useState } from 'react'
import { Badge, EmptyState } from '@undefineds.co/shared-ui'
import { Box } from 'lucide-react'
import type { AiGatewayModel } from './contract/ai-connections-client'
import {
  AiModelClassTabs,
  AiModelSearchInput,
  AiModelRow,
  ModelCatalogReadNotice,
  catalogModelClass,
  modelIconTokens,
  withCatalogModelId,
} from './AiModelCatalog'
import type { AIModelClass } from '@undefineds.co/models'
import type { BuiltinDirectoryState, BuiltinModelProjection } from './AiBuiltinProvidersSection'
import { BuiltinDirectoryStatus } from './AiBuiltinProvidersSection'
import { PROVIDER_LABELS } from './contract/provider-catalog'
import type { ModelCatalogReadState } from './useModelCatalog'

/**
 * What the gateway list shares with the provider pages.
 *
 * A published model is a joined one, so switching here writes the same
 * selection the provider pages write rather than a second flag to keep in sync.
 */
export interface GatewayModelSelection {
  isSelected(model: AiGatewayModel): boolean
  toggle(model: AiGatewayModel): void
  disabled?: boolean
}

/**
 * The catalogs the Gateway publishes to clients (`/v1/models`): the user's own
 * connections and the deployment's declared read-only directory, in ONE list,
 * ONE search box and ONE type filter.
 *
 * The deployment's models are not a separate area. `linx`/`linx-lite` are models
 * like any other, so a user searching for them finds them next to their own
 * connections and never has to learn a "built-in" category (spec §9.2). Their
 * rows stay read-only because the deployment owns them; the deployment's own
 * read state is reported beside the list, not as a replacement for it.
 */
export function AiGatewayModelsSection({
  models,
  routingState,
  personalState,
  selection,
  deploymentModels,
  deploymentState,
}: {
  models?: AiGatewayModel[]
  routingState?: ModelCatalogReadState
  personalState?: ModelCatalogReadState
  selection?: GatewayModelSelection
  /** The declared deployment directory, already projected by `builtinModelProjections`. */
  deploymentModels?: BuiltinModelProjection[]
  /** The directory's own read state, kept independent of the personal catalog. */
  deploymentState?: BuiltinDirectoryState
}) {
  const [search, setSearch] = useState('')
  const publishedState = routingState ?? { status: models === undefined ? 'loading' as const : 'ready' as const }
  const [modelClass, setModelClass] = useState<AIModelClass>('chat')
  const catalog = useMemo(
    () => mergeModelCatalog(models ?? [], deploymentModels ?? []),
    [models, deploymentModels],
  )
  const modelClasses = [...new Set(catalog.map(catalogModelClass))]
  const selectedClass = modelClasses.includes(modelClass) ? modelClass : modelClasses[0]
  const query = search.trim().toLocaleLowerCase()
  // One search and one type filter over every source: a deployment model is not
  // filtered out by a separate code path.
  const visibleModels = catalog.filter((model) => (
    catalogModelClass(model) === selectedClass
    && (!query || model.searchText.includes(query))
  ))
  const unavailableCount = catalog.filter((model) => model.availability === 'unavailable').length
  const publishedCount = selection
    ? catalog.filter((model) => model.gateway && selection.isSelected(model.gateway)).length
    : catalog.length
  const sourcesKnown = publishedState.status === 'ready'
    && (!personalState || personalState.status === 'ready')
    && (!deploymentState || deploymentState.status === 'ready' || deploymentState.status === 'unsupported')
  return (
    <section className="space-y-8" aria-label="可用模型">
      <div
        data-testid="gateway-models-header"
        className="flex flex-wrap items-center justify-between gap-2"
      >
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <h3 className="flex items-center gap-2 text-sm font-medium leading-normal text-foreground/90">
            <Box aria-hidden="true" className="h-4 w-4 text-primary" />可用模型
          </h3>
          <span className="text-xs leading-normal text-muted-foreground">
            {selection
              ? `共 ${catalog.length} · 已发布 ${publishedCount} · 已失效 ${unavailableCount}`
              : `共 ${catalog.length} · 已失效 ${unavailableCount}`}
          </span>
          {publishedState.status === 'ready' || models ? (
            <span className="text-xs leading-normal text-muted-foreground">
              {publishedState.status === 'ready' ? 'Xpod 当前发布的模型' : '上次读取的 Xpod 模型'}
            </span>
          ) : null}
        </div>
        <AiModelSearchInput value={search} onChange={setSearch} />
      </div>

      <BuiltinDirectoryStatus state={deploymentState} />
      <ModelCatalogReadNotice name="Xpod 模型目录" state={publishedState} showLoading={catalog.length === 0} />
      <ModelCatalogReadNotice
        name="个人模型目录"
        state={personalState}
        showLoading={catalog.length === 0 && publishedState.status !== 'loading'}
      />

      {selectedClass ? (
        <AiModelClassTabs classes={modelClasses} selected={selectedClass} onChange={setModelClass} />
      ) : null}

      {catalog.length === 0 ? (
        sourcesKnown ? <EmptyState description="暂无可用模型" /> : null
      ) : visibleModels.length === 0 ? (
        <EmptyState description="未找到匹配的模型" />
      ) : (
        <div className="grid gap-2">
          {visibleModels.map((model) => (
            <AiModelRow
              key={model.key}
              label={model.displayName ?? model.id}
              // A server route is shown and copied verbatim. A bare id is only
              // safe to offer while no other provider publishes the same id.
              modelId={model.collision && !model.routeId ? undefined : (model.routeId ?? model.id)}
              iconTokens={model.iconTokens}
              enabled={model.gateway ? (selection?.isSelected(model.gateway) ?? false) : false}
              toggleDisabled={selection?.disabled || publishedState.status !== 'ready'}
              onToggle={!model.gateway || !selection ? undefined : () => selection.toggle(model.gateway!)}
              unavailable={model.availability === 'unavailable'}
              badges={(
                <>
                  {model.ownerName ? (
                    <Badge variant="outline" className="shrink-0 text-[10px] font-normal">
                      {model.ownerName}
                    </Badge>
                  ) : null}
                  {model.sourceName && model.sourceName !== model.ownerName ? (
                    <Badge variant="outline" className="shrink-0 text-[10px] font-normal">
                      {model.sourceName}
                    </Badge>
                  ) : null}
                  {model.custom ? <Badge variant="outline" className="shrink-0 text-[10px] font-normal">手工</Badge> : null}
                  {model.availability === 'unavailable' ? (
                    <Badge variant="destructive" className="shrink-0 text-[10px] font-normal">
                      已失效
                    </Badge>
                  ) : null}
                </>
              )}
            />
          ))}
        </div>
      )}
    </section>
  )
}

/**
 * One row of the unified list.
 *
 * `gateway` is the user-owned model the row was projected from; a deployment
 * row has none, which is what makes it read-only here without a provider
 * identity branch anywhere in the UI.
 */
interface GatewayCatalogModel {
  id: string
  routeId?: string
  provider: string
  displayName?: string
  availability?: 'available' | 'unavailable'
  modelType?: string
  capabilities?: string[]
  inputModalities?: string[]
  custom?: boolean
  key: string
  searchText: string
  iconTokens: string[]
  gateway?: AiGatewayModel
  /** Secondary source information, never the primary identity. */
  sourceName?: string
  /**
   * Another provider publishes the same raw id. The row needs its owner named,
   * and a bare id without a server route is not an address worth copying.
   */
  collision?: boolean
  /** The owning provider's display name, set only for a collision. */
  ownerName?: string
}

function mergeModelCatalog(
  models: AiGatewayModel[],
  projections: BuiltinModelProjection[],
): GatewayCatalogModel[] {
  const catalog = aggregateGatewayModels(models)
  for (const projection of projections) {
    for (const entry of projection.models) {
      const model = withCatalogModelId(entry)
      const key = `${model.provider}\0${model.id}`
      const published = catalog.get(key)
      const displayName = model.displayName ?? published?.displayName ?? model.id
      // The same model can be visible through both read endpoints. The
      // deployment owns its selection while the live row supplies metadata.
      catalog.set(key, {
        ...published,
        ...model,
        key,
        displayName,
        availability: model.availability ?? published?.availability,
        searchText: [published?.searchText, model.id, displayName, projection.providerName]
          .filter(Boolean).join('\n').toLocaleLowerCase(),
        iconTokens: [...new Set([...(published?.iconTokens ?? []), ...modelIconTokens(model)])],
        sourceName: projection.providerName,
        gateway: undefined,
        custom: undefined,
      })
    }
  }
  const rows = [...catalog.values()]
  // The list is keyed by (provider, id), so two owners can still yield rows
  // that read identically. Naming the owner is what keeps them apart.
  const ownersById = new Map<string, Set<string>>()
  for (const row of rows) {
    const owners = ownersById.get(row.id) ?? new Set<string>()
    owners.add(row.provider)
    ownersById.set(row.id, owners)
  }
  return rows.map((row) => {
    if ((ownersById.get(row.id)?.size ?? 0) < 2) return row
    const ownerName = collisionOwnerName(row)
    return {
      ...row,
      collision: true,
      ownerName,
      searchText: `${row.searchText}\n${ownerName.toLocaleLowerCase()}`,
    }
  })
}

/** The owner's display name from the provider catalog, verbatim. */
function collisionOwnerName(row: GatewayCatalogModel): string {
  const label = (PROVIDER_LABELS as Record<string, string | undefined>)[row.provider]
  return label ?? row.sourceName ?? row.provider
}

/**
 * One gateway model can be published once per credential/offering, so the
 * read surface folds those entries the same way the provider page does.
 */
function aggregateGatewayModels(models: AiGatewayModel[]): Map<string, GatewayCatalogModel> {
  const catalog = new Map<string, GatewayCatalogModel>()
  for (const entry of models) {
    const model = withCatalogModelId(entry)
    const key = `${model.provider}\0${model.id}`
    const iconTokens = modelIconTokens(model)
    const searchText = [model.id, model.routeId, model.displayName].filter(Boolean).join('\n').toLocaleLowerCase()
    const existing = catalog.get(key)
    if (!existing) {
      catalog.set(key, { ...model, key, iconTokens, searchText, gateway: model })
      continue
    }
    if (model.availability !== 'unavailable') existing.availability = model.availability
    existing.routeId ??= model.routeId
    if (existing.displayName === undefined && model.displayName !== undefined) {
      existing.displayName = model.displayName
    }
    existing.iconTokens = [...new Set([...existing.iconTokens, ...iconTokens])]
    existing.searchText += `\n${searchText}`
  }
  return catalog
}
