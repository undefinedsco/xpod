import { describe, expect, it, vi } from 'vitest';
import { Parser } from 'n3';
import { drizzle } from '@undefineds.co/drizzle-solid';
import { PodChatKitStore } from '../../../src/api/chatkit/pod-store';
import type { StoreContext } from '../../../src/api/chatkit/store';
import { Task } from '../../../src/api/tasks/schema';
import type { TaskAuthBindingSnapshot } from '../../../src/api/tasks/TaskAuthBinding';
import { DEFAULT_TASK_AGENT } from '../../../src/api/tasks/TaskAgentBinding';

const pod = 'https://pod.test/alice/';
const owner = `${pod}profile/card#me`;
const otherOwner = `${pod}profile/card#other`;
const taskId = 'index.ttl#task_1';
const documentUrl = `${pod}.data/task/index.ttl`;
const iri = `${documentUrl}#task_1`;
const metadataIri = `${iri}/metadata-1`;
const workspace = 'file:///work';
const deviceId = 'mini';
const runner = DEFAULT_TASK_AGENT.runner;
const XSD = 'http://www.w3.org/2001/XMLSchema#';
const predicate = (field: string): string => Task.columns[field as keyof typeof Task.columns].options.predicate!;

const createdAt = 1_790_000_000;
const readRevision = createdAt + 60;
const authBinding: TaskAuthBindingSnapshot = {
  id: 'taskcred_one',
  kind: 'solid-client-credentials',
  webId: owner,
  clientId: 'task-client',
  status: 'active',
  createdAt,
};

type TurtleOptions = {
  status?: string;
  triggerKind?: string;
  workspaceValue?: string;
  devices?: string[];
  runner?: string;
  grant?: TaskAuthBindingSnapshot;
  updatedAt?: number;
  metadataLinks?: number;
  /** Replace the schedule JSON literal with a deliberately unparsable one. */
  brokenScheduleJson?: boolean;
};

/** The exact Task document: the Task subject, its inline metadata child, a Thread edge and a sibling Task. */
function turtle(input: TurtleOptions = {}): string {
  const grant = input.grant ?? authBinding;
  const devices = input.devices ?? [];
  const links = input.metadataLinks ?? 1;
  const metadataValues = links === 1 ? `<${metadataIri}>` : `<${metadataIri}>, <${iri}/metadata-2>`;
  const schedule = {
    runner: input.runner ?? runner,
    triggerKind: input.triggerKind ?? 'interval',
    intervalSeconds: 3600,
    nextRunAt: readRevision + 3600,
    cron: null,
  };
  const child = [
    `<${metadataIri}> <https://undefineds.co/ns#authBinding> ${JSON.stringify(JSON.stringify(grant))}^^<${XSD}json>.`,
    `<${metadataIri}> <https://undefineds.co/ns#xpod> ${
      input.brokenScheduleJson ? `"{not json"^^<${XSD}json>` : `${JSON.stringify(JSON.stringify(schedule))}^^<${XSD}json>`
    }.`,
    `<${metadataIri}> <https://undefineds.co/ns#customKey> "keep this metadata field".`,
    ...devices.map(device => `<${metadataIri}> <https://undefineds.co/ns#xpodExecutionDevice> ${JSON.stringify(device)}.`),
  ];
  if (links > 1) {
    child.push(`<${iri}/metadata-2> <https://undefineds.co/ns#authBinding> "unreadable".`);
  }
  return `<${iri}> a <${Task.config.type}>;
  <${predicate('title')}> "Daily report";
  <${predicate('instruction')}> "Summarize yesterday";
  <${predicate('prompt')}> "Summarize yesterday";
  <${predicate('workspace')}> ${
    (input.workspaceValue ?? workspace).includes('://') ? `<${input.workspaceValue ?? workspace}>` : JSON.stringify(input.workspaceValue)
  };
  <${predicate('status')}> "${input.status ?? 'active'}";
  <${predicate('assignedTo')}> <${DEFAULT_TASK_AGENT.iri}>;
  <${predicate('metadata')}> ${metadataValues};
  <${predicate('createdAt')}> "${new Date(createdAt * 1000).toISOString()}"^^<${XSD}dateTime>;
  <${predicate('updatedAt')}> "${new Date((input.updatedAt ?? readRevision) * 1000).toISOString()}"^^<${XSD}dateTime>;
  <urn:untouched> "preserve this field".
<${documentUrl}#thread_1> <urn:xpod:taskParent> <${iri}>; <urn:untouchedThread> "preserve this thread edge".
<${documentUrl}#task_2> a <${Task.config.type}>;
  <${predicate('workspace')}> <${workspace}>;
  <${predicate('status')}> "open";
  <${predicate('metadata')}> <${documentUrl}#task_2/metadata-1>.
<${documentUrl}#task_2/metadata-1> <https://undefineds.co/ns#customKey> "second task metadata".
${child.join('\n')}
`;
}

type ServerOptions = {
  /** Replace the document and bump its version just before the first PUT. */
  raceBeforeWrite?: string;
  /** Mutate the committed document before the certification read. */
  afterWrite?: (body: string) => string;
  /** Fail every read that happens after the write committed. */
  unreadableAfterWrite?: boolean;
};

function documentServer(initial: string, options: ServerOptions = {}) {
  let body = initial;
  let version = 1;
  let puts = 0;
  let raced = false;
  const writes: string[] = [];
  const request = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    expect(url).toBe(documentUrl);
    const method = init?.method ?? 'GET';
    if (method === 'PUT') {
      if (!raced && options.raceBeforeWrite) {
        raced = true;
        body = options.raceBeforeWrite;
        version += 1;
        return new Response(null, { status: 412 });
      }
      puts += 1;
      if (new Headers(init?.headers).get('if-match') !== `"${version}"`) return new Response(null, { status: 412 });
      body = String(init?.body);
      version += 1;
      writes.push(url);
      if (options.afterWrite) body = options.afterWrite(body);
      return new Response(null, { status: 204 });
    }
    if (method !== 'GET') throw new Error(`Unexpected mutation: ${method}`);
    if (options.unreadableAfterWrite && writes.length > 0) return new Response(null, { status: 503 });
    return new Response(body, { headers: { 'content-type': 'text/turtle', etag: `"${version}"` } });
  }) as typeof fetch;
  return {
    request, writes,
    get body() { return body; },
    /** Replace the document out of band, e.g. a stale legacy `saveTask`. */
    replace(next: string) {
      body = next;
      version += 1;
    },
    quads() { return new Parser({ baseIRI: documentUrl }).parse(body); },
    values(subject: string, property: string) {
      return this.quads().filter(quad => quad.subject.value === subject && quad.predicate.value === property)
        .map(quad => quad.object.value);
    },
  };
}

function client(authenticatedFetch: typeof fetch, webId = owner) {
  const db = drizzle({ fetch: authenticatedFetch, info: { webId, isLoggedIn: true } }, { schema: { task: Task } });
  const context: StoreContext = {
    userId: webId, auth: { type: 'solid', webId },
    _cachedDb: db, _cachedFetch: authenticatedFetch, _cachedPodBaseUrl: pod,
  };
  return { db, store: new PodChatKitStore({}), context };
}

function input(overrides: Partial<Parameters<PodChatKitStore['attachTaskExecutionBinding']>[0]> = {}) {
  return {
    taskId, deviceId, runner, workspace, expectedAuthBinding: authBinding,
    expectedUpdatedAt: readRevision,
    ...overrides,
  };
}

describe('Task execution binding attach through the bound Pod store', () => {
  it('attaches one device to an unbound recurring Task and preserves the rest of the document', async () => {
    const server = documentServer(turtle());
    const writer = client(server.request);

    const result = await writer.store.attachTaskExecutionBinding(input(), writer.context);

    expect(result.outcome).toBe('certified');
    if (result.outcome !== 'certified') return;
    expect(result.certificate).toMatchObject({
      taskId, iri, deviceId, workspace, runner,
      triggerKind: 'interval', status: 'active', createdAt, changed: true, superseded: false,
    });
    expect(result.certificate.authBinding).toEqual(authBinding);
    expect(result.certificate.updatedAt).toBeGreaterThan(readRevision);
    expect(server.writes).toEqual([documentUrl]);

    // Exactly one device marker, and the grant revision the caller verified.
    expect(server.values(metadataIri, 'https://undefineds.co/ns#xpodExecutionDevice')).toEqual([deviceId]);
    expect(JSON.parse(server.values(metadataIri, 'https://undefineds.co/ns#authBinding')[0])).toEqual(authBinding);
    // Schedule metadata, other metadata keys and other subjects survive untouched.
    expect(JSON.parse(server.values(metadataIri, 'https://undefineds.co/ns#xpod')[0])).toMatchObject({
      runner, triggerKind: 'interval', intervalSeconds: 3600,
    });
    expect(server.values(metadataIri, 'https://undefineds.co/ns#customKey')).toEqual(['keep this metadata field']);
    expect(server.values(iri, 'urn:untouched')).toEqual(['preserve this field']);
    expect(server.values(`${documentUrl}#thread_1`, 'urn:untouchedThread')).toEqual(['preserve this thread edge']);
    expect(server.values(`${documentUrl}#thread_1`, 'urn:xpod:taskParent')).toEqual([iri]);
    expect(server.values(`${documentUrl}#task_2`, predicate('status'))).toEqual(['open']);
    expect(server.values(`${documentUrl}#task_2/metadata-1`, 'https://undefineds.co/ns#customKey')).toEqual(['second task metadata']);
    // A binding write never carries credential material.
    expect(server.body).not.toMatch(/clientSecret|apiKey|sk-task/i);
  });

  it('keeps the Task identity, Thread edge and schedule fields rather than replacing the row', async () => {
    const server = documentServer(turtle());
    const writer = client(server.request);
    await writer.store.attachTaskExecutionBinding(input(), writer.context);

    expect(server.values(iri, predicate('title'))).toEqual(['Daily report']);
    expect(server.values(iri, predicate('instruction'))).toEqual(['Summarize yesterday']);
    expect(server.values(iri, predicate('workspace'))).toEqual([workspace]);
    expect(server.values(iri, predicate('metadata'))).toEqual([metadataIri]);
    expect(server.values(iri, predicate('createdAt')))
      .toEqual([new Date(createdAt * 1000).toISOString()]);
  });

  it('accepts the exact Task IRI as well as the base-relative id', async () => {
    const server = documentServer(turtle());
    const writer = client(server.request);

    const result = await writer.store.attachTaskExecutionBinding(input({ taskId: iri }), writer.context);

    expect(result.outcome).toBe('certified');
    if (result.outcome !== 'certified') return;
    expect(result.certificate).toMatchObject({ taskId, iri, deviceId });
    expect(server.writes).toEqual([documentUrl]);
  });

  it('rejects a Task reference outside this Pod or outside the Task document layout', async () => {
    const server = documentServer(turtle());
    const writer = client(server.request);

    await expect(writer.store.attachTaskExecutionBinding(input({
      taskId: 'https://elsewhere.test/alice/.data/task/index.ttl#task_1',
    }), writer.context)).rejects.toThrow('must live under this Pod Task document base');
    await expect(writer.store.attachTaskExecutionBinding(input({
      taskId: `${pod}.data/runs/index.ttl#task_1`,
    }), writer.context)).rejects.toThrow('must live under this Pod Task document base');
    await expect(writer.store.attachTaskExecutionBinding(input({
      taskId: 'index.ttl#task/1',
    }), writer.context)).rejects.toThrow('Task resource id');
    await expect(writer.store.attachTaskExecutionBinding(input({ deviceId: ' mini ' }), writer.context))
      .rejects.toThrow('Invalid Task execution device binding');
    await expect(writer.store.attachTaskExecutionBinding(input({
      expectedAuthBinding: { ...authBinding, status: 'revoked' },
    }), writer.context)).rejects.toThrow('active typed credential snapshot');
    await expect(writer.store.attachTaskExecutionBinding(input({ runner: 'acp:other' }), writer.context))
      .rejects.toThrow('Only the installed Pi runner');
    expect(server.writes).toEqual([]);
  });

  it('accepts a retry of the same device without a second write', async () => {
    const server = documentServer(turtle());
    const writer = client(server.request);
    const first = await writer.store.attachTaskExecutionBinding(input(), writer.context);
    expect(first.outcome).toBe('certified');
    if (first.outcome !== 'certified') return;

    const retry = await writer.store.attachTaskExecutionBinding(input({
      expectedUpdatedAt: first.certificate.updatedAt,
    }), writer.context);

    expect(retry.outcome).toBe('certified');
    if (retry.outcome !== 'certified') return;
    expect(retry.certificate).toMatchObject({ deviceId, changed: false, superseded: false });
    expect(server.writes).toEqual([documentUrl]);
  });

  it('lets exactly one of two concurrent device attaches win', async () => {
    // Both devices read the same unbound revision. A real conditional document
    // makes the loser's If-Match fail, so it re-reads and refuses.
    const server = documentServer(turtle());
    const first = client(server.request);
    const second = client(server.request);
    const [left, right] = await Promise.all([
      first.store.attachTaskExecutionBinding(input({ deviceId: 'device-a' }), first.context),
      second.store.attachTaskExecutionBinding(input({ deviceId: 'device-b' }), second.context),
    ]);

    const outcomes = [left, right];
    const certified = outcomes.filter(outcome => outcome.outcome === 'certified');
    const refused = outcomes.filter(outcome => outcome.outcome === 'refused');
    expect(certified).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ reason: 'device-conflict' });
    const winner = certified[0].outcome === 'certified' ? certified[0].certificate.deviceId : undefined;
    expect(winner === 'device-a' || winner === 'device-b').toBe(true);
    expect(server.values(metadataIri, 'https://undefineds.co/ns#xpodExecutionDevice')).toEqual([winner]);
    expect(server.writes).toHaveLength(1);
  });

  it('refuses a second device instead of letting it take over the binding', async () => {
    const server = documentServer(turtle({ devices: ['other-device'] }));
    const writer = client(server.request);

    await expect(writer.store.attachTaskExecutionBinding(input(), writer.context)).resolves.toEqual({
      outcome: 'refused', reason: 'device-conflict', taskId,
    });
    expect(server.writes).toEqual([]);
  });

  it('refuses a grant, workspace or runner that the caller did not verify', async () => {
    const grantServer = documentServer(turtle({ grant: { ...authBinding, id: 'taskcred_other' } }));
    const grantWriter = client(grantServer.request);
    await expect(grantWriter.store.attachTaskExecutionBinding(input(), grantWriter.context))
      .resolves.toMatchObject({ outcome: 'refused', reason: 'grant-mismatch' });
    expect(grantServer.writes).toEqual([]);

    const workspaceServer = documentServer(turtle({ workspaceValue: 'file:///other' }));
    const workspaceWriter = client(workspaceServer.request);
    await expect(workspaceWriter.store.attachTaskExecutionBinding(input(), workspaceWriter.context))
      .resolves.toMatchObject({ outcome: 'refused', reason: 'workspace-mismatch' });
    expect(workspaceServer.writes).toEqual([]);

    const runnerServer = documentServer(turtle({ runner: 'pi:other' }));
    const runnerWriter = client(runnerServer.request);
    await expect(runnerWriter.store.attachTaskExecutionBinding(input(), runnerWriter.context))
      .resolves.toMatchObject({ outcome: 'refused', reason: 'runner-mismatch' });
    expect(runnerServer.writes).toEqual([]);
  });

  it('refuses a Task row whose own fields are repeated or mistyped', async () => {
    const repeatedStatus = documentServer(turtle().replace(
      `<${predicate('status')}> "active";`,
      `<${predicate('status')}> "active", "blocked";`,
    ));
    const repeatedWriter = client(repeatedStatus.request);
    await expect(repeatedWriter.store.attachTaskExecutionBinding(input(), repeatedWriter.context))
      .resolves.toMatchObject({ outcome: 'refused', reason: 'ambiguous-document' });
    expect(repeatedStatus.writes).toEqual([]);

    const literalWorkspace = documentServer(turtle({ workspaceValue: 'not-an-iri' }));
    const literalWriter = client(literalWorkspace.request);
    await expect(literalWriter.store.attachTaskExecutionBinding(input(), literalWriter.context))
      .resolves.toMatchObject({ outcome: 'refused', reason: 'ambiguous-document' });
    expect(literalWorkspace.writes).toEqual([]);
  });

  it('refuses a metadata node whose JSON or term shape cannot be attributed', async () => {
    const brokenJson = documentServer(turtle({ brokenScheduleJson: true }));
    const brokenJsonWriter = client(brokenJson.request);
    await expect(brokenJsonWriter.store.attachTaskExecutionBinding(input(), brokenJsonWriter.context))
      .resolves.toMatchObject({ outcome: 'refused', reason: 'ambiguous-metadata' });
    expect(brokenJson.writes).toEqual([]);

    const nonLiteral = documentServer(turtle().replace(
      `"keep this metadata field"`, `<${documentUrl}#not-a-literal>`,
    ));
    const nonLiteralWriter = client(nonLiteral.request);
    await expect(nonLiteralWriter.store.attachTaskExecutionBinding(input(), nonLiteralWriter.context))
      .resolves.toMatchObject({ outcome: 'refused', reason: 'ambiguous-metadata' });
    expect(nonLiteral.writes).toEqual([]);
  });

  it('refuses a Task that is not recurring or has already ended', async () => {
    const onceServer = documentServer(turtle({ triggerKind: 'once' }));
    const onceWriter = client(onceServer.request);
    await expect(onceWriter.store.attachTaskExecutionBinding(input(), onceWriter.context))
      .resolves.toMatchObject({ outcome: 'refused', reason: 'not-recurring' });
    expect(onceServer.writes).toEqual([]);

    const endedServer = documentServer(turtle({ status: 'cancelled' }));
    const endedWriter = client(endedServer.request);
    await expect(endedWriter.store.attachTaskExecutionBinding(input(), endedWriter.context))
      .resolves.toMatchObject({ outcome: 'refused', reason: 'task-ended' });
    expect(endedServer.writes).toEqual([]);
  });

  it('refuses a stale revision instead of overwriting a newer Task state', async () => {
    const server = documentServer(turtle({ updatedAt: readRevision + 5 }));
    const writer = client(server.request);
    await expect(writer.store.attachTaskExecutionBinding(input(), writer.context))
      .resolves.toMatchObject({ outcome: 'refused', reason: 'revision-changed' });
    expect(server.writes).toEqual([]);
  });

  it('refuses a document-level metadata node several Tasks may share', async () => {
    // Pre-0.3.25 layout: the Task links `#metadata-1` on the document, not its
    // own child. The same node is linked by the sibling Task, so patching it
    // would rewrite both Tasks' grants and schedules.
    const shared = documentServer(turtle().replaceAll(`<${metadataIri}>`, `<${documentUrl}#metadata-1>`));
    const sharedWriter = client(shared.request);
    await expect(sharedWriter.store.attachTaskExecutionBinding(input(), sharedWriter.context))
      .resolves.toMatchObject({ outcome: 'refused', reason: 'metadata-not-owned' });
    expect(shared.writes).toEqual([]);
  });

  it('refuses merged or unreadable metadata rather than choosing a value', async () => {
    const merged = documentServer(turtle({ metadataLinks: 2 }));
    const mergedWriter = client(merged.request);
    await expect(mergedWriter.store.attachTaskExecutionBinding(input(), mergedWriter.context))
      .resolves.toMatchObject({ outcome: 'refused', reason: 'ambiguous-metadata' });
    expect(merged.writes).toEqual([]);

    const repeated = documentServer(turtle({ devices: [deviceId, 'second'] }));
    const repeatedWriter = client(repeated.request);
    await expect(repeatedWriter.store.attachTaskExecutionBinding(input(), repeatedWriter.context))
      .resolves.toMatchObject({ outcome: 'refused', reason: 'ambiguous-metadata' });
    expect(repeated.writes).toEqual([]);
  });

  it('refuses a caller whose verified owner is not the stored grant owner', async () => {
    const server = documentServer(turtle());
    const writer = client(server.request, otherOwner);
    await expect(writer.store.attachTaskExecutionBinding(input(), writer.context))
      .resolves.toMatchObject({ outcome: 'refused', reason: 'grant-mismatch' });
    expect(server.writes).toEqual([]);
  });

  it('reports not-found for a Task document this Pod does not hold', async () => {
    const writer = client(vi.fn(async () => new Response(null, { status: 404 })) as unknown as typeof fetch);
    await expect(writer.store.attachTaskExecutionBinding(input(), writer.context))
      .resolves.toEqual({ outcome: 'refused', reason: 'not-found', taskId });
  });

  it('re-decides after a lost precondition instead of replaying a stale write', async () => {
    const server = documentServer(turtle(), { raceBeforeWrite: turtle({ updatedAt: readRevision + 30 }) });
    const writer = client(server.request);

    await expect(writer.store.attachTaskExecutionBinding(input(), writer.context))
      .resolves.toMatchObject({ outcome: 'refused', reason: 'revision-changed' });
    // The competing writer's revision survived; this call never replaced it.
    expect(server.writes).toEqual([]);
    expect(server.values(iri, predicate('updatedAt')))
      .toEqual([new Date((readRevision + 30) * 1000).toISOString()]);
    expect(server.values(metadataIri, 'https://undefineds.co/ns#xpodExecutionDevice')).toEqual([]);
  });

  it('reports an unreadable or duplicated readback as uncertain, never certified', async () => {
    const duplicated = documentServer(turtle(), {
      afterWrite: body => `${body}<${metadataIri}> <https://undefineds.co/ns#xpodExecutionDevice> "intruder".\n`,
    });
    const duplicatedWriter = client(duplicated.request);
    await expect(duplicatedWriter.store.attachTaskExecutionBinding(input(), duplicatedWriter.context))
      .resolves.toMatchObject({ outcome: 'uncertain', reason: 'readback-ambiguous' });

    const mismatched = documentServer(turtle(), {
      afterWrite: body => body.replace(`"${deviceId}"`, '"intruder"'),
    });
    const mismatchedWriter = client(mismatched.request);
    await expect(mismatchedWriter.store.attachTaskExecutionBinding(input(), mismatchedWriter.context))
      .resolves.toMatchObject({ outcome: 'uncertain', reason: 'readback-mismatch' });

    const unavailable = documentServer(turtle(), { unreadableAfterWrite: true });
    const unavailableWriter = client(unavailable.request);
    await expect(unavailableWriter.store.attachTaskExecutionBinding(input(), unavailableWriter.context))
      .resolves.toMatchObject({ outcome: 'uncertain', reason: 'readback-unavailable' });
  });

  it('certifies the binding but reports supersession when a legacy save advances the revision', async () => {
    // A legacy scheduler may still `saveTask` its older snapshot after this
    // write. When it only moves the schedule forward the marker survives; the
    // certificate must still say the revision it proved is no longer current.
    const laterRevision = readRevision + 90;
    const server = documentServer(turtle(), {
      afterWrite: body => body.replace(
        new RegExp(`(<${predicate('updatedAt')}> )"[^"]+"`),
        `$1"${new Date(laterRevision * 1000).toISOString()}"^^<${XSD}dateTime>`,
      ),
    });
    const writer = client(server.request);

    const result = await writer.store.attachTaskExecutionBinding(input(), writer.context);

    expect(result.outcome).toBe('certified');
    if (result.outcome !== 'certified') return;
    expect(result.certificate).toMatchObject({
      deviceId, changed: true, superseded: true, updatedAt: laterRevision,
    });
  });

  it('does not certify a binding a stale legacy save already reverted', async () => {
    // A legacy `saveTask` snapshot lands after the conditional write and restores
    // the pre-attach document, so the certification read cannot prove the marker.
    const server = documentServer(turtle());
    const writer = client(server.request);
    const request = writer.context._cachedFetch as typeof fetch;
    const reverted = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        const response = await request(input, init);
        server.replace(turtle());
        return response;
      }
      return request(input, init);
    }) as unknown as typeof fetch;
    const revertedWriter = client(reverted);

    await expect(revertedWriter.store.attachTaskExecutionBinding(input(), revertedWriter.context))
      .resolves.toMatchObject({ outcome: 'uncertain', reason: 'readback-mismatch' });
    expect(revertedWriter.store && server.values(metadataIri, 'https://undefineds.co/ns#xpodExecutionDevice')).toEqual([]);
  });
});

describe('shared Task occurrence claim', () => {
  const occurrence = {
    taskId: 'index.ttl#task_1', schedule: 'interval', scheduledFor: readRevision + 3600,
  } as const;

  it('keeps the first legacy claim when the device binds before retrying the occurrence', async () => {
    const server = documentServer(turtle());
    const first = client(server.request);
    const second = client(server.request);
    const legacy = await first.store.claimScheduledTaskOccurrence({
      ...occurrence, owner: { kind: 'legacy' },
    }, first.context);
    expect(legacy.status).toBe('claimed');
    expect(await second.store.attachTaskExecutionBinding(input(), second.context)).toMatchObject({ outcome: 'certified' });
    expect(await second.store.claimScheduledTaskOccurrence({
      ...occurrence, owner: { kind: 'device', deviceId },
    }, second.context)).toEqual({ ...legacy, status: 'existing' });
    expect(server.writes).toHaveLength(2);
    expect(server.values(metadataIri, 'https://undefineds.co/ns#xpodExecutionDevice')).toEqual([deviceId]);
  });

  it('makes a stale legacy claimant re-read assignment after a write conflict', async () => {
    const server = documentServer(turtle(), { raceBeforeWrite: turtle({ devices: [deviceId] }) });
    const legacy = client(server.request);
    await expect(legacy.store.claimScheduledTaskOccurrence({
      ...occurrence, owner: { kind: 'legacy' },
    }, legacy.context)).resolves.toEqual({ status: 'refused' });
    expect(server.writes).toHaveLength(0);
  });

  it('allows only one write from concurrent claims on the assigned Task', async () => {
    const server = documentServer(turtle({ devices: [deviceId] }));
    const input = { ...occurrence, owner: { kind: 'device', deviceId } } as const;
    const [first, second] = [client(server.request), client(server.request)];
    const outcomes = await Promise.all([
      first.store.claimScheduledTaskOccurrence(input, first.context),
      second.store.claimScheduledTaskOccurrence(input, second.context),
    ]);
    expect(outcomes.map(result => result.status).sort()).toEqual(['claimed', 'existing']);
    expect(outcomes.find(result => result.status === 'existing')).toEqual({
      ...outcomes.find(result => result.status === 'claimed'), status: 'existing',
    });
    expect(server.writes).toHaveLength(1);
  });
});

describe('conditional recurring Task advance', () => {
  const scheduledFor = readRevision + 3600;
  const advance = {
    taskId: 'index.ttl#task_1', schedule: 'interval', intervalSeconds: 3600,
    scheduledFor, nextRunAt: scheduledFor + 3600,
  } as const;

  it('retains an intervening device binding and advances the occurrence only once', async () => {
    const attached = turtle({ devices: [deviceId], updatedAt: readRevision + 1 });
    const server = documentServer(turtle(), { raceBeforeWrite: attached });
    const writer = client(server.request);
    await expect(writer.store.advanceScheduledTaskOccurrence(advance, writer.context)).resolves.toBe(true);
    await expect(writer.store.advanceScheduledTaskOccurrence(advance, writer.context)).resolves.toBe(false);
    expect(server.writes).toHaveLength(1);
    expect(server.values(metadataIri, 'https://undefineds.co/ns#xpodExecutionDevice')).toEqual([deviceId]);
    expect(server.values(metadataIri, 'https://undefineds.co/ns#xpod').map(value => JSON.parse(value)))
      .toEqual([expect.objectContaining({ lastRunAt: scheduledFor, nextRunAt: advance.nextRunAt, intervalSeconds: 3600 })]);
  });
});

it('records a manual Run without replacing the occurrence, assignment or due time', async () => {
  const server = documentServer(turtle({ devices: [deviceId] }));
  const actor = client(server.request);
  const taskId = 'index.ttl#task_1';
  const scheduledFor = readRevision + 3600;
  const input = { taskId, schedule: 'interval', scheduledFor, owner: { kind: 'device', deviceId } } as const;
  const winner = await actor.store.claimScheduledTaskOccurrence(input, actor.context);
  expect(winner.status).toBe('claimed');
  const at = scheduledFor + 10;
  await actor.store.recordRecurringTaskRunTime(taskId, 'manual', at, actor.context);
  await actor.store.recordRecurringTaskRunTime(taskId, 'manual', at - 1, actor.context);
  expect(await actor.store.claimScheduledTaskOccurrence(input, actor.context)).toEqual({ ...winner, status: 'existing' });
  expect(server.writes).toHaveLength(2);
  expect(server.values(metadataIri, 'https://undefineds.co/ns#xpodExecutionDevice')).toEqual([deviceId]);
  expect(server.values(metadataIri, 'https://undefineds.co/ns#xpod').map(value => JSON.parse(value)))
    .toEqual([expect.objectContaining({ lastRunAt: at, nextRunAt: scheduledFor })]);
});

describe('existing Task adoption with a replacement grant', () => {
  const replacementAuthBinding = { ...authBinding, id: 'mini-grant', clientId: 'mini-client', createdAt: createdAt + 10 };

  it('commits both fields together and certifies a duplicate using the original revision', async () => {
    const server = documentServer(turtle());
    const actor = client(server.request);
    const adoption = { ...input(), replacementAuthBinding };
    const first = await actor.store.attachTaskExecutionBinding(adoption, actor.context);
    expect(first).toMatchObject({ outcome: 'certified', certificate: { changed: true, authBinding: replacementAuthBinding } });
    expect(await actor.store.attachTaskExecutionBinding(adoption, actor.context))
      .toMatchObject({ outcome: 'certified', certificate: { changed: false, authBinding: replacementAuthBinding } });
    expect(server.writes).toHaveLength(1);
    expect(server.values(metadataIri, 'https://undefineds.co/ns#xpodExecutionDevice')).toEqual([deviceId]);
    expect(server.values(metadataIri, 'https://undefineds.co/ns#customKey')).toEqual(['keep this metadata field']);
    expect(server.values(`${documentUrl}#task_2/metadata-1`, 'https://undefineds.co/ns#customKey')).toEqual(['second task metadata']);
  });

  it('never commits a replacement grant for another owner', async () => {
    const server = documentServer(turtle());
    const actor = client(server.request);
    await expect(actor.store.attachTaskExecutionBinding({
      ...input(), replacementAuthBinding: { ...replacementAuthBinding, webId: 'https://other.example/#me' },
    }, actor.context)).rejects.toThrow('same owner');
    expect(server.writes).toHaveLength(0);
  });

  it('rechecks the legacy claim if it commits before the adoption PUT', async () => {
    const changed = documentServer(turtle());
    const legacy = client(changed.request);
    expect(await legacy.store.claimScheduledTaskOccurrence({
      taskId: 'index.ttl#task_1', schedule: 'interval', scheduledFor: readRevision + 3600,
      owner: { kind: 'legacy' },
    }, legacy.context)).toMatchObject({ status: 'claimed' });

    const concurrent = documentServer(turtle(), { raceBeforeWrite: changed.body });
    const device = client(concurrent.request);
    expect(await device.store.attachTaskExecutionBinding({ ...input(), replacementAuthBinding }, device.context))
      .toMatchObject({ outcome: 'refused', reason: 'occurrence-in-progress' });
    expect(concurrent.writes).toHaveLength(0);
    expect(concurrent.body).toBe(changed.body);
  });

  it('does not change the device or grant when the current due occurrence is already claimed', async () => {
    const server = documentServer(turtle());
    const actor = client(server.request);
    const scheduledFor = readRevision + 3600;
    expect(await actor.store.claimScheduledTaskOccurrence({
      taskId: 'index.ttl#task_1', schedule: 'interval', scheduledFor, owner: { kind: 'legacy' },
    }, actor.context)).toMatchObject({ status: 'claimed' });
    expect(await actor.store.attachTaskExecutionBinding({ ...input(), replacementAuthBinding }, actor.context))
      .toMatchObject({ outcome: 'refused', reason: 'occurrence-in-progress' });
    expect(server.writes).toHaveLength(1);
    expect(server.values(metadataIri, 'https://undefineds.co/ns#xpodExecutionDevice')).toEqual([]);
    expect(server.values(metadataIri, 'https://undefineds.co/ns#authBinding').map(value => JSON.parse(value))).toEqual([authBinding]);
  });
});
