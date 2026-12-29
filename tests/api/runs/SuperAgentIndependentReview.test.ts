import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  applySupervisorControl, SUPERVISOR_LEASE_MS, SUPERVISOR_RENEW_INTERVAL_MS, SUPERVISOR_REVIEW_TTL_MS, supervisorInstance,
  type SupervisorControlOperation,
} from '../../../src/api/runs/SuperAgentControl';

const from = { instanceId: 'controller-a', generation: 1 };
const scope = { reviewer: 'a'.repeat(64), target: 'b'.repeat(64) };
const evidenceDigest = 'c'.repeat(64);
const clock = new Date('2026-01-01T00:00:00.000Z');
const grant = { type: 'grant-reviewer', from, scope, evidenceDigest } as const;
const opinion = { type: 'record-opinion', from, scope, evidenceDigest,
  opinion: 'approved', summary: 'Evidence verified.' } as const;
const commit = { type: 'commit-review', from, scope, evidenceDigest,
  decisionDigest: 'd'.repeat(64), reportId: 'report-1' } as const;
const inspect = { type: 'inspect-review', from, scope, evidenceDigest } as const;

function fixture() {
  let raw = JSON.stringify(applySupervisorControl(undefined, { type: 'claim', instanceId: from.instanceId }, clock).next);
  return {
    get raw() { return raw; },
    // Advance the real lease independently of the review deadline.
    renewUntil(deadline: Date, owner = from) {
      for (let at = clock.getTime() + SUPERVISOR_RENEW_INTERVAL_MS; at < deadline.getTime(); at += SUPERVISOR_RENEW_INTERVAL_MS) {
        const renewal = applySupervisorControl(raw, { type: 'renew', from: owner }, new Date(at));
        expect(renewal.result.status).toBe('current');
        if (renewal.next) raw = JSON.stringify(renewal.next);
      }
    },
    run(operation: SupervisorControlOperation, now = clock) {
      const decision = applySupervisorControl(raw, operation, now);
      if (decision.next) raw = JSON.stringify(decision.next);
      return decision;
    },
  };
}

describe('independent SuperAgent review control', () => {
  it('grants exactly one candidate without authorizing the message channel', () => {
    const state = fixture();
    const granted = state.run(grant);
    expect(granted.result).toMatchObject({ status: 'current', review: {
      scope, evidenceDigest, expiresAt: new Date(clock.getTime() + SUPERVISOR_REVIEW_TTL_MS).toISOString(),
    } });
    expect(state.run(grant, new Date(clock.getTime() + 1000))).toEqual({ result: granted.result });
    expect(state.run({ ...grant, scope: { ...scope, reviewer: 'e'.repeat(64) } }).result.status).toBe('refused');
    expect(state.run({ type: 'read-reviewer', scope }).result.status).toBe('refused');
    expect(state.run({ type: 'admit', from, action: 'message', actionId: 'message-1',
      digest: 'f'.repeat(64), reviewerScope: scope }).result.status).toBe('refused');
    expect(state.run({ type: 'grant-reviewer', from, scope }).result.status).toBe('current');
    expect(state.run({ type: 'read-reviewer', scope }).result.status).toBe('current');
  });

  it('requires an opinion and returns unchanged receipts for manual retries', () => {
    const state = fixture();
    state.run(grant);
    expect(state.run(commit).result.status).toBe('refused');
    const recorded = state.run(opinion);
    expect(state.run(opinion)).toEqual({ result: recorded.result });
    expect(state.run({ ...opinion, summary: 'Different content' }).result.status).toBe('refused');
    const committed = state.run(commit);
    const raw = state.raw;
    expect(committed.result).toMatchObject({ review: { decidedAt: clock.toISOString() } });
    expect(state.run(commit, new Date(clock.getTime() + 1000))).toEqual({ result: committed.result });
    expect(state.run(inspect)).toEqual({ result: committed.result });
    expect(state.run({ ...commit, reportId: 'report-2' }).result.status).toBe('refused');
    expect(state.run({ ...commit, decisionDigest: 'e'.repeat(64) }).result.status).toBe('refused');
    expect(state.raw).toBe(raw);
  });

  it('recomputes a losing conditional write against the winner', () => {
    const state = fixture();
    state.run(grant);
    const snapshot = state.raw;
    const first = applySupervisorControl(snapshot, opinion, clock);
    const competing = { ...opinion, opinion: 'rejected' as const };
    expect(applySupervisorControl(snapshot, competing, clock).next).toBeDefined();
    expect(applySupervisorControl(JSON.stringify(first.next), competing, clock).result.status).toBe('refused');
    expect(applySupervisorControl(JSON.stringify(first.next), opinion, clock).next).toBeUndefined();
    state.run(opinion);
    const committed = state.run(commit);
    expect(applySupervisorControl(JSON.stringify(committed.next), { ...commit, reportId: 'other' }, clock).result.status)
      .toBe('refused');
  });

  it('expires exactly at the deadline and requires a new reviewer Run', () => {
    const state = fixture();
    state.run(grant);
    const deadline = new Date(clock.getTime() + SUPERVISOR_REVIEW_TTL_MS);
    state.renewUntil(deadline);
    expect(state.run(inspect, new Date(deadline.getTime() - 1)).result.status).toBe('current');
    expect(state.run(inspect, deadline).result.status).toBe('refused');
    expect(state.run(opinion, deadline).result.status).toBe('refused');
    expect(state.run(grant, deadline).result.status).toBe('refused');
    const replacementScope = { ...scope, reviewer: 'e'.repeat(64) };
    expect(state.run({ ...grant, scope: replacementScope }, deadline).result.status).toBe('current');
    expect(state.run(opinion, deadline).result.status).toBe('refused');
    expect(state.run({ ...opinion, scope: replacementScope }, deadline).result.status).toBe('current');
    expect(state.run({ ...commit, scope: replacementScope }, deadline).result.status).toBe('current');
    expect(state.run(grant, deadline).result.status).toBe('refused');
  });

  it('cannot submit an opinion after its candidate expires', () => {
    const state = fixture();
    state.run(grant);
    state.run(opinion);
    const deadline = new Date(clock.getTime() + SUPERVISOR_REVIEW_TTL_MS);
    state.renewUntil(deadline);
    expect(state.run(commit, deadline).result.status).toBe('refused');
  });

  it('rejects a valid reviewer opinion when its controller lease expires first', () => {
    const state = fixture();
    state.run(grant);
    state.run(opinion);
    expect(SUPERVISOR_LEASE_MS).toBeLessThan(SUPERVISOR_REVIEW_TTL_MS);
    const deadline = new Date(clock.getTime() + SUPERVISOR_LEASE_MS);
    expect(state.run(inspect, new Date(deadline.getTime() - 1)).result.status).toBe('current');
    const before = state.raw;
    expect(state.run(commit, deadline).result.status).toBe('refused');
    expect(state.run({ type: 'renew', from }, deadline).result.status).toBe('refused');
    expect(state.raw).toBe(before);
  });

  it('fences old candidates and controllers across A to B to A', () => {
    const state = fixture();
    state.run(grant);
    state.run(opinion);
    const b = { instanceId: 'controller-b', generation: 2 };
    const a3 = { instanceId: from.instanceId, generation: 3 };
    state.run({ type: 'handoff', from, to: b.instanceId, operationId: 'to-b' });
    state.run({ type: 'handoff', from: b, to: a3.instanceId, operationId: 'to-a' });
    expect(state.run(commit).result.status).toBe('refused');
    expect(state.run({ ...commit, from: a3 }).result.status).toBe('refused');
    expect(state.run({ ...opinion, from: a3 }).result.status).toBe('refused');
    expect(state.run({ ...grant, from: a3 }).result.status).toBe('refused');
    expect(state.run({ ...grant, from: a3, scope: { ...scope, reviewer: 'e'.repeat(64) } }).result.status).toBe('current');
  });

  it('retains committed receipts across controller generations and timeout', () => {
    const state = fixture();
    state.run(grant);
    state.run(opinion);
    const committed = state.run(commit).result;
    const b = { instanceId: 'controller-b', generation: 2 };
    state.run({ type: 'handoff', from, to: b.instanceId, operationId: 'to-b' });
    const after = new Date(clock.getTime() + 2 * SUPERVISOR_REVIEW_TTL_MS);
    state.renewUntil(after, b);
    expect(state.run(commit, after).result.status).toBe('refused');
    expect(state.run({ ...commit, from: b }, after).result).toEqual({ ...committed, current: b });
    expect(state.run({ ...inspect, from: b }, after).result).toEqual({ ...committed, current: b });
    expect(state.run({ ...grant, from: b, scope: { ...scope, reviewer: 'e'.repeat(64) } }, after).result.status).toBe('refused');
  });

  it('invalidates old evidence without deleting its historical conclusion or permitting evidence ABA', () => {
    const state = fixture();
    state.run(grant);
    state.run(opinion);
    state.run(commit);
    const newer = { ...grant, evidenceDigest: 'e'.repeat(64) };
    expect(state.run(newer).result.status).toBe('current');
    expect(state.run(inspect).result.status).toBe('refused');
    expect(state.run(commit).result.status).toBe('refused');
    expect(state.run(grant).result.status).toBe('refused');
    expect(JSON.parse(state.raw).entries.filter((entry: { type: string }) => entry.type === 'review')).toHaveLength(2);
    expect(JSON.parse(state.raw).entries[0].reportId).toBe('report-1');
  });

  it('separates action IDs from review IDs in either insertion order', () => {
    const state = fixture();
    state.run(grant);
    const id: string = JSON.parse(state.raw).entries[0].id;
    const action = { type: 'admit', from, actionId: id, action: 'dispatch', digest: 'f'.repeat(64) } as const;
    expect(state.run(action).result.status).toBe('admitted');
    expect(state.run({ type: 'verify', actionId: id, action: action.action, digest: action.digest }).result.status).toBe('verified');
    expect(state.run({ type: 'complete-action', actionId: id, action: action.action }).result.status).toBe('pruned');
    expect(state.run(inspect).result.status).toBe('current');
    const reverse = fixture();
    reverse.run(action);
    expect(reverse.run(grant).result.status).toBe('current');
    expect(reverse.run(inspect).result.status).toBe('current');
  });

  it.each([
    { evidenceDigest: 'bad' }, { scope: { reviewer: scope.target, target: scope.target } },
    { expiresAt: 'yesterday' }, { opinion: 'approved' }, { summary: 'missing opinion' },
    { reportId: 'missing decision' }, { decisionDigest: 'd'.repeat(64) },
    { opinion: 'invalid', summary: 'summary' },
    { decidedAt: clock.toISOString() },
    { opinion: 'approved', summary: 'summary', decisionDigest: 'd'.repeat(64), reportId: 'report' },
    { opinion: 'approved', summary: 'summary', decisionDigest: 'd'.repeat(64), reportId: 'report', decidedAt: 'invalid' },
    { opinion: 'approved', summary: 'summary', decisionDigest: 'd'.repeat(64), reportId: '' },
  ])('rejects malformed stored review entries: %j', patch => {
    const state = fixture();
    state.run(grant);
    const malformed = JSON.parse(state.raw);
    Object.assign(malformed.entries[0], patch);
    expect(() => applySupervisorControl(JSON.stringify(malformed), { type: 'read' }, clock)).toThrow('Malformed');
  });

  it('derives the controller identity from the complete canonical Run ID', () => {
    const runId = 'task/example/2026/01/01/runs.ttl#controller';
    expect(supervisorInstance(runId)).toBe(createHash('sha256').update(`superagent-run:${runId}`, 'utf8').digest('hex'));
    expect(supervisorInstance(runId)).not.toBe(supervisorInstance('task/example/2026/01/02/runs.ttl#controller'));
  });

  it('validates request digests, distinct runs, summaries, and server time', () => {
    const state = fixture();
    expect(() => state.run({ ...grant, evidenceDigest: 'C'.repeat(64) })).toThrow();
    expect(() => state.run({ ...grant, scope: { reviewer: scope.target, target: scope.target } })).toThrow();
    expect(() => state.run({ ...opinion, summary: ' ' })).toThrow();
    expect(() => state.run({ ...commit, reportId: '' })).toThrow();
    expect(() => state.run(grant, new Date('invalid'))).toThrow();
  });
});
