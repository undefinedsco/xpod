import type { DiscoveredProviderModel } from './types'

type Evidence = Pick<DiscoveredProviderModel, 'modelType' | 'capabilities'>

/** A shared row only advertises capabilities confirmed by both connections. */
export function commonDiscoveredModelEvidence(left: Evidence, right: Evidence): Evidence {
  return {
    modelType: left.modelType === right.modelType ? left.modelType : undefined,
    capabilities: left.capabilities === undefined && right.capabilities === undefined
      ? undefined
      : (left.capabilities ?? []).filter((capability) => right.capabilities?.includes(capability)),
  }
}
