import { describe, expect, it, vi } from 'vitest';
import type { EvidenceRecordData } from '../../../src/api/chatkit/store';
import type { RunRecordData } from '../../../src/api/runs/store';
import { computeReviewEvidenceSnapshot } from '../../../src/api/runs/ReviewEvidenceSnapshot';

const taskId = 'index.ttl#task_one';
const runId = 'task/task_one/2026/12/26/runs.ttl#run_one';
const evidenceId = 'evidence/2026/12/26.ttl#evidence_one';

function fixture() {
  const run: RunRecordData = {
    id: runId, task: taskId, thread: 'task/task_one/index.ttl#thread_one', workspace: 'file://localhost/workspace',
    status: 'completed', runner: 'pi:pi', createdAt: 1, updatedAt: 2, completedAt: 2,
  };
  const evidence: EvidenceRecordData = {
    id: evidenceId, evidenceKind: 'test', about: taskId, task: taskId, run: runId,
    summary: 'Two checks passed', metadata: { checks: [{ name: 'unit', passed: true }] }, createdAt: new Date(2000),
  };
  const authority = {
    loadRun: vi.fn(async () => structuredClone(run)),
    getEvidence: vi.fn(async (id: string) => id === evidence.id ? structuredClone(evidence) : null),
  };
  const input = { taskId, runId, evidenceIds: [evidenceId] };
  return { run, evidence, authority, input };
}

describe('computeReviewEvidenceSnapshot', () => {
  it('binds a terminal Run and complete authoritative evidence into a stable digest', async () => {
    const f = fixture();
    const first = await computeReviewEvidenceSnapshot(f.input, f.authority);
    expect(first).toMatchObject({ version: 1, taskId, runId, evidenceIds: [evidenceId] });
    expect(first.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(await computeReviewEvidenceSnapshot(f.input, f.authority)).toEqual(first);
    f.evidence.metadata = { checks: [{ name: 'unit', passed: false }], contentDigest: 'stored-digest' };
    expect((await computeReviewEvidenceSnapshot(f.input, f.authority)).digest).not.toBe(first.digest);
  });

  it.each(['queued', 'running', 'waiting_input'])('rejects nonterminal status %s', async status => {
    const f = fixture();
    f.run.status = status as RunRecordData['status'];
    await expect(computeReviewEvidenceSnapshot(f.input, f.authority)).rejects.toThrow(/terminal/);
  });

  it.each(['completed', 'failed', 'cancelled'])('accepts terminal status %s', async status => {
    const f = fixture();
    f.run.status = status as RunRecordData['status'];
    expect((await computeReviewEvidenceSnapshot(f.input, f.authority)).digest).toMatch(/^[a-f0-9]{64}$/);
  });

  it('rejects empty evidence and missing records', async () => {
    const f = fixture();
    await expect(computeReviewEvidenceSnapshot({ ...f.input, evidenceIds: [] }, f.authority)).rejects.toThrow(/evidence/i);
    f.authority.getEvidence.mockResolvedValueOnce(null);
    await expect(computeReviewEvidenceSnapshot(f.input, f.authority)).rejects.toThrow(/evidence/i);
  });

  it('rejects identity-only rows, including a claimed digest without actual content', async () => {
    const f = fixture();
    delete f.evidence.summary;
    f.evidence.metadata = { contentDigest: 'claimed-digest' };
    await expect(computeReviewEvidenceSnapshot(f.input, f.authority)).rejects.toThrow(/content/i);
  });

  it.each(['run', 'task', 'id'] as const)('rejects evidence with mismatched %s', async field => {
    const f = fixture();
    f.authority.getEvidence.mockImplementation(async () => ({ ...f.evidence, [field]: 'unrelated' }));
    await expect(computeReviewEvidenceSnapshot(f.input, f.authority)).rejects.toThrow();
  });

  it('requires an explicit Run relation rather than only a matching parent Task', async () => {
    const f = fixture();
    delete f.evidence.run;
    await expect(computeReviewEvidenceSnapshot(f.input, f.authority)).rejects.toThrow(/Run|run/);
  });

  it('rejects a target Run belonging to another Task', async () => {
    const f = fixture();
    f.run.task = 'index.ttl#other';
    await expect(computeReviewEvidenceSnapshot(f.input, f.authority)).rejects.toThrow(/Task|task/);
  });

  it('ignores caller digest claims and includes persisted revision fields', async () => {
    const f = fixture();
    const first = await computeReviewEvidenceSnapshot({ ...f.input, digest: 'caller-value' } as typeof f.input, f.authority);
    Object.assign(f.evidence, { specification: 'urn:spec:one', specEtag: 'v2', specRevision: 2 });
    const revised = await computeReviewEvidenceSnapshot({ ...f.input, digest: first.digest } as typeof f.input, f.authority);
    expect(revised.digest).not.toBe(first.digest);
  });

  it('canonicalizes object keys and sorts and deduplicates evidence references', async () => {
    const f = fixture();
    const second = { ...f.evidence, id: 'evidence/2026/12/26.ttl#evidence_two' };
    f.authority.getEvidence.mockImplementation(async id => structuredClone(id === evidenceId ? f.evidence : second));
    f.evidence.metadata = { z: 'last', a: 'first' };
    const first = await computeReviewEvidenceSnapshot({ ...f.input, evidenceIds: [second.id, evidenceId, evidenceId] }, f.authority);
    f.evidence.metadata = { a: 'first', z: 'last' };
    const reordered = await computeReviewEvidenceSnapshot({ ...f.input, evidenceIds: [evidenceId, second.id] }, f.authority);
    expect(reordered).toEqual(first);
    expect(reordered.evidenceIds).toEqual([evidenceId, second.id]);
  });

  it('requires a trusted reader for referenced content and detects content changes at the same source', async () => {
    const f = fixture();
    f.evidence.source = 'https://files.example.test/proof.log';
    await expect(computeReviewEvidenceSnapshot(f.input, f.authority)).rejects.toThrow(/reader|source/i);
    const readSource = vi.fn(async () => 'first content');
    const first = await computeReviewEvidenceSnapshot(f.input, { ...f.authority, readSource });
    readSource.mockResolvedValueOnce('replacement content');
    expect((await computeReviewEvidenceSnapshot(f.input, { ...f.authority, readSource })).digest).not.toBe(first.digest);
    expect(readSource).toHaveBeenCalledWith(expect.objectContaining({ id: evidenceId, source: f.evidence.source }));
  });

  it('allows the existing deterministic code gate producer without fetching its provenance label', async () => {
    const f = fixture();
    f.evidence.source = 'deterministic_code_gate';
    expect((await computeReviewEvidenceSnapshot(f.input, f.authority)).digest).toMatch(/^[a-f0-9]{64}$/);
    f.evidence.evidenceKind = 'artifact';
    await expect(computeReviewEvidenceSnapshot(f.input, f.authority)).rejects.toThrow(/reader|source/i);
  });

  it('does not assume a runtime log workspace reference is inline content', async () => {
    const f = fixture();
    f.evidence.evidenceKind = 'runtime_log';
    f.evidence.source = f.run.workspace;
    await expect(computeReviewEvidenceSnapshot(f.input, f.authority)).rejects.toThrow(/reader|source/i);
  });

  it('binds all target Run state, including execution identity', async () => {
    const f = fixture();
    const first = await computeReviewEvidenceSnapshot(f.input, f.authority);
    f.run.executionAttemptId = 'new-attempt';
    expect((await computeReviewEvidenceSnapshot(f.input, f.authority)).digest).not.toBe(first.digest);
  });

  it('does not equate another Pod reference with a local resource by stripping its prefix', async () => {
    const f = fixture();
    f.evidence.run = 'https://other.example.test/.data/' + runId;
    await expect(computeReviewEvidenceSnapshot(f.input, f.authority)).rejects.toThrow();
  });

  it('uses only the injected verified identity normalization for absolute aliases', async () => {
    const f = fixture();
    const alias = 'https://owned.example.test/.data/' + runId;
    const normalizeReference = (_kind: string, id: string) => id === alias ? runId : id;
    f.evidence.run = alias;
    expect((await computeReviewEvidenceSnapshot(f.input, { ...f.authority, normalizeReference })).digest)
      .toBe((await computeReviewEvidenceSnapshot(f.input, { ...f.authority, getEvidence: async () => ({ ...f.evidence, run: runId }) })).digest);
  });

  it('rejects unsupported metadata instead of silently hashing a lossy JSON encoding', async () => {
    const f = fixture();
    f.evidence.metadata = { result: Number.NaN };
    await expect(computeReviewEvidenceSnapshot(f.input, f.authority)).rejects.toThrow(/JSON|finite|serializ/i);
  });
  it('binds source identity as well as the current source bytes', async () => {
    const f = fixture();
    f.evidence.source = 'https://files.example.test/first.log';
    const authority = { ...f.authority, readSource: async () => new Uint8Array([1, 2, 3]) };
    const first = await computeReviewEvidenceSnapshot(f.input, authority);
    f.evidence.source = 'https://files.example.test/second.log';
    expect((await computeReviewEvidenceSnapshot(f.input, authority)).digest).not.toBe(first.digest);
  });

  it('binds an existing persisted content digest rather than trusting a replacement from the request', async () => {
    const f = fixture();
    f.evidence.metadata!.contentDigest = 'revision-one';
    const first = await computeReviewEvidenceSnapshot(f.input, f.authority);
    f.evidence.metadata!.contentDigest = 'revision-two';
    expect((await computeReviewEvidenceSnapshot(f.input, f.authority)).digest).not.toBe(first.digest);
  });

  it('rejects empty or unreadable external content', async () => {
    const f = fixture();
    f.evidence.source = 'https://files.example.test/proof.log';
    await expect(computeReviewEvidenceSnapshot(f.input, { ...f.authority, readSource: async () => '' }))
      .rejects.toThrow(/non-empty content/);
    await expect(computeReviewEvidenceSnapshot(f.input, { ...f.authority, readSource: async () => { throw new Error('access denied'); } }))
      .rejects.toThrow('access denied');
  });

  it('rejects a forged inline producer label without actual checks', async () => {
    const f = fixture();
    f.evidence.source = 'deterministic_code_gate';
    f.evidence.metadata = { contentDigest: 'claimed' };
    await expect(computeReviewEvidenceSnapshot(f.input, f.authority)).rejects.toThrow(/reader|source/i);
  });

  it('rejects evidence linked to a different Thread', async () => {
    const f = fixture();
    f.evidence.thread = 'task/other/index.ttl#thread_other';
    await expect(computeReviewEvidenceSnapshot(f.input, f.authority)).rejects.toThrow(/Thread/);
  });

  it('rejects cyclic and non-JSON metadata', async () => {
    const f = fixture();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    f.evidence.metadata = cyclic;
    await expect(computeReviewEvidenceSnapshot(f.input, f.authority)).rejects.toThrow(/JSON/);
    f.evidence.metadata = { result: new Map([['value', 'result']]) };
    await expect(computeReviewEvidenceSnapshot(f.input, f.authority)).rejects.toThrow(/JSON/);
  });

  it('rejects sparse metadata arrays instead of producing an invalid canonical JSON representation', async () => {
    const f = fixture();
    f.evidence.metadata = { entries: new Array(2) };
    await expect(computeReviewEvidenceSnapshot(f.input, f.authority)).rejects.toThrow(/JSON/);
  });

  it.each(['output', 'error', 'fallback'])('recognizes the exact persisted terminal runtime producer (%s)', async variant => {
    const f = fixture();
    const metadata: Record<string, unknown> = {
      runId, taskId, workspace: f.run.workspace, status: f.run.status, agentId: 'worker',
      ...(variant === 'output' ? { outputSummary: 'Done' } : {}),
      ...(variant === 'error' ? { error: 'Failed clearly' } : {}),
    };
    f.evidence = Object.assign(f.evidence, {
      evidenceKind: 'runtime_log', source: f.run.workspace, thread: f.run.thread,
      actor: 'urn:xpod:agent:worker', outcome: f.run.status, metadata,
      summary: variant === 'output' ? 'Done' : variant === 'error' ? 'Failed clearly'
        : `Worker "worker" finished run ${runId} with status ${f.run.status}`,
    });
    const readSource = vi.fn(async () => { throw new Error('directory must not be fetched'); });
    expect((await computeReviewEvidenceSnapshot(f.input, { ...f.authority, readSource })).digest).toMatch(/^[a-f0-9]{64}$/);
    expect(readSource).not.toHaveBeenCalled();
  });

  it.each([
    { runId: 'task/other/2026/12/26/runs.ttl#other' }, { workspace: 'file://localhost/elsewhere' },
    { status: 'failed' }, { taskId: 'index.ttl#other' }, { outputSummary: 'different summary' },
  ])('does not classify an inconsistent runtime label as inline %j', async change => {
    const f = fixture();
    Object.assign(f.evidence, {
      evidenceKind: 'runtime_log', source: f.run.workspace, thread: f.run.thread,
      actor: 'urn:xpod:agent:worker', outcome: f.run.status, summary: 'Done',
      metadata: { runId, taskId, workspace: f.run.workspace, status: f.run.status, agentId: 'worker', outputSummary: 'Done', ...change },
    });
    await expect(computeReviewEvidenceSnapshot(f.input, f.authority)).rejects.toThrow(/reader|source/);
  });

  it('keeps external runtime logs on the trusted source-reader path even with producer-shaped metadata', async () => {
    const f = fixture();
    Object.assign(f.evidence, {
      evidenceKind: 'runtime_log', source: 'https://other.example.test/result.log', thread: f.run.thread,
      actor: 'urn:xpod:agent:worker', outcome: f.run.status, summary: 'Done',
      metadata: { runId, taskId, workspace: f.run.workspace, status: f.run.status, agentId: 'worker', outputSummary: 'Done' },
    });
    await expect(computeReviewEvidenceSnapshot(f.input, f.authority)).rejects.toThrow(/reader|source/);
  });

});
