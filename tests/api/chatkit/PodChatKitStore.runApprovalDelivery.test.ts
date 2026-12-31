import { describe, expect, it, vi } from 'vitest';
import { Parser } from 'n3';
import { drizzle } from '@undefineds.co/drizzle-solid';
import { approvalResource, sessionResource, threadResource, type ApprovalRow } from '@undefineds.co/models';
import { PodChatKitStore, type RunApprovalAttemptScope } from '../../../src/api/chatkit/pod-store';
import type { StoreContext } from '../../../src/api/chatkit/store';
import { Run } from '../../../src/api/runs/schema';
import { RUN_APPROVAL_DELIVERY_METADATA } from '../../../src/api/runs/RunApprovalDelivery';

const pod = 'https://pod.test/alice/';
const owner = `${pod}profile/card#me`;
const runId = 'task/work/2026/10/01/runs.ttl#one';
const iri = `${pod}.data/${runId}`;
const documentUrl = iri.split('#')[0];
const thread = 'task/work/index.ttl#thread';
const threadIri = `${pod}.data/${thread}`;
const attemptId = 'attempt-1';
const deviceId = 'mini';
const scope: RunApprovalAttemptScope = { webId: owner, podIri: pod, deviceId, attemptId };
const approvalIri = `${pod}.data/approvals/2026/10/01.ttl#approval_one`;
const createdAt = new Date('2026-10-01T00:00:00.000Z');
const later = new Date('2026-10-01T00:05:00.000Z');

const predicate = (key: string): string => approvalResource.columns[key as keyof typeof approvalResource.columns].options.predicate!;
const runStatus = Run.columns.status.options.predicate!;
const runThread = Run.columns.thread.options.predicate!;
const metaPredicate = Run.columns.metadata.options.predicate!;

type ApprovalFixture = Partial<ApprovalRow>;

/** Turtle serializer for the fixture's own Approval document. */
function approvalTurtle(row: ApprovalRow): string {
  const term = (key: string, value: unknown): string => {
    if (key === 'thread') return `<${threadIri}>`;
    if (['session', 'target', 'action', 'assignedTo', 'decisionBy', 'onBehalfOf', 'chat'].includes(key)) return `<${String(value)}>`;
    if (value instanceof Date) return `"${value.toISOString()}"^^<http://www.w3.org/2001/XMLSchema#dateTime>`;
    return JSON.stringify(String(value));
  };
  let body = `<${approvalIri}> a <${approvalResource.config.type}>.\n`;
  for (const [key, value] of Object.entries(row)) {
    if (key === 'id' || value === undefined || value === null) continue;
    body += `<${approvalIri}> <${predicate(key)}> ${term(key, value)}.\n`;
  }
  return `${body}<${approvalIri}> <urn:untouched> "preserve this field".\n`;
}

/**
 * One conditional Pod document per exact URL. Approval documents are read as
 * the shared ORM would read them; only the Run document is written here.
 */
function documentServer(options: { approval?: ApprovalRow; runMetadata?: Record<string, unknown>; runAttemptId?: string; runDeviceId?: string; runThread?: string; runStatusValue?: string; runPuts?: boolean; cancelRequested?: boolean; cancelOnFirstRunWrite?: boolean }) {
  const documents = new Map<string, { body: string; version: number }>();
  const writes: string[] = [];
  if (options.approval) documents.set(approvalIri.split('#')[0], { body: approvalTurtle(options.approval), version: 1 });
  const metadata = {
    ...(options.runMetadata ?? { xpodRunProjection: {
      version: 1, digest: 'a'.repeat(64), deviceId: options.runDeviceId ?? deviceId, attemptId: options.runAttemptId ?? attemptId,
    } }),
  };
  const cancelRequest = options.cancelRequested
    ? `<${Run.columns.cancelRequestedAt.options.predicate}> "${createdAt.toISOString()}";`
    : '';
  let body = `<${iri}> a <${Run.config.type}>; <${runStatus}> "${options.runStatusValue ?? 'running'}"; ${cancelRequest}
    <${runThread}> <${options.runThread ?? threadIri}>; <${metaPredicate}> <${iri}/metadata-1>;
    <urn:untouched> "preserve this field".
<${iri}/metadata-1>`
    + Object.entries(metadata).map(([key, value]) =>
      ` <https://undefineds.co/ns#${key}> ${JSON.stringify(JSON.stringify(value))}^^<http://www.w3.org/2001/XMLSchema#json>`).join(';')
    + `.
<${documentUrl}#two> a <${Run.config.type}>; <${runStatus}> "queued".
<${documentUrl}#step> <urn:message> "preserve this step".
`;
  documents.set(documentUrl, { body, version: 1 });
  let cancelledOnWrite = false;
  const request = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const document = documents.get(url);
    if (init?.method === 'PUT') {
      if (options.runPuts === false) throw new Error('Unexpected Run document write');
      if (!document) return new Response(null, { status: 404 });
      if (url === documentUrl && options.cancelOnFirstRunWrite && !cancelledOnWrite) {
        cancelledOnWrite = true;
        document.body = document.body.replace(`<${runStatus}> "running"`, `<${runStatus}> "cancelled"`);
        document.version += 1;
      }
      if (new Headers(init.headers).get('if-match') !== `"${document.version}"`) return new Response(null, { status: 412 });
      document.body = String(init.body);
      document.version += 1;
      writes.push(url);
      return new Response(null, { status: 204 });
    }
    if (init?.method && init.method !== 'GET') throw new Error(`Unexpected mutation: ${init.method} ${url}`);
    if (!document) return new Response(null, { status: 404 });
    return new Response(document.body, { headers: { 'content-type': 'text/turtle', etag: `"${document.version}"` } });
  }) as typeof fetch;
  return {
    request, writes,
    get body() { return documents.get(documentUrl)!.body; },
    get approvalBody() { return documents.get(approvalIri.split('#')[0])!.body; },
    /** Replace the Approval document out of band, e.g. another client decided it. */
    replaceApproval(next: string) {
      const document = documents.get(approvalIri.split('#')[0])!;
      document.body = next;
      document.version += 1;
    },
    values(subject: string, property: string) {
      return new Parser({ baseIRI: documentUrl }).parse(this.body)
        .filter(quad => quad.subject.value === subject && quad.predicate.value === property)
        .map(quad => quad.object.value);
    },
    /** The parsed, stored marker object of this Run attempt, if any. */
    marker(): Record<string, unknown> | undefined {
      const value = this.values(`${iri}/metadata-1`, `https://undefineds.co/ns#${RUN_APPROVAL_DELIVERY_METADATA}`)[0];
      return value === undefined ? undefined : JSON.parse(value) as Record<string, unknown>;
    },
  };
}

function client(authenticatedFetch: typeof fetch) {
  const db = drizzle({ fetch: authenticatedFetch, info: { webId: owner, isLoggedIn: true } }, { schema: { run: Run } });
  const context: StoreContext = {
    userId: owner, auth: { type: 'solid', webId: owner },
    _cachedDb: db, _cachedFetch: authenticatedFetch, _cachedPodBaseUrl: pod,
  };
  return { db, store: new PodChatKitStore({}), context };
}

function approval(overrides: ApprovalFixture = {}): ApprovalRow {
  return {
    id: '2026/10/01.ttl#approval_one',
    session: `${pod}.data/2026/10/01/sessions.ttl#run_one`,
    thread,
    toolCallId: 'call_one',
    toolName: 'request_approval',
    target: `${pod}work/result.txt`,
    action: 'http://www.w3.org/ns/odrl/2/write',
    risk: 'high',
    status: 'approved',
    assignedTo: owner,
    decisionBy: owner,
    reason: 'approved by the owner',
    createdAt,
    expiresAt: new Date(createdAt.getTime() + 24 * 60 * 60 * 1000),
    resolvedAt: later,
    ...overrides,
  } as ApprovalRow;
}

function fixture(approvalOverrides: ApprovalFixture = {}, serverOptions: Parameters<typeof documentServer>[0] = {}) {
  const server = documentServer({ approval: approval(approvalOverrides), ...serverOptions });
  const writer = client(server.request);
  return { server, writer };
}

describe('Run attempt approval delivery through the bound Pod store', () => {
  it('binds and reads an explicit rejection for the active attempt, without leaking the Approval into other Run state', async () => {
    const { server, writer } = fixture({ status: 'rejected', reason: 'not this time' });
    const bound = await writer.store.registerRunApprovalBinding({
      runId, approval: approvalIri, approvalId: 'native-approval-1', scope,
    }, writer.context);
    expect(bound).toEqual({ approval: approvalIri, approvalId: 'native-approval-1' });
    const source = writer.store.createRunApprovalSource({ runId, scope }, writer.context);
    await expect(source.feed.listDecided(attemptId)).resolves.toEqual([{
      approvalId: 'native-approval-1', attemptId, decision: { outcome: 'rejected', note: 'not this time', decidedAt: later.getTime() },
    }]);
    expect(server.marker()).toMatchObject({
      version: 1, deviceId, attemptId,
      bindings: { 'native-approval-1': approvalIri }, receipts: {},
    });
    // Only references/state: no prompt, tool arguments or native runtime ids.
    expect(server.body).not.toContain('call_one');
    expect(server.body).not.toContain('request_approval');
    expect(server.body).not.toContain('work/result.txt');
    expect(server.values(`${documentUrl}#two`, runStatus)).toEqual(['queued']);
    expect(server.values(`${documentUrl}#step`, 'urn:message')).toEqual(['preserve this step']);
    expect(server.values(iri, 'urn:untouched')).toEqual(['preserve this field']);
  });

  it('treats an explicit expiry as decided, but never decides pending before its authoritative deadline', async () => {
    const expired = fixture({ status: 'expired', decisionBy: undefined, resolvedAt: undefined, reason: undefined });
    await expired.writer.store.registerRunApprovalBinding({ runId, approval: approvalIri, approvalId: 'native-approval-1', scope }, expired.writer.context);
    const expiredSource = expired.writer.store.createRunApprovalSource({ runId, scope }, expired.writer.context);
    await expect(expiredSource.feed.listDecided(attemptId)).resolves.toEqual([{
      approvalId: 'native-approval-1', attemptId, decision: { outcome: 'expired', decidedAt: createdAt.getTime() + 24 * 60 * 60 * 1000 },
    }]);

    const pending = fixture({ status: 'pending', decisionBy: undefined, resolvedAt: undefined, expiresAt: new Date(Date.now() + 60_000) });
    await pending.writer.store.registerRunApprovalBinding({ runId, approval: approvalIri, approvalId: 'native-approval-1', scope }, pending.writer.context);
    const pendingSource = pending.writer.store.createRunApprovalSource({ runId, scope }, pending.writer.context);
    await expect(pendingSource.feed.listDecided(attemptId)).resolves.toEqual([]);
  });

  it('treats an owner decision recorded after the deadline as expired', async () => {
    const { writer } = fixture({ expiresAt: createdAt, resolvedAt: later });
    await writer.store.registerRunApprovalBinding({
      runId, approval: approvalIri, approvalId: 'native-approval-1', scope,
    }, writer.context);
    const source = writer.store.createRunApprovalSource({ runId, scope }, writer.context);
    await expect(source.feed.listDecided(attemptId)).resolves.toEqual([{
      approvalId: 'native-approval-1', attemptId, decision: { outcome: 'expired', decidedAt: createdAt.getTime() },
    }]);
  });

  it('refuses a stale attempt and another device before reading or writing Approval state', async () => {
    const stale = fixture({}, { runAttemptId: 'attempt-other' });
    await expect(stale.writer.store.registerRunApprovalBinding({
      runId, approval: approvalIri, approvalId: 'native-approval-1', scope,
    }, stale.writer.context)).rejects.toThrow('another execution attempt');
    expect(stale.server.writes).toEqual([]);
    const staleSource = stale.writer.store.createRunApprovalSource({ runId, scope }, stale.writer.context);
    await expect(staleSource.feed.listDecided(attemptId)).rejects.toThrow('another execution attempt');
    expect(stale.server.marker()?.bindings ?? {}).toEqual({});

    const otherDevice = fixture({}, { runDeviceId: 'other-device' });
    await expect(otherDevice.writer.store.registerRunApprovalBinding({
      runId, approval: approvalIri, approvalId: 'native-approval-1', scope,
    }, otherDevice.writer.context)).rejects.toThrow('another execution attempt');
    expect(otherDevice.server.writes).toEqual([]);
  });

  it('refuses another owner/Pod authority and an Approval outside this Pod or Thread', async () => {
    const otherOwner = fixture({ assignedTo: `${pod}profile/card#other` });
    await expect(otherOwner.writer.store.registerRunApprovalBinding({
      runId, approval: approvalIri, approvalId: 'native-approval-1', scope,
    }, otherOwner.writer.context)).rejects.toThrow('not assigned to the verified owner');
    expect(otherOwner.server.writes).toEqual([]);

    const wrongDecisionMaker = fixture({ decisionBy: `${pod}profile/card#other` });
    await expect(wrongDecisionMaker.writer.store.registerRunApprovalBinding({
      runId, approval: approvalIri, approvalId: 'native-approval-1', scope,
    }, wrongDecisionMaker.writer.context)).rejects.toThrow('another decision maker');
    expect(wrongDecisionMaker.server.writes).toEqual([]);

    const otherThread = fixture({}, { runThread: `${pod}.data/task/other/index.ttl#thread` });
    await expect(otherThread.writer.store.registerRunApprovalBinding({
      runId, approval: approvalIri, approvalId: 'native-approval-1', scope,
    }, otherThread.writer.context)).rejects.toThrow('does not belong to the Run Thread');
    expect(otherThread.server.writes).toEqual([]);

    const foreign = fixture();
    await expect(foreign.writer.store.registerRunApprovalBinding({
      runId, approval: 'https://foreign.example/alice/.data/approvals/2026/10/01.ttl#approval_one',
      approvalId: 'native-approval-1', scope,
    }, foreign.writer.context)).rejects.toThrow('current Pod');
    expect(foreign.server.writes).toEqual([]);

    const badScope = fixture();
    await expect(badScope.writer.store.registerRunApprovalBinding({
      runId, approval: approvalIri, approvalId: 'native-approval-1',
      scope: { ...scope, webId: `${pod}profile/card#other` },
    }, badScope.writer.context)).rejects.toThrow('authority does not match');
    await expect(badScope.writer.store.registerRunApprovalBinding({
      runId, approval: approvalIri, approvalId: 'native-approval-1',
      scope: { ...scope, podIri: 'https://pod.test/wrong/' },
    }, badScope.writer.context)).rejects.toThrow('authority does not match');
    expect(badScope.server.writes).toEqual([]);
  });

  it('keeps the first stable receipt across a duplicate acknowledgement and stops re-delivery', async () => {
    const { server, writer } = fixture();
    await writer.store.registerRunApprovalBinding({ runId, approval: approvalIri, approvalId: 'native-approval-1', scope }, writer.context);
    const source = writer.store.createRunApprovalSource({ runId, scope }, writer.context);
    await expect(source.feed.listDecided(attemptId)).resolves.toHaveLength(1);
    await source.receipts.writeDeliveryReceipt({ approvalId: 'native-approval-1', attemptId, status: 'delivered', at: 1_000 });
    const first = server.marker()?.receipts as Record<string, { status: string; at: number }>;
    expect(first['native-approval-1']).toMatchObject({ approval: approvalIri, status: 'delivered', at: 1_000 });
    const writesAfterWinner = server.writes.length;

    // Duplicate delivery must keep the earlier winner, and both statuses mean delivered.
    await source.receipts.writeDeliveryReceipt({ approvalId: 'native-approval-1', attemptId, status: 'duplicate', at: 2_000 });
    expect(server.marker()?.receipts).toEqual(first);
    expect(server.writes.length).toBe(writesAfterWinner);
    await expect(source.feed.listDecided(attemptId)).resolves.toEqual([]);
  });

  it('rechecks terminal status after a concurrent Stop wins the Run document write', async () => {
    const { server, writer } = fixture({}, { cancelOnFirstRunWrite: true });
    await expect(writer.store.registerRunApprovalBinding({
      runId, approval: approvalIri, approvalId: 'native-approval-1', scope,
    }, writer.context)).rejects.toThrow('Run no longer accepts new approvals');
    expect(server.values(iri, runStatus)).toEqual(['cancelled']);
    expect(server.marker()).toBeUndefined();
    expect(server.writes).toEqual([]);
  });

  it('rejects a new binding after a durable Stop request while the Run is still running', async () => {
    const { server, writer } = fixture({}, { cancelRequested: true });
    await expect(writer.store.registerRunApprovalBinding({
      runId, approval: approvalIri, approvalId: 'native-approval-1', scope,
    }, writer.context)).rejects.toThrow('Run no longer accepts new approvals');
    expect(server.values(iri, runStatus)).toEqual(['running']);
    expect(server.marker()).toBeUndefined();
    expect(server.writes).toEqual([]);
  });

  it('preserves an existing binding and its receipt on a cancelled Run', async () => {
    const { server, writer } = fixture({}, {
      runStatusValue: 'cancelled',
      runMetadata: {
        xpodRunProjection: { version: 1, digest: 'a'.repeat(64), deviceId, attemptId },
        [RUN_APPROVAL_DELIVERY_METADATA]: {
          version: 1, deviceId, attemptId,
          bindings: { 'native-approval-1': approvalIri }, receipts: {},
        },
      },
    });
    await expect(writer.store.registerRunApprovalBinding({
      runId, approval: approvalIri, approvalId: 'native-approval-1', scope,
    }, writer.context)).resolves.toEqual({ approval: approvalIri, approvalId: 'native-approval-1' });
    expect(server.writes).toEqual([]);
    await expect(writer.store.registerRunApprovalBinding({
      runId, approval: approvalIri, approvalId: 'native-approval-2', scope,
    }, writer.context)).rejects.toThrow('Run no longer accepts new approvals');
    const source = writer.store.createRunApprovalSource({ runId, scope }, writer.context);
    await source.receipts.writeDeliveryReceipt({
      approvalId: 'native-approval-1', attemptId, status: 'closed', at: 3_000,
    });
    expect(server.marker()?.bindings).toEqual({ 'native-approval-1': approvalIri });
    expect(server.marker()?.receipts).toMatchObject({
      'native-approval-1': { approval: approvalIri, status: 'closed' },
    });
    expect(server.values(iri, runStatus)).toEqual(['cancelled']);
  });

  it('records a closed receipt as the winner and refuses a receipt for an unbound native approval', async () => {
    const { server, writer } = fixture();
    await writer.store.registerRunApprovalBinding({ runId, approval: approvalIri, approvalId: 'native-approval-1', scope }, writer.context);
    const source = writer.store.createRunApprovalSource({ runId, scope }, writer.context);
    await source.receipts.writeDeliveryReceipt({ approvalId: 'native-approval-1', attemptId, status: 'closed', at: 3_000 });
    expect(server.marker()?.receipts).toMatchObject({
      'native-approval-1': { approval: approvalIri, status: 'closed', at: 3_000 },
    });
    await expect(source.receipts.writeDeliveryReceipt({
      approvalId: 'native-unknown', attemptId, status: 'delivered', at: 3_100,
    })).rejects.toThrow('registered Approval binding');
    await expect(source.receipts.writeDeliveryReceipt({
      approvalId: 'native-approval-1', attemptId: 'attempt-other', status: 'delivered', at: 3_100,
    })).rejects.toThrow('another execution attempt');
  });

  it('refuses to inherit a previous attempt marker and keeps its own binding immutable', async () => {
    const { server, writer } = fixture();
    await writer.store.registerRunApprovalBinding({ runId, approval: approvalIri, approvalId: 'native-approval-1', scope }, writer.context);
    await expect(writer.store.registerRunApprovalBinding({
      runId, approval: `${pod}.data/approvals/2026/10/02.ttl#approval_two`, approvalId: 'native-approval-1', scope,
    }, writer.context)).rejects.toThrow('Approval was not found in the current Pod');
    expect(server.marker()?.bindings).toEqual({ 'native-approval-1': approvalIri });
    await expect(writer.store.registerRunApprovalBinding({
      runId, approval: approvalIri, approvalId: 'native-approval-2', scope: { ...scope, attemptId: 'attempt-2' },
    }, writer.context)).rejects.toThrow('another execution attempt');
  });

  it('starts a replacement attempt from an empty binding and receipt set', async () => {
    // The same Run document already carries attempt-1's bindings/receipts and a
    // projection that now names attempt-2: the replacement inherits neither.
    const replacement = fixture({}, {
      runMetadata: {
        xpodRunProjection: { version: 2, digest: 'b'.repeat(64), deviceId, attemptId: 'attempt-2' },
        [RUN_APPROVAL_DELIVERY_METADATA]: {
          version: 1, deviceId, attemptId,
          bindings: { 'native-approval-1': approvalIri },
          receipts: { 'native-approval-1': { approval: approvalIri, status: 'delivered', at: 1_000 } },
        },
      },
    });
    const replacementScope = { ...scope, attemptId: 'attempt-2' };
    const source = replacement.writer.store.createRunApprovalSource({ runId, scope: replacementScope }, replacement.writer.context);
    await expect(source.feed.listDecided('attempt-2')).resolves.toEqual([]);
    await expect(source.receipts.writeDeliveryReceipt({
      approvalId: 'native-approval-1', attemptId: 'attempt-2', status: 'delivered', at: 2_000,
    })).rejects.toThrow('no Approval delivery binding');
    expect(replacement.server.marker()).toMatchObject({ attemptId, bindings: { 'native-approval-1': approvalIri } });
    expect(replacement.server.writes).toEqual([]);
  });

  it('never republishes a stale attempt marker through an ordinary Run save', async () => {
    // A legacy/plain Run save may carry caller metadata copied from an older
    // document. The attempt-bound marker is only written by its own adapter.
    const { server, writer } = fixture({}, { runMetadata: { label: 'plain' } });
    const stale = {
      version: 1, deviceId, attemptId,
      bindings: { 'native-approval-1': approvalIri },
      receipts: { 'native-approval-1': { approval: approvalIri, status: 'delivered', at: 1_000 } },
    };
    vi.spyOn(writer.db, 'findById').mockResolvedValue({
      id: runId, thread: threadIri, status: 'running', createdAt: '1970-01-01T00:00:01.000Z',
      updatedAt: '1970-01-01T00:00:01.000Z', metadata: '{}',
    } as never);
    await writer.store.saveRun({
      id: runId, thread: threadIri, workspace: `${pod}work/`, runner: 'pi:pi',
      status: 'running', createdAt: 1, updatedAt: 2,
      metadata: { keep: 'this', [RUN_APPROVAL_DELIVERY_METADATA]: stale },
    }, writer.context);
    expect(server.body).toContain('keep');
    expect(server.body).not.toContain(RUN_APPROVAL_DELIVERY_METADATA);
    expect(server.marker()).toBeUndefined();
  });

  it('does not accept an Approval decision without the owner’s resolution identity', async () => {
    const unowned = fixture({ decisionBy: undefined, resolvedAt: undefined });
    await expect(unowned.writer.store.registerRunApprovalBinding({
      runId, approval: approvalIri, approvalId: 'native-approval-1', scope,
    }, unowned.writer.context)).rejects.toThrow('another decision maker');

    const unresolved = fixture({ resolvedAt: undefined });
    await unresolved.writer.store.registerRunApprovalBinding({ runId, approval: approvalIri, approvalId: 'native-approval-1', scope }, unresolved.writer.context);
    const source = unresolved.writer.store.createRunApprovalSource({ runId, scope }, unresolved.writer.context);
    await expect(source.feed.listDecided(attemptId)).resolves.toEqual([]);
  });

  it('re-reads authority and status from the Approval before publishing a bound decision', async () => {
    // An unknown status has no decision semantics even after its deadline.
    const unknown = fixture({ status: 'waiting-for-something', resolvedAt: undefined, expiresAt: createdAt });
    await unknown.writer.store.registerRunApprovalBinding({ runId, approval: approvalIri, approvalId: 'native-approval-1', scope }, unknown.writer.context);
    await expect(unknown.writer.store.createRunApprovalSource({ runId, scope }, unknown.writer.context)
      .feed.listDecided(attemptId)).resolves.toEqual([]);

    // Binding happened while assigned; a later decision by someone else must
    // not be published through this attempt's feed.
    const reassigned = fixture();
    await reassigned.writer.store.registerRunApprovalBinding({ runId, approval: approvalIri, approvalId: 'native-approval-1', scope }, reassigned.writer.context);
    const document = reassigned.server.approvalBody.replace(`<${predicate('decisionBy')}> <${owner}>`, `<${predicate('decisionBy')}> <${pod}profile/card#other>`);
    expect(document).not.toBe(reassigned.server.approvalBody);
    reassigned.server.replaceApproval(document);
    await expect(reassigned.writer.store.createRunApprovalSource({ runId, scope }, reassigned.writer.context)
      .feed.listDecided(attemptId)).resolves.toEqual([]);
    expect(reassigned.server.writes).toHaveLength(1);
  });
});
