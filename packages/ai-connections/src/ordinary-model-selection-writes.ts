import type { AiGatewayModel } from './contract/ai-connections-client'

export interface OrdinaryModelSelectionWritesInput {
  /** Connections whose selections are being written. */
  memberIds: readonly string[]
  /** Effective per-member selections before this change. */
  previous: ReadonlyMap<string, readonly AiGatewayModel[]>
  /** Models the current catalog observation reports. */
  discovered: readonly AiGatewayModel[]
  /** Selection keys selected before the change. */
  before: ReadonlySet<string>
  /** Selection keys selected after the change. */
  after: ReadonlySet<string>
  /** Exact selection key of a model. Never a bare model id. */
  identify(model: AiGatewayModel): string
}

export interface OrdinaryModelSelectionWrite {
  memberId: string
  models: AiGatewayModel[]
}

/**
 * Apply one selection change to each member's own baseline.
 *
 * A removal only drops the exact key from the member that held it; every other
 * stored choice stays, even when the current catalog says it is unavailable.
 * An addition is written only against evidence for that exact member: the model
 * carries the member as its exact credential, or a per-source entry names that
 * credential as available. A per-source entry which contradicts that (any
 * unavailable/error status for the same member) wins over the model's top-level
 * availability, so it cannot be bypassed.
 *
 * Every key added by `after` must be proven by at least one member; otherwise
 * the caller asked to select something no member owns and this throws
 * `model_selection_member_unknown`. Keys shared by `before` and `after` are
 * untouched. Models are deduplicated by `identify` per member.
 */
export function ordinaryModelSelectionWrites(
  input: OrdinaryModelSelectionWritesInput,
): OrdinaryModelSelectionWrite[] {
  const { previous, discovered, before, after, identify } = input
  const memberIds = [...new Set(input.memberIds)]
  const removed = new Set([...before].filter((key) => !after.has(key)))
  const added = new Set([...after].filter((key) => !before.has(key)))

  // First proof wins, in catalog order, and only for this exact selection key.
  const proofs = new Map<string, Map<string, AiGatewayModel>>()
  for (const model of discovered) {
    if (model.availability === 'unavailable') continue
    const key = identify(model)
    if (!added.has(key)) continue
    for (const memberId of memberIds) {
      if (!provesMember(model, memberId)) continue
      let byMember = proofs.get(key)
      if (!byMember) {
        byMember = new Map()
        proofs.set(key, byMember)
      }
      if (!byMember.has(memberId)) byMember.set(memberId, model)
    }
  }
  for (const key of added) {
    if (!proofs.has(key)) throw new Error('model_selection_member_unknown')
  }

  const writes: OrdinaryModelSelectionWrite[] = []
  for (const memberId of memberIds) {
    const baseline = previous.get(memberId) ?? []
    const models: AiGatewayModel[] = []
    const seen = new Set<string>()
    for (const model of baseline) {
      const key = identify(model)
      if (removed.has(key) || seen.has(key)) continue
      seen.add(key)
      models.push(model)
    }
    for (const key of added) {
      if (seen.has(key)) continue
      const model = proofs.get(key)?.get(memberId)
      if (!model) continue
      seen.add(key)
      models.push(model)
    }
    if (!sameChoices(baseline, models, identify)) writes.push({ memberId, models })
  }
  return writes
}

function provesMember(model: AiGatewayModel, memberId: string): boolean {
  const memberSources = (model.metadata?.sources ?? [])
    .filter((source) => source.credential === memberId)
  if (memberSources.length > 0) {
    return memberSources.every((source) => source.status === 'available')
  }
  return model.credentialId === memberId
}

function sameChoices(
  left: readonly AiGatewayModel[],
  right: readonly AiGatewayModel[],
  identify: (model: AiGatewayModel) => string,
): boolean {
  const leftKeys = dedupedKeys(left, identify)
  const rightKeys = dedupedKeys(right, identify)
  return leftKeys.length === rightKeys.length
    && leftKeys.every((key, index) => key === rightKeys[index])
}

function dedupedKeys(
  models: readonly AiGatewayModel[],
  identify: (model: AiGatewayModel) => string,
): string[] {
  const keys: string[] = []
  const seen = new Set<string>()
  for (const model of models) {
    const key = identify(model)
    if (seen.has(key)) continue
    seen.add(key)
    keys.push(key)
  }
  return keys
}
