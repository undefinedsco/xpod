export const DEFAULT_CAUSAL_CHAIN_MAX_HOPS = 6;
export const MIN_CAUSAL_CHAIN_MAX_HOPS = 1;
export const MAX_CAUSAL_CHAIN_MAX_HOPS = 12;
/** Default bounded rework ceiling for dispatching the same worker within one causal chain. */
export const DEFAULT_CAUSAL_CHAIN_MAX_VISITS_PER_AGENT = 3;

export interface CausalChain {
  rootTriggerId: string;
  hopCount: number;
  maxHops: number;
  visitedAgents: string[];
  parentRunId?: string;
  parentTaskId?: string;
}

export type CausalChainErrorCode =
  | 'CAUSAL_CHAIN_INVALID'
  | 'CAUSAL_CHAIN_WASH_DETECTED'
  | 'CAUSAL_CHAIN_MAX_HOPS_EXCEEDED'
  | 'CAUSAL_CHAIN_SELF_TRIGGER'
  | 'CAUSAL_CHAIN_CYCLE_DETECTED';

export class CausalChainError extends Error {
  public readonly code: CausalChainErrorCode;
  public readonly chain?: Partial<CausalChain>;
  public readonly nextAgentId?: string;

  public constructor(
    code: CausalChainErrorCode,
    message: string,
    details: { chain?: Partial<CausalChain>; nextAgentId?: string } = {},
  ) {
    super(message);
    this.name = 'CausalChainError';
    this.code = code;
    this.chain = details.chain;
    this.nextAgentId = details.nextAgentId;
  }
}

export interface CreateRootCausalChainInput {
  rootTriggerId: string;
  agentId: string;
  maxHops?: number;
}

export interface CausalChainGuardOptions {
  /**
   * When true (for example on worker dispatch), fail closed if `nextAgentId`
   * has already appeared anywhere in `visitedAgents`.
   */
  disallowVisitedAgents?: boolean;
  /**
   * Optional upper bound on how many times the same agent may appear in
   * `visitedAgents` within a single causal chain.
   */
  maxVisitsPerAgent?: number;
  parentRunId?: string;
  parentTaskId?: string;
}

export function clampCausalChainMaxHops(maxHops?: number): number {
  if (maxHops === undefined) {
    return DEFAULT_CAUSAL_CHAIN_MAX_HOPS;
  }
  if (typeof maxHops !== 'number' || Number.isNaN(maxHops)) {
    return DEFAULT_CAUSAL_CHAIN_MAX_HOPS;
  }
  if (maxHops === Infinity) {
    return MAX_CAUSAL_CHAIN_MAX_HOPS;
  }
  if (maxHops === -Infinity) {
    return MIN_CAUSAL_CHAIN_MAX_HOPS;
  }
  const floored = Math.floor(maxHops);
  if (floored < MIN_CAUSAL_CHAIN_MAX_HOPS) {
    return MIN_CAUSAL_CHAIN_MAX_HOPS;
  }
  if (floored > MAX_CAUSAL_CHAIN_MAX_HOPS) {
    return MAX_CAUSAL_CHAIN_MAX_HOPS;
  }
  return floored;
}

function normalizeRequiredId(value: unknown, field: string, chain?: Partial<CausalChain>): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new CausalChainError('CAUSAL_CHAIN_INVALID', `CausalChain requires a non-empty ${field}`, { chain });
  }
  return value.trim();
}

export function createRootCausalChain(input: CreateRootCausalChainInput): CausalChain {
  const rootTriggerId = normalizeRequiredId(input.rootTriggerId, 'rootTriggerId');
  const agentId = normalizeRequiredId(input.agentId, 'agentId');
  return {
    rootTriggerId,
    hopCount: 0,
    maxHops: clampCausalChainMaxHops(input.maxHops),
    visitedAgents: [agentId],
  };
}

export function validateCausalChainIntegrity(chain: unknown): CausalChain {
  if (!chain || typeof chain !== 'object' || Array.isArray(chain)) {
    throw new CausalChainError('CAUSAL_CHAIN_INVALID', 'CausalChain must be an object');
  }
  const candidate = chain as Partial<CausalChain>;
  const rootTriggerId = normalizeRequiredId(candidate.rootTriggerId, 'rootTriggerId', candidate);

  if (
    typeof candidate.hopCount !== 'number'
    || !Number.isInteger(candidate.hopCount)
    || candidate.hopCount < 0
  ) {
    throw new CausalChainError(
      'CAUSAL_CHAIN_WASH_DETECTED',
      `CausalChain hopCount must be a non-negative integer, got ${String(candidate.hopCount)}`,
      { chain: candidate },
    );
  }

  if (!Array.isArray(candidate.visitedAgents) || candidate.visitedAgents.length === 0) {
    throw new CausalChainError(
      'CAUSAL_CHAIN_INVALID',
      'CausalChain visitedAgents must be a non-empty string array',
      { chain: candidate },
    );
  }

  const visitedAgents = candidate.visitedAgents.map((agent, index) =>
    normalizeRequiredId(agent, `visitedAgents[${index}]`, candidate));

  const minimumHopsForPath = Math.max(0, visitedAgents.length - 1);
  if (candidate.hopCount < minimumHopsForPath) {
    throw new CausalChainError(
      'CAUSAL_CHAIN_WASH_DETECTED',
      `CausalChain hopCount (${candidate.hopCount}) cannot be lower than path depth (${minimumHopsForPath})`,
      { chain: candidate },
    );
  }

  const parentRunId = typeof candidate.parentRunId === 'string' && candidate.parentRunId.trim().length > 0
    ? candidate.parentRunId.trim()
    : undefined;
  const parentTaskId = typeof candidate.parentTaskId === 'string' && candidate.parentTaskId.trim().length > 0
    ? candidate.parentTaskId.trim()
    : undefined;

  if ((parentRunId || parentTaskId) && candidate.hopCount < 1) {
    throw new CausalChainError(
      'CAUSAL_CHAIN_WASH_DETECTED',
      'CausalChain with parentRunId/parentTaskId cannot reset hopCount to 0',
      { chain: candidate },
    );
  }

  return {
    rootTriggerId,
    hopCount: candidate.hopCount,
    maxHops: clampCausalChainMaxHops(candidate.maxHops),
    visitedAgents,
    ...(parentRunId ? { parentRunId } : {}),
    ...(parentTaskId ? { parentTaskId } : {}),
  };
}

export function readCausalChain(value: unknown): CausalChain | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  return validateCausalChainIntegrity(value);
}

export function assertCausalChainAllowed(
  chain: CausalChain,
  nextAgentId: string,
  options: CausalChainGuardOptions = {},
): void {
  const normalized = validateCausalChainIntegrity(chain);
  const nextAgent = normalizeRequiredId(nextAgentId, 'nextAgentId', normalized);

  if (normalized.hopCount >= normalized.maxHops) {
    throw new CausalChainError(
      'CAUSAL_CHAIN_MAX_HOPS_EXCEEDED',
      `CausalChain exceeded maxHops (${normalized.hopCount}/${normalized.maxHops}) before waking ${nextAgent}`,
      { chain: normalized, nextAgentId: nextAgent },
    );
  }

  const currentAgent = normalized.visitedAgents[normalized.visitedAgents.length - 1];
  if (currentAgent === nextAgent) {
    throw new CausalChainError(
      'CAUSAL_CHAIN_SELF_TRIGGER',
      `CausalChain blocked self-triggering loop for agent ${nextAgent}`,
      { chain: normalized, nextAgentId: nextAgent },
    );
  }

  if (options.disallowVisitedAgents && normalized.visitedAgents.includes(nextAgent)) {
    throw new CausalChainError(
      'CAUSAL_CHAIN_CYCLE_DETECTED',
      `CausalChain blocked cycle to already-visited agent ${nextAgent}`,
      { chain: normalized, nextAgentId: nextAgent },
    );
  }

  if (options.maxVisitsPerAgent !== undefined) {
    const visits = normalized.visitedAgents.filter((agent) => agent === nextAgent).length;
    if (visits >= options.maxVisitsPerAgent) {
      throw new CausalChainError(
        'CAUSAL_CHAIN_CYCLE_DETECTED',
        `CausalChain blocked agent ${nextAgent} after ${visits} visits (limit ${options.maxVisitsPerAgent})`,
        { chain: normalized, nextAgentId: nextAgent },
      );
    }
  }
}

export function advanceCausalChain(
  chain: CausalChain,
  nextAgentId: string,
  options: CausalChainGuardOptions = {},
): CausalChain {
  const normalized = validateCausalChainIntegrity(chain);
  assertCausalChainAllowed(normalized, nextAgentId, options);
  const nextAgent = normalizeRequiredId(nextAgentId, 'nextAgentId', normalized);
  const parentRunId = options.parentRunId?.trim() || normalized.parentRunId;
  const parentTaskId = options.parentTaskId?.trim() || normalized.parentTaskId;

  return {
    rootTriggerId: normalized.rootTriggerId,
    hopCount: normalized.hopCount + 1,
    maxHops: normalized.maxHops,
    visitedAgents: [...normalized.visitedAgents, nextAgent],
    ...(parentRunId ? { parentRunId } : {}),
    ...(parentTaskId ? { parentTaskId } : {}),
  };
}

/**
 * Preserves an existing causal chain across any message/event boundary
 * (including `user`-role messages or payloads with missing fields).
 * Never allows `hopCount` to decrease or wash back to zero, and never allows
 * `maxHops` to expand beyond the parent's effective ceiling.
 */
export function preserveCausalChainAcrossMessage(
  existingChain: CausalChain,
  candidate?: Partial<CausalChain> | null,
  _messageRole?: 'user' | 'assistant' | 'system' | 'event',
): CausalChain {
  const existing = validateCausalChainIntegrity(existingChain);
  if (!candidate || typeof candidate !== 'object') {
    return existing;
  }

  if (candidate.rootTriggerId !== undefined) {
    if (typeof candidate.rootTriggerId !== 'string' || candidate.rootTriggerId.trim() !== existing.rootTriggerId) {
      throw new CausalChainError(
        'CAUSAL_CHAIN_WASH_DETECTED',
        `CausalChain rootTriggerId mismatch: expected ${existing.rootTriggerId}, got ${String(candidate.rootTriggerId)}`,
        { chain: candidate },
      );
    }
  }

  if (candidate.hopCount !== undefined) {
    if (typeof candidate.hopCount !== 'number' || !Number.isInteger(candidate.hopCount) || candidate.hopCount < existing.hopCount) {
      throw new CausalChainError(
        'CAUSAL_CHAIN_WASH_DETECTED',
        `CausalChain hopCount cannot be washed down from ${existing.hopCount} to ${String(candidate.hopCount)}`,
        { chain: candidate },
      );
    }
  }

  if (candidate.visitedAgents !== undefined) {
    if (!Array.isArray(candidate.visitedAgents) || candidate.visitedAgents.length < existing.visitedAgents.length) {
      throw new CausalChainError(
        'CAUSAL_CHAIN_WASH_DETECTED',
        'CausalChain visitedAgents cannot be truncated or cleared',
        { chain: candidate },
      );
    }
    for (let i = 0; i < existing.visitedAgents.length; i += 1) {
      if (candidate.visitedAgents[i] !== existing.visitedAgents[i]) {
        throw new CausalChainError(
          'CAUSAL_CHAIN_WASH_DETECTED',
          'CausalChain visitedAgents history cannot be rewritten',
          { chain: candidate },
        );
      }
    }
  }

  const nextMaxHops = candidate.maxHops !== undefined
    ? Math.min(existing.maxHops, clampCausalChainMaxHops(candidate.maxHops))
    : existing.maxHops;

  return validateCausalChainIntegrity({
    rootTriggerId: existing.rootTriggerId,
    hopCount: candidate.hopCount ?? existing.hopCount,
    maxHops: nextMaxHops,
    visitedAgents: candidate.visitedAgents ?? existing.visitedAgents,
    parentRunId: candidate.parentRunId ?? existing.parentRunId,
    parentTaskId: candidate.parentTaskId ?? existing.parentTaskId,
  });
}
