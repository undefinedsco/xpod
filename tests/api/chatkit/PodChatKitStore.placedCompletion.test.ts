import { describe, expect, it, vi } from 'vitest';
import { Parser } from 'n3';
import { drizzle } from '@undefineds.co/drizzle-solid';
import { evidenceResource } from '@undefineds.co/models';
import { PodChatKitStore } from '../../../src/api/chatkit/pod-store';
import type { StoreContext } from '../../../src/api/chatkit/store';
import type { RunFinishedEventData } from '../../../src/api/runs/RunExecutionBackend';
import { placedOnceWorkerInvocation, scheduledTaskOccurrenceIdentity } from '../../../src/api/runs/ScheduledLocalRun';
import { Run } from '../../../src/api/runs/schema';
import { Task } from '../../../src/api/tasks/schema';

const pod = 'https://pod.test/alice/';
const owner = `${pod}profile/card#me`;
const workspace = 'file:///work';
const deviceId = 'mini';
const createdAt = 1_790_000_000;
const taskId = 'index.ttl#task_child';
const taskIri = `${pod}.data/task/${taskId}`;
const thread = `${pod}.data/task/task_child/index.ttl#thread_child`;
const XSD = 'http://www.w3.org/2001/XMLSchema#';
const NS = 'https://undefineds.co/ns#';
const scope = { webId: owner, podIri: pod, deviceId, attemptId: 'attempt-1' };
const predicate = (field: string): string => Task.columns[field as keyof typeof Task.columns].options.predicate!;

interface Fixture {
  role?: string;
  roleIri?: string;
  parent?: string;
  parentIris?: readonly string[];
  runner?: string;
  taskDevice?: string;
  taskStatus?: string;
}

function taskTurtle({
  role = 'worker', roleIri, parent = 'index.ttl#task_parent', parentIris = [], runner = 'acp:dsh',
  taskDevice = deviceId, taskStatus = 'active',
}: Fixture) {
  const metadata = `${taskIri}/metadata-1`;
  const json = (value: unknown) => `${JSON.stringify(JSON.stringify(value))}^^<${XSD}json>`;
  const date = `"${new Date(createdAt * 1000).toISOString()}"^^<${XSD}dateTime>`;
  const parentTerms = [
    ...(parent ? [`<${NS}parentTaskId> "${parent}";`] : []),
    ...parentIris.map(parentIri => `<${NS}parentTaskId> <${parentIri}>;`),
  ];
  return `<${taskIri}> a <${Task.config.type}>;
    <${predicate('prompt')}> "Do the work"; <${predicate('instruction')}> "Do the work";
    <${predicate('workspace')}> <${workspace}>; <${predicate('status')}> "${taskStatus}";
    <${predicate('metadata')}> <${metadata}>; <${predicate('createdAt')}> ${date}; <${predicate('updatedAt')}> ${date}.
  <${metadata}> <${NS}authBinding> ${json({ id: 'grant', kind: 'solid-client-credentials', webId: owner, clientId: 'c', status: 'active', createdAt })};
    <${NS}xpod> ${json({ runner, triggerKind: 'once' })};
    <${NS}xpodExecutionDevice> "${taskDevice}";
    <${NS}agentRole> ${roleIri ? `<${roleIri}>` : `"${role}"`}; <${NS}agentId> "coder";
    ${parentTerms.join('\n    ')}
    <${NS}parentRunId> "task/parent/2026/10/01/runs.ttl#run_parent"; <${NS}notifyAgentId> "lead".`;
}

/** Conditional documents of one Pod. Absent documents are 404 until they are created. */
function podServer(initial: Record<string, string>) {
  const documents = new Map(Object.entries(initial).map(([url, body]) => [url, { body, version: 1 }]));
  const request = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = (input instanceof Request ? input.url : String(input)).split('#')[0];
    // Collection queries find no Thread: the completion must not depend on one.
    if (url.split('?')[0].endsWith('/-/sparql')) {
      return Response.json({ head: { vars: [] }, results: { bindings: [] } }, { headers: { 'content-type': 'application/sparql-results+json' } });
    }
    const current = documents.get(url);
    const method = init?.method ?? 'GET';
    if (method === 'PUT') {
      const expected = new Headers(init?.headers).get('if-match');
      if (current ? expected !== `"${current.version}"` : expected !== null) return new Response(null, { status: 412 });
      documents.set(url, { body: String(init?.body), version: (current?.version ?? 0) + 1 });
      return new Response(null, { status: 204 });
    }
    if (method !== 'GET' && method !== 'HEAD') throw new Error(`Unexpected mutation: ${method} ${url}`);
    if (!current) return new Response('', { status: 404 });
    return new Response(method === 'HEAD' ? null : current.body, { headers: { 'content-type': 'text/turtle', etag: `"${current.version}"` } });
  }) as typeof fetch;
  return {
    request,
    values: (subject: string, property: string) => [...documents].flatMap(([url, { body }]) => new Parser({ baseIRI: url }).parse(body))
      .filter(quad => quad.subject.value === subject && quad.predicate.value === property).map(quad => quad.object.value),
    subjectsOfType: (type: string) => [...documents].flatMap(([url, { body }]) => new Parser({ baseIRI: url }).parse(body))
      .filter(quad => quad.predicate.value.endsWith('#type') && quad.object.value === type).map(quad => quad.subject.value),
  };
}

async function accepted(fixture: Fixture = {}, onRunFinished = vi.fn<[RunFinishedEventData, StoreContext], Promise<void>>(async () => undefined)) {
  const occurrence = placedOnceWorkerInvocation({
    triggerKind: 'once', createdAt,
    metadata: { agentRole: fixture.role === 'superagent' ? 'superagent' : 'worker', parentTaskId: 'x', xpodExecutionDevice: deviceId },
  })!;
  const { runId } = scheduledTaskOccurrenceIdentity({ taskId, schedule: 'manual', invocationId: occurrence.id, scheduledFor: occurrence.at });
  const server = podServer({ [taskIri.split('#')[0]]: taskTurtle(fixture) });
  const open = () => {
    const db = drizzle({ fetch: server.request, info: { webId: owner, isLoggedIn: true } } as never,
      { podUrl: pod, schema: { run: Run, task: Task, evidence: evidenceResource } } as never);
    const context: StoreContext = {
      userId: owner, auth: { type: 'solid', webId: owner },
      _cachedDb: db, _cachedFetch: server.request, _cachedPodBaseUrl: pod,
    };
    return { store: new PodChatKitStore({ onRunFinished }), context };
  };
  const writer = open();
  await writer.store.initializeAcceptedRun({
    requireProjection: () => ({
      receipt: { requestId: 'request', runId, targetDeviceId: deviceId, attemptId: scope.attemptId },
      seed: { thread, workspace, runner: fixture.runner ?? 'acp:dsh', task: taskIri, createdAt },
    }),
    confirmProjectionInitialized: vi.fn(),
  }, runId, scope, writer.context);
  const project = (client: ReturnType<typeof open>, status: 'running' | 'completed' | 'failed' | 'cancelled', version: number) =>
    client.store.projectRunStatus({
      runId, status, version, updatedAt: createdAt + version,
      ...(status === 'running' ? {} : { completedAt: createdAt + version }),
    }, scope, client.context);
  return { server, writer, open, project, runId, onRunFinished };
}

describe('completion of a placed one-shot device Run', () => {
  it.each(['pi:pi', 'acp:dsh', 'acp:agy'])('completes the Task, records Evidence and emits one event for %s', async runner => {
    const { server, writer, project, runId, onRunFinished } = await accepted({ runner });
    await project(writer, 'running', 1);
    expect(onRunFinished).not.toHaveBeenCalled();
    await project(writer, 'completed', 2);

    expect(server.values(taskIri, predicate('status'))).toEqual(['completed']);
    const [evidence, ...others] = server.subjectsOfType(evidenceResource.config.type as string);
    expect(others).toEqual([]);
    expect(server.values(evidence, evidenceResource.columns.outcome.options.predicate!)).toEqual(['completed']);
    expect(onRunFinished).toHaveBeenCalledTimes(1);
    expect(onRunFinished.mock.calls[0][0]).toMatchObject({
      runId, taskId, status: 'completed', agentId: 'coder', notifyAgentId: 'lead', webId: owner, workspace,
      parentTaskId: 'index.ttl#task_parent', parentRunId: 'task/parent/2026/10/01/runs.ttl#run_parent', finishedAt: createdAt + 2,
    });
  });

  it.each([['failed', 1], ['cancelled', 0]] as const)('records a %s Run with its own outcome', async (status, evidence) => {
    const { server, writer, project, onRunFinished } = await accepted();
    await project(writer, status, 1);
    expect(server.values(taskIri, predicate('status'))).toEqual([status]);
    expect(server.subjectsOfType(evidenceResource.config.type as string)).toHaveLength(evidence);
    expect(onRunFinished).toHaveBeenCalledTimes(1);
    expect(onRunFinished.mock.calls[0][0].status).toBe(status);
  });

  it('leaves the projection unconfirmed when completion fails and repeats the same event after a restart', async () => {
    const { server, writer, open, project, onRunFinished } = await accepted();
    onRunFinished.mockRejectedValueOnce(new Error('Fixture device is busy'));
    await expect(project(writer, 'completed', 1)).rejects.toThrow('Fixture device is busy');
    await expect(project(open(), 'completed', 1)).resolves.toMatchObject({ version: 1 });
    expect(onRunFinished).toHaveBeenCalledTimes(2);
    expect(onRunFinished.mock.calls[1][0]).toEqual(onRunFinished.mock.calls[0][0]);
    expect(server.subjectsOfType(evidenceResource.config.type as string)).toHaveLength(1);
  });

  it('stops holding back other Runs when a completion can never be handled', async () => {
    const { writer, project, onRunFinished } = await accepted();
    onRunFinished.mockRejectedValue(new Error('Fixture device was removed'));
    const now = vi.spyOn(Date, 'now');
    try {
      const start = Date.now();
      for (let attempt = 0; attempt < 5; attempt++) {
        now.mockReturnValue(start + attempt * 2_000);
        await expect(project(writer, 'completed', 1)).rejects.toThrow('Fixture device was removed');
      }
      now.mockReturnValue(start + 11 * 60_000);
      await expect(project(writer, 'completed', 1)).resolves.toMatchObject({ version: 1 });
    } finally {
      now.mockRestore();
    }
  });

  it('completes a placed SuperAgent Task without Worker Evidence', async () => {
    const { server, writer, project, onRunFinished } = await accepted({ role: 'superagent', parent: '' });
    await project(writer, 'completed', 1);
    expect(server.values(taskIri, predicate('status'))).toEqual(['completed']);
    expect(server.subjectsOfType(evidenceResource.config.type as string)).toEqual([]);
    expect(onRunFinished).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['another device', { taskDevice: 'other' }, 'binding-mismatch'],
    ['a Worker without a parent', { parent: '' }, 'worker-without-parent'],
    ['an unknown role', { role: 'owner' }, 'unknown-agent-role'],
    ['a Worker whose agentRole is an IRI', { roleIri: `${NS}worker` }, 'ambiguous-task'],
    ['a Worker with two different parentTaskId IRIs', { parent: '', parentIris: ['index.ttl#task_parent', 'index.ttl#task_other'] }, 'ambiguous-task'],
    ['a Task that already ended differently', { taskStatus: 'cancelled' }, 'status-conflict'],
  ] as const)('neither completes nor reports a Run of %s, and logs why', async (_label, fixture, reason) => {
    const { server, writer, project, runId, onRunFinished } = await accepted(fixture);
    const logger = (writer.store as unknown as { logger: { warn: (m: string) => void; debug: (m: string) => void } }).logger;
    const warn = vi.spyOn(logger, 'warn');
    const debug = vi.spyOn(logger, 'debug');
    await project(writer, 'completed', 1);
    expect(server.values(taskIri, predicate('status'))).toEqual(['taskStatus' in fixture ? fixture.taskStatus : 'active']);
    expect(server.subjectsOfType(evidenceResource.config.type as string)).toEqual([]);
    expect(onRunFinished).not.toHaveBeenCalled();

    const skips = [...warn.mock.calls, ...debug.mock.calls].map(([line]) => line)
      .filter(line => line.startsWith('Placed Task finalization skipped:'));
    expect(skips).toHaveLength(1);
    expect(skips[0]).toContain(`taskId=${taskId} runId=${runId} deviceId=${deviceId}`);
    expect(skips[0]).toContain(`reason=${reason} `);
    // Identifiers only: the Task prompt never reaches the log.
    expect(skips[0]).not.toContain('Do the work');
  });

  it('logs nothing when a placed Task is finalized', async () => {
    const { writer, project } = await accepted();
    const logger = (writer.store as unknown as { logger: { warn: (m: string) => void; debug: (m: string) => void } }).logger;
    const warn = vi.spyOn(logger, 'warn');
    const debug = vi.spyOn(logger, 'debug');
    await project(writer, 'completed', 1);
    expect([...warn.mock.calls, ...debug.mock.calls].map(([line]) => line)
      .filter(line => line.startsWith('Placed Task finalization skipped:'))).toEqual([]);
  });

  it.each(['failed', 'completed'] as const)('finalizes a Worker whose parent is an IRI and emits one event for a %s Run', async status => {
    const parentIri = `${pod}.data/task/index.ttl#task_parent`;
    const { server, writer, project, runId, onRunFinished } = await accepted({ parent: '', parentIris: [parentIri] });
    await project(writer, status, 1);

    expect(server.values(taskIri, predicate('status'))).toEqual([status]);
    expect(onRunFinished).toHaveBeenCalledTimes(1);
    expect(onRunFinished.mock.calls[0][0]).toMatchObject({ runId, taskId, status, parentTaskId: parentIri });
  });
});
