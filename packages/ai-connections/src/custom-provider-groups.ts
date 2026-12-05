import { resolveCustomCredentialDisplayOffering } from './contract/provider-catalog'
import type { AiProviderCredentialSummary } from './contract/ai-connections-client'

/**
 * One sidebar/service entry for a set of custom connections.
 *
 * Catalog declarations identify services with multiple endpoint spellings.
 * Other connections are grouped by endpoint, compatibility and offering.
 */
export interface CustomConnectionGroup {
  /** Stable across credential ordering: endpoint/offering key, or the id for a singleton. */
  id: string
  /** Whole-word label prefix when the members share one, otherwise the endpoint host/path. */
  name: string
  credentials: AiProviderCredentialSummary[]
  credentialIds: string[]
  representativeCredentialId: string
}

/**
 * A URL that can safely be compared for grouping, or `undefined` when the
 * endpoint is missing or invalid.
 *
 * Protocol, host, port, exact path and query all stay significant. Only the
 * spelling differences that do not change the resource are folded: scheme/host
 * case, default ports and trailing slashes.
 */
export function normalizeCustomEndpoint(baseUrl?: string): string | undefined {
  const value = baseUrl?.trim()
  if (!value) return undefined
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return undefined
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
  // Credentials or a fragment make two spellings different resources, so they
  // must stay distinct rather than being folded together.
  if (url.username || url.password || url.hash) return undefined
  const path = url.pathname.replace(/\/+$/u, '') || '/'
  return `${url.protocol}//${url.host}${path}${url.search}`
}

/** `OpenCode Go A` + `OpenCode Go B` -> `OpenCode Go`; no shared word -> undefined. */
export function commonWholeWordLabelPrefix(labels: readonly string[]): string | undefined {
  const tokenLists = labels.map((label) => label.trim().split(/\s+/u).filter(Boolean))
  if (tokenLists.length === 0 || tokenLists.some((tokens) => tokens.length === 0)) return undefined
  const shortest = Math.min(...tokenLists.map((tokens) => tokens.length))
  let shared = 0
  while (shared < shortest && tokenLists.every((tokens) => tokens[shared] === tokenLists[0][shared])) {
    shared += 1
  }
  return shared > 0 ? tokenLists[0].slice(0, shared).join(' ') : undefined
}

/** A readable host/path name for an endpoint, without scheme, credentials or query. */
export function customEndpointName(baseUrl?: string): string | undefined {
  const normalized = normalizeCustomEndpoint(baseUrl)
  if (!normalized) return undefined
  const url = new URL(normalized)
  const path = url.pathname.replace(/^\/+|\/+$/gu, '')
  return [url.host.replace(/^www\./u, ''), path].filter(Boolean).join('/')
}

/**
 * The group key. A connection without a valid endpoint is keyed by its own id,
 * so missing/invalid URLs can never fall into a shared bucket.
 */
function groupIdentity(credential: AiProviderCredentialSummary): { id: string; name?: string } {
  const endpoint = normalizeCustomEndpoint(credential.baseUrl)
  if (!endpoint) return { id: `credential:${credential.id}` }
  const declared = resolveCustomCredentialDisplayOffering(credential, endpoint)
  if (declared) return { id: `offering:${declared.id}`, name: declared.label }
  const compatibility = credential.compatibility ?? compatibilityForOffering(credential.offeringId)
  return { id: `endpoint:${endpoint}\0${credential.offeringId}\0${compatibility}` }
}

function compatibilityForOffering(offeringId: string): 'openai' | 'anthropic' {
  return offeringId === 'anthropic-compatible' ? 'anthropic' : 'openai'
}

function singleLabel(credential: AiProviderCredentialSummary): string {
  return credential.label?.trim()
    || customEndpointName(credential.baseUrl)
    || credential.offeringId
}

function groupName(
  members: readonly AiProviderCredentialSummary[],
  credential: AiProviderCredentialSummary,
): string {
  if (members.length === 1) return singleLabel(members[0] ?? credential)
  const labels = members.map((member) => member.label?.trim()).filter((label): label is string => Boolean(label))
  if (labels.length === members.length) {
    const prefix = commonWholeWordLabelPrefix(labels)
    if (prefix) return prefix
  }
  return customEndpointName(credential.baseUrl) || singleLabel(credential)
}

/**
 * Group custom connections for the sidebar and the detail surfaces.
 *
 * Otherwise equivalent members may share a catalog identity across endpoint
 * aliases. Undeclared routes must match the endpoint, offering and compatibility.
 */
export function groupCustomConnections(
  credentials: readonly AiProviderCredentialSummary[],
): CustomConnectionGroup[] {
  const ordered = [...credentials].sort((left, right) => (
    left.priority - right.priority || left.id.localeCompare(right.id)
  ))
  const buckets = new Map<string, { name?: string; members: AiProviderCredentialSummary[] }>()
  for (const credential of ordered) {
    const { id, name } = groupIdentity(credential)
    const bucket = buckets.get(id)
    if (bucket) bucket.members.push(credential)
    else buckets.set(id, { name, members: [credential] })
  }
  return [...buckets.entries()].map(([id, { name, members }]) => {
    const representative = members[0]
    return {
      id,
      name: name ?? groupName(members, representative),
      credentials: members,
      credentialIds: members.map((member) => member.id),
      representativeCredentialId: representative.id,
    }
  })
}

/** The group a credential belongs to, whichever member the caller selected. */
export function customConnectionGroupFor(
  groups: readonly CustomConnectionGroup[],
  credentialId: string | undefined,
): CustomConnectionGroup | undefined {
  if (!credentialId) return undefined
  return groups.find((group) => group.credentialIds.includes(credentialId))
}
