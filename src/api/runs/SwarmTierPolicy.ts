export type SwarmWorkerRole = 'builder' | 'verifier' | 'scout';

export type SwarmModelTier = 'deepseek' | 'hydrogen' | 'helium' | 'neon' | 'carbon' | 'fast' | 'balanced' | 'strong';

export interface SwarmTierDescriptor {
  readonly id: string;
  readonly description: string;
  /** Ordered lowercase substring/prefix matchers evaluated against the user's configured Gateway models. */
  readonly modelMatchers: readonly string[];
}

export interface SwarmRolePolicy {
  readonly role: SwarmWorkerRole;
  readonly readOnly: boolean;
  readonly disallowedTools: readonly string[];
  readonly defaultTier: SwarmModelTier;
}

const READ_ONLY_DISALLOWED_TOOLS: readonly string[] = Object.freeze([
  'write',
  'edit',
  'multi_edit',
  'patch',
  'delete_file',
]);

export const SWARM_ROLE_POLICIES: Readonly<Record<SwarmWorkerRole, SwarmRolePolicy>> = Object.freeze({
  builder: Object.freeze({
    role: 'builder',
    readOnly: false,
    disallowedTools: Object.freeze([]),
    defaultTier: 'deepseek',
  }),
  verifier: Object.freeze({
    role: 'verifier',
    readOnly: true,
    disallowedTools: READ_ONLY_DISALLOWED_TOOLS,
    defaultTier: 'hydrogen',
  }),
  scout: Object.freeze({
    role: 'scout',
    readOnly: true,
    disallowedTools: READ_ONLY_DISALLOWED_TOOLS,
    defaultTier: 'fast',
  }),
});

export function isSwarmWorkerRole(value: unknown): value is SwarmWorkerRole {
  return value === 'builder' || value === 'verifier' || value === 'scout';
}

export function isReadOnlySwarmRole(value: unknown): boolean {
  return isSwarmWorkerRole(value) && SWARM_ROLE_POLICIES[value].readOnly;
}

export function getSwarmRolePolicy(role: SwarmWorkerRole): SwarmRolePolicy {
  return SWARM_ROLE_POLICIES[role];
}

const DEFAULT_TIERS: readonly SwarmTierDescriptor[] = [
  {
    id: 'deepseek',
    description: 'High-throughput DeepSeek coding/worker tier',
    modelMatchers: ['deepseek-v4', 'deepseek-v3', 'deepseek-chat', 'deepseek-reasoner', 'deepseek'],
  },
  {
    id: 'hydrogen',
    description: 'Low-latency Hydrogen / Flash worker & verification tier',
    modelMatchers: ['gemini-4-hydrogen-medium', 'hydrogen', 'gemini-3-flash', 'gemini-2.5-flash', 'flash', 'deepseek-v4.1-flash'],
  },
  {
    id: 'helium',
    description: 'Fast Helium subagent tier for scouting, triage, and lightweight verification',
    modelMatchers: ['gemini-helium-medium', 'gemini-helium-low', 'gemini-helium-high', 'gemini-helium', 'helium'],
  },
  {
    id: 'neon',
    description: 'High-capability Neon reasoning and implementation tier',
    modelMatchers: ['gemini-4-neon-high', 'gemini-4-neon-medium', 'gemini-4-neon-low', 'gemini-4-neon', 'neon'],
  },
  {
    id: 'carbon',
    description: 'Balanced Carbon engineering and review tier',
    modelMatchers: ['gemini-4-carbon-high', 'gemini-4-carbon-medium', 'gemini-4-carbon-low', 'gemini-4-carbon', 'carbon'],
  },
  {
    id: 'fast',
    description: 'Fastest low-cost model available for scouting and triage',
    modelMatchers: ['flash-lite', 'gemini-helium-low', 'gemini-helium-medium', 'helium', 'hydrogen', 'deepseek-v4.1-flash', 'flash', 'mini', 'haiku', 'deepseek'],
  },
  {
    id: 'balanced',
    description: 'Balanced general-purpose implementation tier',
    modelMatchers: ['deepseek-v4', 'deepseek-chat', 'gemini-helium-medium', 'gemini-4-carbon-medium', 'hydrogen', 'sonnet', 'gemini-2.5-pro', 'gpt-5'],
  },
  {
    id: 'strong',
    description: 'High-reasoning tier for complex architecture and deep review',
    modelMatchers: ['deepseek-reasoner', 'gemini-4-neon-high', 'claude-opus-5-5-high', 'opus', 'gemini-4-carbon-high', 'gemini-3-pro', 'gemini-2.5-pro', 'o3', 'pro'],
  },
];

/**
 * Declarative registry mapping logical Swarm model tiers to candidate model IDs
 * present in the user's already-configured Pod / AI Gateway model catalog.
 *
 * Holds zero credentials, endpoints, or env fallbacks: it only selects among
 * models the user's Pod has actually configured.
 */
export class SwarmTierRegistry {
  private readonly tiers = new Map<string, SwarmTierDescriptor>();

  public constructor(initial: readonly SwarmTierDescriptor[] = DEFAULT_TIERS) {
    for (const tier of initial) {
      this.register(tier);
    }
  }

  public register(descriptor: SwarmTierDescriptor): void {
    const id = descriptor.id.trim().toLowerCase();
    if (!id) {
      throw new Error('Swarm tier id cannot be empty');
    }
    this.tiers.set(id, Object.freeze({
      id,
      description: descriptor.description,
      modelMatchers: Object.freeze(descriptor.modelMatchers.map((m) => m.trim().toLowerCase()).filter(Boolean)),
    }));
  }

  public get(tierId: string): SwarmTierDescriptor | undefined {
    return this.tiers.get(tierId.trim().toLowerCase());
  }

  public list(): readonly SwarmTierDescriptor[] {
    return [...this.tiers.values()];
  }

  /**
   * Resolve a requested tier (or explicit model id) against the user's available models.
   * Exact model matches always win; otherwise the first matching pattern in tier priority order wins.
   */
  public resolveModel(input: {
    requestedModel?: string;
    tier?: string;
    availableModels: readonly string[];
  }): { model?: string; matchedBy: 'explicit' | 'tier' | 'fallback' | 'none'; tier?: string } {
    const available = input.availableModels
      .map((model) => model.trim())
      .filter((model) => model.length > 0);
    const availableLower = available.map((m) => m.toLowerCase());

    const explicit = input.requestedModel?.trim();
    if (explicit) {
      const exactIdx = availableLower.indexOf(explicit.toLowerCase());
      if (exactIdx >= 0) {
        return { model: available[exactIdx], matchedBy: 'explicit' };
      }
      // If requestedModel is actually a registered tier alias (e.g. "deepseek" or "hydrogen"), resolve it as a tier.
      if (!this.tiers.has(explicit.toLowerCase())) {
        return { model: explicit, matchedBy: 'explicit' };
      }
    }

    const tierKey = (input.tier?.trim() || explicit?.trim() || '').toLowerCase();
    const descriptor = tierKey ? this.tiers.get(tierKey) : undefined;
    if (descriptor) {
      for (const matcher of descriptor.modelMatchers) {
        const idx = availableLower.findIndex((candidate) => candidate === matcher || candidate.includes(matcher));
        if (idx >= 0) {
          return { model: available[idx], matchedBy: 'tier', tier: descriptor.id };
        }
      }
    }

    if (available.length > 0) {
      return { model: available[0], matchedBy: 'fallback', ...(descriptor ? { tier: descriptor.id } : {}) };
    }
    return { matchedBy: 'none', ...(descriptor ? { tier: descriptor.id } : {}) };
  }
}

export const defaultSwarmTierRegistry = new SwarmTierRegistry();

/**
 * Merge a Swarm worker role's mandatory tool restrictions with caller-supplied disallowed tools.
 * Read-only roles (`verifier`, `scout`) always block write/edit tools regardless of caller input.
 */
export function resolveSwarmWorkerToolPolicy(input: {
  swarmRole?: SwarmWorkerRole;
  disallowedTools?: readonly string[];
}): { swarmRole: SwarmWorkerRole; readOnly: boolean; disallowedTools: string[]; defaultTier: SwarmModelTier } {
  const swarmRole: SwarmWorkerRole = input.swarmRole ?? 'builder';
  const policy = getSwarmRolePolicy(swarmRole);
  const merged = new Set<string>([
    ...policy.disallowedTools,
    ...(input.disallowedTools ?? []).map((t) => t.trim()).filter(Boolean),
  ]);
  return {
    swarmRole,
    readOnly: policy.readOnly,
    disallowedTools: [...merged],
    defaultTier: policy.defaultTier,
  };
}
