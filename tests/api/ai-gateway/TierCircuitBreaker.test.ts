import { describe, expect, it } from 'vitest';
import {
  TierCircuitBreaker,
  tierCircuitKey,
} from '../../../src/api/ai-gateway/routing/TierCircuitBreaker';

describe('TierCircuitBreaker', () => {
  it('trips open after reaching failureThreshold and skips calls during cooldown', () => {
    let nowMs = 1_000;
    const breaker = new TierCircuitBreaker({
      failureThreshold: 3,
      baseCooldownMs: 30_000,
      maxCooldownMs: 300_000,
      now: () => nowMs,
    });
    const key = tierCircuitKey('node-macmini', 'stt');

    expect(breaker.canAttempt(key)).toBe(true);
    breaker.recordFailure(key);
    breaker.recordFailure(key);
    expect(breaker.snapshot(key).state).toBe('closed');
    expect(breaker.canAttempt(key)).toBe(true);

    breaker.recordFailure(key);
    expect(breaker.snapshot(key).state).toBe('open');
    expect(breaker.isAvailable(key)).toBe(false);
    expect(breaker.canAttempt(key)).toBe(false);

    nowMs += 29_999;
    expect(breaker.canAttempt(key)).toBe(false);
  });

  it('transitions to half-open after cooldown, allows a single probe, and closes on success', () => {
    let nowMs = 10_000;
    const breaker = new TierCircuitBreaker({
      failureThreshold: 2,
      baseCooldownMs: 30_000,
      maxCooldownMs: 300_000,
      now: () => nowMs,
    });
    const key = tierCircuitKey('node-1', 'chat');

    breaker.recordFailure(key);
    breaker.recordFailure(key);
    expect(breaker.snapshot(key).state).toBe('open');

    nowMs += 30_000;
    expect(breaker.isAvailable(key)).toBe(true);
    // Read-only peek must NOT consume the half-open probe slot.
    expect(breaker.snapshot(key).state).toBe('open');

    expect(breaker.canAttempt(key)).toBe(true);
    expect(breaker.snapshot(key).state).toBe('half-open');
    // Second concurrent caller must wait while probe is in flight.
    expect(breaker.isAvailable(key)).toBe(false);
    expect(breaker.canAttempt(key)).toBe(false);

    breaker.recordSuccess(key);
    expect(breaker.snapshot(key)).toEqual({ state: 'closed', failures: 0 });
    expect(breaker.canAttempt(key)).toBe(true);
  });

  it('re-opens with exponential backoff when a half-open probe fails', () => {
    let nowMs = 0;
    const breaker = new TierCircuitBreaker({
      failureThreshold: 1,
      baseCooldownMs: 30_000,
      maxCooldownMs: 120_000,
      now: () => nowMs,
    });
    const key = tierCircuitKey('node-1', 'tts');

    breaker.recordFailure(key);
    expect(breaker.snapshot(key).openUntil).toBe(new Date(30_000).toISOString());

    nowMs = 30_000;
    expect(breaker.canAttempt(key)).toBe(true);
    breaker.recordFailure(key);
    expect(breaker.snapshot(key).state).toBe('open');
    expect(breaker.snapshot(key).openUntil).toBe(new Date(90_000).toISOString());

    nowMs = 90_000;
    expect(breaker.canAttempt(key)).toBe(true);
    breaker.recordFailure(key);
    expect(breaker.snapshot(key).openUntil).toBe(new Date(210_000).toISOString());

    // Capped at maxCooldownMs (120_000).
    nowMs = 210_000;
    expect(breaker.canAttempt(key)).toBe(true);
    breaker.recordFailure(key);
    expect(breaker.snapshot(key).openUntil).toBe(new Date(330_000).toISOString());
  });

  it('ignores client AbortSignal cancellations and releases half-open probe on client error', () => {
    let nowMs = 0;
    const breaker = new TierCircuitBreaker({
      failureThreshold: 2,
      baseCooldownMs: 10_000,
      now: () => nowMs,
    });
    const key = tierCircuitKey('node-1', 'chat');

    breaker.recordFailure(key, { aborted: true });
    breaker.recordFailure(key, { aborted: true });
    breaker.recordFailure(key, { aborted: true });
    expect(breaker.snapshot(key)).toEqual({ state: 'closed', failures: 0 });

    breaker.recordFailure(key);
    breaker.recordFailure(key);
    expect(breaker.snapshot(key).state).toBe('open');

    nowMs = 10_000;
    expect(breaker.canAttempt(key)).toBe(true);
    breaker.releaseProbe(key);
    expect(breaker.snapshot(key).state).toBe('half-open');
    expect(breaker.isAvailable(key)).toBe(true);
    expect(breaker.canAttempt(key)).toBe(true);
  });

  it('isolates circuit state across modalities on the same node', () => {
    const breaker = new TierCircuitBreaker({ failureThreshold: 1 });
    breaker.recordFailure(tierCircuitKey('node-1', 'stt'));
    expect(breaker.canAttempt(tierCircuitKey('node-1', 'stt'))).toBe(false);
    expect(breaker.canAttempt(tierCircuitKey('node-1', 'chat'))).toBe(true);
    expect(breaker.canAttempt(tierCircuitKey('node-1', 'tts'))).toBe(true);
  });
});
