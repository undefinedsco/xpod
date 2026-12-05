import { EmptyState, InlineNotice } from '@undefineds.co/shared-ui'
import type { AiBuiltinProviderSummary } from './contract/ai-connections-client'

/**
 * The deployment's own read-only AI Connections.
 *
 * These are not Pod providers: the server declares them about itself
 * (`builtin: true` + `readOnly: true`), the user owns no credential for them,
 * and there is nothing here to enable, disable, edit or delete. They are still
 * models like any other, so they are projected into the one model list instead
 * of a second "built-in models" area that would ask the user to learn a
 * category they never had to configure (spec §9.1/§9.2).
 *
 * The four states of the declared directory stay apart on purpose.
 *
 * A failed read and a successful empty read look identical on screen if both are
 * projected to `[]`, and then the page tells the user "there are none" when it
 * simply does not know. That is the same false certainty as the original
 * zero-model pane, so they stay distinct here.
 */
export type BuiltinDirectoryState =
  | { status: 'unsupported' }
  | { status: 'loading' }
  | { status: 'failed'; message: string }
  | { status: 'ready'; providers: AiBuiltinProviderSummary[] }

/**
 * A model a deployment declares about itself.
 *
 * `provider` is the deployment's own id, which is deliberately NOT one of the
 * user-connectable provider ids, so this is its own minimal shape rather than
 * an `AiGatewayModel` whose provider union would reject it.
 */
export interface BuiltinCatalogModel {
  id: string
  provider: string
  displayName?: string
  availability?: 'available' | 'unavailable'
  /** Declared capabilities, when the deployment's directory states any. */
  capabilities?: string[]
  inputModalities?: string[]
}

/** One deployment provider, projected into the unified model list's vocabulary. */
export interface BuiltinModelProjection {
  providerId: string
  providerName: string
  status: AiBuiltinProviderSummary['status']
  models: BuiltinCatalogModel[]
}

/**
 * Project the ready directory into the same rows the personal model list uses.
 *
 * Nothing is invented: an unsupported, loading or failed read yields no rows,
 * and the caller renders the matching state on its own. A model only carries
 * `availability: 'available'` when the deployment declares the provider
 * available; anything else is shown as not-ready rather than silently dropped
 * or falsely offered for selection (V06).
 */
export function builtinModelProjections(
  state: BuiltinDirectoryState | undefined,
): BuiltinModelProjection[] {
  if (!state || state.status !== 'ready') return []
  return state.providers.map((provider) => ({
    providerId: provider.id,
    providerName: provider.name,
    status: provider.status,
    models: provider.models.map((model) => ({
      id: model.id,
      provider: model.provider ?? provider.id,
      displayName: model.displayName ?? model.id,
      availability: provider.status === 'available' ? 'available' : 'unavailable',
    })),
  }))
}

/**
 * The declared directory's own state, next to the unified list.
 *
 * It is a source-level line, not a second model area: a failed read stays a
 * failure, an empty read stays an empty deployment, and neither can erase or
 * masquerade as the personal catalogue's rows.
 */
export function BuiltinDirectoryStatus({ state }: { state?: BuiltinDirectoryState }) {
  if (!state) return null
  if (state.status === 'loading') {
    return <p className="text-xs text-muted-foreground">部署内置模型目录尚未就绪</p>
  }
  if (state.status === 'failed') {
    return (
      <InlineNotice tone="destructive" role="alert">
        {`部署内置模型目录读取失败：${state.message}`}
      </InlineNotice>
    )
  }
  if (state.status === 'unsupported') {
    return <EmptyState description="这个客户端无法读取部署内置模型目录" />
  }
  if (state.providers.length === 0) {
    return <EmptyState description="当前部署没有内置模型" />
  }
  return null
}

/**
 * @deprecated The deployment's models are no longer a second area: they are
 * folded into `AiGatewayModelsSection`'s one list/search/type filter. This
 * wrapper only reports the directory's own read state, so an existing caller
 * keeps its import while the models move to the unified list.
 */
export function AiBuiltinProvidersSection({ state }: { state: BuiltinDirectoryState }) {
  return <BuiltinDirectoryStatus state={state} />
}
