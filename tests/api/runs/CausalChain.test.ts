import { describe, expect, it } from 'vitest';
import {
  advanceCausalChain,
  assertCausalChainAllowed,
  CausalChainError,
  clampCausalChainMaxHops,
  createRootCausalChain,
  DEFAULT_CAUSAL_CHAIN_MAX_HOPS,
  MAX_CAUSAL_CHAIN_MAX_HOPS,
  preserveCausalChainAcrossMessage,
  validateCausalChainIntegrity,
  type CausalChain,
} from '../../../src/api/runs/CausalChain';

describe('CausalChain', () => {
  it('creates a root chain with default maxHops=6 and advances immutably', () => {
    const root = createRootCausalChain({
      rootTriggerId: 'trigger-root-1',
      agentId: 'superagent',
    });

    expect(root).toEqual({
      rootTriggerId: 'trigger-root-1',
      hopCount: 0,
      maxHops: DEFAULT_CAUSAL_CHAIN_MAX_HOPS,
      visitedAgents: ['superagent'],
    });

    const hop1 = advanceCausalChain(root, 'worker-coder', {
      parentRunId: 'run-0',
      parentTaskId: 'task-0',
    });
    expect(hop1).toEqual({
      rootTriggerId: 'trigger-root-1',
      hopCount: 1,
      maxHops: 6,
      visitedAgents: ['superagent', 'worker-coder'],
      parentRunId: 'run-0',
      parentTaskId: 'task-0',
    });
    // Input chain stays untouched.
    expect(root.hopCount).toBe(0);
    expect(root.visitedAgents).toEqual(['superagent']);

    const hop2 = advanceCausalChain(hop1, 'superagent', {
      parentRunId: 'run-1',
      parentTaskId: 'task-1',
    });
    expect(hop2.hopCount).toBe(2);
    expect(hop2.visitedAgents).toEqual(['superagent', 'worker-coder', 'superagent']);
    expect(hop2.parentRunId).toBe('run-1');
    expect(hop2.parentTaskId).toBe('task-1');
  });

  it('hard circuit-breaks when hopCount reaches maxHops', () => {
    let chain = createRootCausalChain({
      rootTriggerId: 'trigger-max',
      agentId: 'superagent',
      maxHops: 4,
    });

    const agents = ['worker-1', 'superagent', 'worker-2', 'superagent'];
    for (const next of agents) {
      chain = advanceCausalChain(chain, next);
    }
    expect(chain.hopCount).toBe(4);

    expect(() => assertCausalChainAllowed(chain, 'worker-3')).toThrow(CausalChainError);
    try {
      advanceCausalChain(chain, 'worker-3');
    } catch (error) {
      expect(error).toBeInstanceOf(CausalChainError);
      expect((error as CausalChainError).code).toBe('CAUSAL_CHAIN_MAX_HOPS_EXCEEDED');
    }
  });

  it('clamps illegally large or invalid maxHops to hard ceiling <= 12', () => {
    expect(clampCausalChainMaxHops(999)).toBe(MAX_CAUSAL_CHAIN_MAX_HOPS);
    expect(clampCausalChainMaxHops(Infinity)).toBe(MAX_CAUSAL_CHAIN_MAX_HOPS);
    expect(clampCausalChainMaxHops(0)).toBe(1);
    expect(clampCausalChainMaxHops(-10)).toBe(1);
    expect(clampCausalChainMaxHops(Number.NaN)).toBe(DEFAULT_CAUSAL_CHAIN_MAX_HOPS);

    const root = createRootCausalChain({
      rootTriggerId: 'trigger-clamp',
      agentId: 'superagent',
      maxHops: 100,
    });
    expect(root.maxHops).toBe(12);

    // Even a manually forged chain with maxHops=500 is clamped and rejected at 12.
    const forged: CausalChain = {
      rootTriggerId: 'trigger-forged',
      hopCount: 12,
      maxHops: 500,
      visitedAgents: Array.from({ length: 13 }, (_, i) => (i % 2 === 0 ? 'superagent' : `worker-${i}`)),
    };
    expect(() => assertCausalChainAllowed(forged, 'worker-13')).toThrow(CausalChainError);
    try {
      assertCausalChainAllowed(forged, 'worker-13');
    } catch (error) {
      expect((error as CausalChainError).code).toBe('CAUSAL_CHAIN_MAX_HOPS_EXCEEDED');
    }
  });

  it('never allows USER messages or missing/tampered fields to wash hopCount back to 0', () => {
    const hop2 = advanceCausalChain(
      advanceCausalChain(
        createRootCausalChain({ rootTriggerId: 'trigger-wash', agentId: 'superagent', maxHops: 6 }),
        'worker-1',
      ),
      'superagent',
    );
    expect(hop2.hopCount).toBe(2);

    // Missing candidate across a USER message preserves existing hopCount.
    const preservedMissing = preserveCausalChainAcrossMessage(hop2, undefined, 'user');
    expect(preservedMissing).toEqual(hop2);

    // Explicitly passing hopCount: 0 via a USER message fails closed.
    expect(() => preserveCausalChainAcrossMessage(hop2, { hopCount: 0 }, 'user')).toThrow(CausalChainError);
    try {
      preserveCausalChainAcrossMessage(hop2, { hopCount: 0 }, 'user');
    } catch (error) {
      expect((error as CausalChainError).code).toBe('CAUSAL_CHAIN_WASH_DETECTED');
    }

    // Rewriting rootTriggerId (including non-string payloads) or truncating visitedAgents fails closed with CausalChainError.
    expect(() => preserveCausalChainAcrossMessage(hop2, { rootTriggerId: 'new-root' }, 'user')).toThrow(CausalChainError);
    try {
      preserveCausalChainAcrossMessage(hop2, { rootTriggerId: 123 as unknown as string }, 'user');
      expect.unreachable('expected CausalChainError');
    } catch (error) {
      expect(error).toBeInstanceOf(CausalChainError);
      expect((error as CausalChainError).code).toBe('CAUSAL_CHAIN_WASH_DETECTED');
    }
    expect(() => preserveCausalChainAcrossMessage(hop2, { visitedAgents: ['superagent'] }, 'user')).toThrow(CausalChainError);

    // Expanding maxHops above parent ceiling is clamped back down to parent's ceiling.
    const tightened = preserveCausalChainAcrossMessage(hop2, { maxHops: 12 }, 'user');
    expect(tightened.maxHops).toBe(6);

    // Direct structural tampering (hopCount < visitedAgents.length - 1, or hopCount=0 with parentRunId) fails closed.
    expect(() => validateCausalChainIntegrity({
      rootTriggerId: 'trigger-wash',
      hopCount: 0,
      maxHops: 6,
      visitedAgents: ['superagent', 'worker-1'],
    })).toThrow(CausalChainError);
    expect(() => validateCausalChainIntegrity({
      rootTriggerId: 'trigger-wash',
      hopCount: 0,
      maxHops: 6,
      visitedAgents: ['worker-1'],
      parentRunId: 'run-parent',
    })).toThrow(CausalChainError);
    expect(() => validateCausalChainIntegrity({
      rootTriggerId: 'trigger-wash',
      hopCount: undefined as unknown as number,
      maxHops: 6,
      visitedAgents: ['superagent'],
    })).toThrow(CausalChainError);
  });

  it('blocks self-trigger loops and visited-agent cycles when disallowVisitedAgents is enabled', () => {
    const root = createRootCausalChain({
      rootTriggerId: 'trigger-cycle',
      agentId: 'superagent',
    });

    // Immediate self-trigger is always blocked.
    expect(() => assertCausalChainAllowed(root, 'superagent')).toThrow(CausalChainError);
    try {
      assertCausalChainAllowed(root, 'superagent');
    } catch (error) {
      expect((error as CausalChainError).code).toBe('CAUSAL_CHAIN_SELF_TRIGGER');
    }

    const hop1 = advanceCausalChain(root, 'worker-a', { disallowVisitedAgents: true });
    const hop2 = advanceCausalChain(hop1, 'superagent');

    // Re-dispatching already-visited worker-a with disallowVisitedAgents fails closed.
    expect(() => assertCausalChainAllowed(hop2, 'worker-a', { disallowVisitedAgents: true })).toThrow(CausalChainError);
    try {
      assertCausalChainAllowed(hop2, 'worker-a', { disallowVisitedAgents: true });
    } catch (error) {
      expect((error as CausalChainError).code).toBe('CAUSAL_CHAIN_CYCLE_DETECTED');
    }
  });
});
