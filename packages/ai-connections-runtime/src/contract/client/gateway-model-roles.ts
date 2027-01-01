import type { AiGatewayCatalogModel } from './types'

/** Platform routing roles published by the Gateway, independent of Pod model resources. */
export const PLATFORM_MODEL_ROLES = {
  smart: { id: 'linx' },
  fast: { id: 'linx-lite' },
  decision: { id: 'linx-decision' },
} as const

/** Match only the Gateway's published bare IDs or its existing protocol namespace. */
export function matchesPlatformModelRole(modelId: string, role: keyof typeof PLATFORM_MODEL_ROLES): boolean {
  const normalized = modelId.toLowerCase()
  const id = PLATFORM_MODEL_ROLES[role].id
  return normalized === id || normalized === `undefineds/${id}`
}

/** Select a deployment role without borrowing a same-named Pod connection. */
export function platformCatalogModel(models: AiGatewayCatalogModel[], role: keyof typeof PLATFORM_MODEL_ROLES): AiGatewayCatalogModel | undefined {
  const deployed = models.find(model => model.provider === 'xpod-builtin'
    && (matchesPlatformModelRole(model.id, role) || model.id.toLowerCase() === `xpod-builtin/${PLATFORM_MODEL_ROLES[role].id}`))
  return deployed ?? models.find(model => (
    (!model.provider || ['cloud', 'platform', 'undefineds'].includes(model.provider))
    && matchesPlatformModelRole(model.id, role)
  ))
}
