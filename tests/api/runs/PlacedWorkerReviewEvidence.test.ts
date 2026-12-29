import { describe, expect, it, vi } from 'vitest';
import { renderDefaultIdTemplate } from '@undefineds.co/drizzle-solid';
import { Evidence, EvidenceKind } from '../../../src/api/chatkit/schema';
import type { EvidenceRecordData } from '../../../src/api/chatkit/store';
import { placedWorkerEvidenceKey } from '../../../src/api/runs/PlacedWorkerEvidenceIdentity';
import { computeReviewEvidenceSnapshot } from '../../../src/api/runs/ReviewEvidenceSnapshot';
import type { RunRecordData } from '../../../src/api/runs/store';

function fixture(status: 'completed' | 'failed' = 'completed') {
  const createdAt = new Date('2026-12-01T12:34:56.000Z');
  const run: RunRecordData = {
    id: 'task/target/2026/12/01/runs.ttl#run_placed', task: 'index.ttl#target',
    thread: 'task/target/index.ttl#thread_placed', workspace: 'file:///workspace/project/',
    status, runner: 'pi:pi', deliveryState: 'accepted', executionDeviceId: 'mini',
    executionAttemptId: 'attempt-1', createdAt: createdAt.getTime() / 1000,
    updatedAt: createdAt.getTime() / 1000 + 60,
  };
  const evidence: EvidenceRecordData = {
    id: renderDefaultIdTemplate(Evidence.columns.id.options.defaultValue as string, {
      key: placedWorkerEvidenceKey(run.id), row: { createdAt }, resource: Evidence as never,
    }),
    evidenceKind: EvidenceKind.RUNTIME_LOG, about: run.task!, task: run.task,
    run: run.id, thread: run.thread, source: run.workspace, outcome: status,
    summary: `Placed Worker finished with status ${status}`, createdAt,
  };
  const readSource = vi.fn(async () => { throw new Error('EISDIR: workspace is not an evidence file'); });
  const snapshot = () => computeReviewEvidenceSnapshot({
    taskId: run.task!, runId: run.id, evidenceIds: [evidence.id],
  }, { loadRun: async () => run, getEvidence: async () => evidence, readSource });
  return { run, evidence, readSource, snapshot };
}

describe('placed Worker review evidence', () => {
  it.each(['completed', 'failed'] as const)('snapshots the persisted %s receipt without reading its workspace', async status => {
    const { snapshot, readSource } = fixture(status);
    expect((await snapshot()).digest).toMatch(/^[a-f0-9]{64}$/);
    expect(await snapshot()).toEqual(await snapshot());
    expect(readSource).not.toHaveBeenCalled();
  });

  it.each([
    ['different key', { id: 'evidence/2026/12/01.ttl#other' }],
    ['different date path', { id: 'evidence/2026/12/02.ttl#KEY' }],
    ['different timestamp', { createdAt: new Date('2026-12-01T12:35:00Z') }],
    ['different summary', { summary: 'External runtime log' }],
    ['different source', { source: 'file:///workspace/other/' }],
    ['different outcome', { outcome: 'failed' }],
    ['different kind', { evidenceKind: EvidenceKind.ARTIFACT }],
    ['missing task', { task: undefined }],
    ['missing thread', { thread: undefined }],
    ['different subject', { about: 'index.ttl#other' }],
    ['extra metadata', { metadata: { outputSummary: 'external content' } }],
    ['extra actor', { actor: 'urn:xpod:agent:other' }],
    ['extra issue', { issue: 'issues/index.ttl#issue' }],
    ['extra delivery', { delivery: 'deliveries/index.ttl#delivery' }],
  ] satisfies Array<[string, Partial<EvidenceRecordData>]>)('requires source content for %s', async (_label, change) => {
    const { evidence, snapshot, readSource } = fixture();
    Object.assign(evidence, change);
    if (evidence.id.endsWith('#KEY')) evidence.id = evidence.id.replace('#KEY', `#${placedWorkerEvidenceKey(evidence.run!)}`);
    await expect(snapshot()).rejects.toThrow('EISDIR');
    expect(readSource).toHaveBeenCalledOnce();
  });

  it.each([
    { deliveryState: undefined }, { deliveryState: 'pending' },
    { executionDeviceId: undefined }, { executionDeviceId: ' ' },
    { executionAttemptId: undefined }, { executionAttemptId: '' },
  ] satisfies Partial<RunRecordData>[])('requires committed device and attempt binding: %j', async change => {
    const { run, snapshot } = fixture();
    Object.assign(run, change);
    await expect(snapshot()).rejects.toThrow('EISDIR');
  });

  it('does not recognize a cancelled or nonterminal placed receipt', async () => {
    const { run, evidence, snapshot } = fixture();
    run.status = 'cancelled';
    evidence.outcome = run.status;
    evidence.summary = `Placed Worker finished with status ${run.status}`;
    await expect(snapshot()).rejects.toThrow('EISDIR');
    run.status = 'running';
    await expect(snapshot()).rejects.toThrow('terminal target Run');
  });

  it('binds the snapshot to the authoritative execution device and attempt', async () => {
    const { run, snapshot } = fixture();
    const first = await snapshot();
    run.executionAttemptId = 'attempt-2';
    expect((await snapshot()).digest).not.toBe(first.digest);
    const second = await snapshot();
    run.executionDeviceId = 'macbook';
    expect((await snapshot()).digest).not.toBe(second.digest);
  });

  it('still hashes actual source bytes for ordinary evidence', async () => {
    const { evidence, run } = fixture();
    evidence.summary = 'File-backed log';
    let content = 'first';
    const snapshot = () => computeReviewEvidenceSnapshot({ taskId: run.task!, runId: run.id, evidenceIds: [evidence.id] }, {
      loadRun: async () => run, getEvidence: async () => evidence, readSource: async () => content,
    });
    const first = await snapshot();
    content = 'second';
    expect((await snapshot()).digest).not.toBe(first.digest);
    content = '';
    await expect(snapshot()).rejects.toThrow('non-empty content');
  });

  it('preserves ordinary inline evidence', async () => {
    const { evidence, snapshot, readSource } = fixture();
    evidence.source = undefined;
    evidence.summary = 'Inline observation';
    expect((await snapshot()).digest).toMatch(/^[a-f0-9]{64}$/);
    expect(readSource).not.toHaveBeenCalled();
  });

  it('preserves the historical terminal Worker and deterministic code gate receipts', async () => {
    const { run, evidence, snapshot, readSource } = fixture();
    evidence.metadata = { runId: run.id, taskId: run.task, agentId: 'worker',
      status: run.status, workspace: run.workspace, outputSummary: 'Worker output' };
    evidence.actor = 'urn:xpod:agent:worker';
    evidence.summary = 'Worker output';
    expect((await snapshot()).digest).toMatch(/^[a-f0-9]{64}$/);
    evidence.evidenceKind = EvidenceKind.TEST;
    evidence.source = 'deterministic_code_gate';
    evidence.metadata = { checks: [{ name: 'typecheck', passed: true }] };
    expect((await snapshot()).digest).toMatch(/^[a-f0-9]{64}$/);
    expect(readSource).not.toHaveBeenCalled();
  });

  it('accepts only aliases verified by the authority', async () => {
    const { run, evidence, readSource } = fixture();
    const input = { taskId: run.task!, runId: run.id, evidenceIds: [evidence.id] };
    const root = 'https://storage.example/.data/';
    evidence.id = root + evidence.id;
    evidence.about = root + evidence.about;
    evidence.task = root + evidence.task;
    evidence.run = root + evidence.run;
    evidence.thread = root + evidence.thread;
    const authority = { loadRun: async () => run, getEvidence: async () => evidence, readSource };
    await expect(computeReviewEvidenceSnapshot(input, authority)).rejects.toThrow('verified canonical');
    await expect(computeReviewEvidenceSnapshot(input, { ...authority,
      normalizeReference: (_kind, id) => id.startsWith(root) ? id.slice(root.length) : id,
    })).resolves.toMatchObject({ version: 1 });
    expect(readSource).not.toHaveBeenCalled();
  });

  it('requires a trusted content reader for an unrecognized workspace receipt', async () => {
    const { run, evidence } = fixture();
    evidence.summary = 'External log';
    await expect(computeReviewEvidenceSnapshot({ taskId: run.task!, runId: run.id, evidenceIds: [evidence.id] }, {
      loadRun: async () => run, getEvidence: async () => evidence,
    })).rejects.toThrow('trusted content reader');
  });
});
