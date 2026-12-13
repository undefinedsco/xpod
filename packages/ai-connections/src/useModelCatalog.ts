import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { AiConnectionsClient, AiGatewayModel } from './contract/ai-connections-client'
import { aiConnectionsErrorMessage } from './error-wording'

export type ModelCatalogReadState =
  | { status: 'loading' | 'ready' | 'unsupported' }
  | { status: 'failed'; message: string }

interface ModelCatalogSnapshot {
  client: AiConnectionsClient
  readModels: AiConnectionsClient['listModels']
  state: ModelCatalogReadState
  models?: AiGatewayModel[]
}

type ReconcileModels = (current: AiGatewayModel[], loaded: AiGatewayModel[] | undefined) => AiGatewayModel[]

/** A transient read failure retains the last snapshot for exactly this client. */
export function useModelCatalog(
  client: AiConnectionsClient,
  read: AiConnectionsClient['listModels'] | undefined,
  revision: number,
) {
  const [snapshot, setSnapshot] = useState<ModelCatalogSnapshot>()
  const activeScope = useRef<{ client: AiConnectionsClient; read: typeof read; generation: number } | undefined>(undefined)
  useLayoutEffect(() => {
    const scope = { client, read, generation: 0 }
    activeScope.current = scope
    return () => { activeScope.current = undefined }
  }, [client, read])

  const reload = useCallback(async (reconcile?: ReconcileModels): Promise<void> => {
    const scope = activeScope.current
    if (!read || scope?.client !== client || scope.read !== read) return
    const generation = ++scope.generation
    const isCurrent = () => activeScope.current === scope && scope.generation === generation

    const publish = (state: ModelCatalogReadState, loaded?: AiGatewayModel[]) => {
      if (!isCurrent()) return
      setSnapshot((previous) => {
        if (!isCurrent()) return previous
        const current = previous?.client === client && previous.readModels === read ? previous.models : undefined
        const models = reconcile && state.status !== 'loading'
          ? reconcile(current ?? [], loaded)
          : loaded ?? current
        return { client, readModels: read, state, models }
      })
    }
    publish({ status: 'loading' })
    try {
      publish({ status: 'ready' }, await read.call(client))
    } catch (cause) {
      publish({ status: 'failed', message: aiConnectionsErrorMessage(cause) })
    }
  }, [client, read])

  useEffect(() => {
    void reload()
  }, [reload, revision])

  const updateModels = useCallback((update: (models: AiGatewayModel[]) => AiGatewayModel[]) => {
    const scope = activeScope.current
    if (scope?.client !== client || scope.read !== read) return
    setSnapshot((previous) => activeScope.current === scope && previous?.client === client && previous.readModels === read
      ? { ...previous, models: update(previous.models ?? []) }
      : previous)
  }, [client, read])

  const current = snapshot?.client === client && snapshot.readModels === read ? snapshot : undefined
  return {
    models: read ? current?.models : undefined,
    state: read ? current?.state ?? { status: 'loading' as const } : { status: 'unsupported' as const },
    reload,
    updateModels,
  }
}
