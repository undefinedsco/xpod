import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { drizzle } from '@undefineds.co/drizzle-solid';
import { approvalResource, runResource, sessionResource } from '@undefineds.co/models';
import { expect, it, vi } from 'vitest';
import { PodChatKitStore } from '../../src/api/chatkit/pod-store';
import { updateConditionalResource } from '../../src/api/runs/ConditionalResourceDocument';
import { openLocalPiDevice } from '../../src/api/runs/openLocalPiDevice';
import { resolveDataResource } from '../../src/api/runs/store';
import { RUN_APPROVAL_DELIVERY_METADATA, readRunApprovalDeliveryMarker } from '../../src/shared/run-approval-delivery-marker';
import { XpodTestStack } from '../helpers/XpodTestStack';
import { loginWithClientCredentials, setupAccount } from './helpers/solidAccount';

const MODEL = 'fixture-native-approval-model';
const GATEWAY = 'http://127.0.0.1:3000/v1';
const PROJECTION = 'xpodRunProjection';
const REPLACEMENT = 'fixture-replacement-attempt';

type Outcome = 'approved' | 'rejected' | 'expired' | 'superseded';
interface AcceptedProjection {
  version: number;
  digest: string;
  deviceId: string;
  attemptId: string;
}

async function fixtureRoot(): Promise<string> {
  const parent = path.resolve('.test-data', 'pi-pod-approval-delivery');
  await mkdir(parent, { recursive: true });
  return mkdtemp(path.join(parent, 'pod-'));
}

async function podFixture(baseUrl: string) {
  const account = await setupAccount(baseUrl, 'pi-approval-delivery');
  if (!account) throw new Error('Could not create the approval fixture account');
  const session = await loginWithClientCredentials(account);
  const scope = { webId: account.webId, podIri: account.podUrl, deviceId: 'fixture-approval-device' };
  const pod = new PodChatKitStore({});
  const context = await pod.createTrustedContext({ webId: scope.webId, podUrl: scope.podIri, fetch: session.fetch });
  const database = () => drizzle({ info: { webId: scope.webId, isLoggedIn: true }, fetch: session.fetch },
    { podUrl: scope.podIri, schema: { approvalResource, runResource, sessionResource } });

  async function runMetadata(runId: string, replaceAttempt?: string) {
    const db = database();
    return updateConditionalResource({
      iri: resolveDataResource(scope.podIri, runId),
      fetch: session.fetch, columns: runResource.columns,
      serialize: values => db.insert(runResource).values({ id: runId, ...values }).toSPARQL().query,
      update: (_quads, readInline) => {
        const raw = readInline('metadata', PROJECTION);
        if (!raw) throw new Error('The fixture Run has no accepted projection');
        const projection = JSON.parse(raw) as AcceptedProjection;
        const delivery = readRunApprovalDeliveryMarker(readInline('metadata', RUN_APPROVAL_DELIVERY_METADATA));
        return {
          result: { projection, delivery },
          inline: replaceAttempt === undefined ? undefined : {
            column: 'metadata', key: PROJECTION, value: { ...projection, attemptId: replaceAttempt },
          },
        };
      },
    });
  }

  /**
   * Read the Session the persisted Approval actually references. This is a real
   * drizzle-solid readback of the Pod document, not the store's own return value.
   */
  async function readApprovalSession(approval: { session?: string | null }) {
    if (!approval.session?.startsWith(scope.podIri)) throw new Error('The fixture Approval has no Session in this Pod');
    const row = await database().findByIri(sessionResource, approval.session);
    if (!row) throw new Error('The referenced approval Session was not found in the Pod');
    return { iri: approval.session, row };
  }

  /** Count real Session resources on this Pod for one Thread, across all outcomes. */
  async function countThreadSessions(threadIri: string) {
    return (await database().select().from(sessionResource)).filter(row => row.thread === threadIri).length;
  }

  return { account, pod, context, scope, database, runMetadata, readApprovalSession, countThreadSessions };
}

function modelStream(delta: object, finishReason: 'stop' | 'tool_calls'): Response {
  const chunk = (value: object, finish_reason: string | null) =>
    `data: ${JSON.stringify({ id: 'approval-fixture', created: 1, model: MODEL, choices: [{ index: 0, delta: value, finish_reason }] })}\n\n`;
  return new Response(chunk(delta, null) + chunk({}, finishReason) + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } });
}

/**
 * Put a separate Bun writer on the same native storage. The parent can close
 * its socket and process independently of the local Pi lease and Pod.
 */
async function startForkedWriter(
  input: { account: NonNullable<Awaited<ReturnType<typeof setupAccount>>>; scope: Awaited<ReturnType<typeof podFixture>>['scope'];
    storageRoot: string; turn: object },
  gatewayFetch: typeof fetch,
) {
  const gateway = createServer(async (incoming, outgoing) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
      const request = new Request(new URL(incoming.url ?? '/', GATEWAY), {
        method: incoming.method, headers: incoming.headers as Record<string, string>,
        body: Buffer.concat(chunks).toString(),
      });
      const response = await gatewayFetch(request);
      outgoing.writeHead(response.status, Object.fromEntries(response.headers)).end(await response.text());
    } catch {
      outgoing.writeHead(500).end();
    }
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  const { port } = gateway.address() as AddressInfo;
  const child = spawn(process.env.BUN_BIN ?? 'bun', ['--no-env-file', 'tests/helpers/piDurableTakeoverOwner.ts'], {
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const exited = once(child, 'exit');
  let started = false;
  let markerBuffer = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    markerBuffer = (markerBuffer + chunk).slice(-1024);
    if (markerBuffer.includes('takeover-owner-started')) started = true;
  });
  child.stdin.on('error', () => undefined);
  child.stdin.end(JSON.stringify({
    credentials: input.account, scope: input.scope, storageRoot: input.storageRoot, turn: input.turn,
    gatewayUrl: `http://127.0.0.1:${port}`,
  }));
  return {
    async waitUntilStarted() {
      await vi.waitFor(() => {
        expect(child.exitCode).toBeNull();
        expect(started).toBe(true);
      }, { timeout: 10_000 });
    },
    async kill() {
      expect(child.kill('SIGKILL')).toBe(true);
      expect(await exited).toEqual([null, 'SIGKILL']);
    },
    async close() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited.catch(() => undefined);
      gateway.closeAllConnections();
      await new Promise<void>((resolve) => gateway.close(() => resolve()));
    },
  };
}

async function verifyDecision(
  { account, pod, context, scope, database, runMetadata, readApprovalSession, countThreadSessions }: Awaited<ReturnType<typeof podFixture>>,
  root: string,
  outcome: Outcome,
  terminateWriter = false,
): Promise<void> {
  const target = new URL(`work/${outcome}-target`, scope.podIri).href;
  const thread = new URL(`.data/chat/default/index.ttl#thread_${outcome}`, scope.podIri).href;
  const turn = {
    thread, workspace: new URL('work/', scope.podIri).href,
    runner: 'pi:pi', body: 'Request a fixture approval', clientRequestId: `fixture-${outcome}`,
  };
  const argumentsJson = JSON.stringify({ target, action: 'urn:fixture:approve', risk: 'low', description: 'Fixture operation' });
  const modelInputs: Array<Array<{ role: string; content: unknown }>> = [];
  // Capture the exact projection the device replays, so the retry below is the
  // same version/digest rather than a reconstruction.
  const projectRunStatus = pod.projectRunStatus.bind(pod);
  let lostTerminalReplies = 0;
  const projected = vi.spyOn(pod, 'projectRunStatus').mockImplementation(async (...args) => {
    const result = await projectRunStatus(...args);
    if (terminateWriter && args[0].status === 'completed' && lostTerminalReplies === 0) {
      lostTerminalReplies += 1;
      throw new Error('Fixture dropped the committed terminal projection reply');
    }
    return result;
  });
  const receipts: string[] = [];
  const reconciledAttempts: string[] = [];
  let dropReceipts = outcome === 'approved';
  let droppedReceipts = 0;

  const controlledFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    expect(request.headers.get('x-xpod-pod-url')).toBe(scope.podIri);
    const body = await request.json() as { model: string; messages: typeof modelInputs[number] };
    expect(body.model).toBe(MODEL);
    modelInputs.push(body.messages);
    if (modelInputs.length > 1) return modelStream({ content: 'Fixture continuation' }, 'stop');
    return modelStream({
      role: 'assistant', tool_calls: [{
        index: 0, id: 'fixture-approval-call', type: 'function',
        function: { name: 'request_approval', arguments: argumentsJson },
      }],
    }, 'tool_calls');
  };

  const openDevice = () => openLocalPiDevice({
    storageRoot: path.join(root, `pi-${outcome}`), scope,
    pod: {
      syncNextLocalRunProjection: pod.syncNextLocalRunProjection.bind(pod),
      isProjectedRunCancellationRequested: pod.isProjectedRunCancellationRequested.bind(pod),
      createRunApprovalSource(input, authorizedContext) {
        reconciledAttempts.push(input.scope.attemptId);
        const source = pod.createRunApprovalSource(input, authorizedContext);
        return {
          ...source,
          receipts: { async writeDeliveryReceipt(receipt, signal) {
            if (dropReceipts) {
              droppedReceipts += 1;
              throw new Error('Fixture lost the receipt before writing to the Pod');
            }
            await source.receipts.writeDeliveryReceipt(receipt, signal);
            receipts.push(receipt.status);
          } },
        };
      },
    },
    async resolvePodContext() { return context; },
    gateway: {
      canonicalBaseUrl: GATEWAY, runtimeBaseUrl: GATEWAY, modelIds: [MODEL], defaultModelId: MODEL,
      async resolveInvocation() { return { baseUrl: GATEWAY, apiKey: 'fixture-invocation' }; },
      fetch: controlledFetch,
    },
  }, () => import('../../src/api/runs/PiDurableDeviceModule'));

  const open = async () => {
    const installed = await openDevice();
    if (!installed) throw new Error('The fixture could not acquire the device writer');
    return installed;
  };
  let device: Awaited<ReturnType<typeof open>> | undefined;
  let forked: Awaited<ReturnType<typeof startForkedWriter>> | undefined;
  try {
    if (terminateWriter) {
      forked = await startForkedWriter({ account, scope, storageRoot: path.join(root, `pi-${outcome}`), turn }, controlledFetch);
      await forked.waitUntilStarted();
    } else {
      device = await open();
      device.device.startThread(turn, scope);
    }
    const pending = await vi.waitFor(async () => {
      await device?.device.syncProjection();
      await device?.device.reconcileApprovals();
      const approvals = (await database().select().from(approvalResource)).filter(row => row.target === target);
      expect(approvals).toHaveLength(1);
      expect(approvals[0]).toMatchObject({ status: 'pending', assignedTo: scope.webId });
      const runs = await pod.listRuns({ thread }, context);
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({ status: 'waiting_input' });
      // The waiting projection and the approval delivery marker settle in separate writes.
      const before = await runMetadata(runs[0].id);
      const oldAttempt = before.projection.attemptId;
      expect(before.delivery).toMatchObject({ deviceId: scope.deviceId, attemptId: oldAttempt, receipts: {} });
      expect(Object.values(before.delivery!.bindings)).toHaveLength(1);
      return { approval: approvals[0], runId: runs[0].id, before, oldAttempt };
    }, { timeout: 10_000 });
    const { before, oldAttempt } = pending;
    expect(modelInputs).toHaveLength(1);
    expect(receipts).toEqual([]);
    // The pending state must stay paused while a decision really is outstanding.
    const pendingSession = await readApprovalSession(pending.approval);
    expect(pendingSession.row).toMatchObject({ owner: scope.webId, status: 'paused' });

    if (forked) {
      const blocked = await openDevice();
      if (blocked) await blocked.close();
      expect(blocked).toBeUndefined();
      await forked.kill();
    } else {
      await device!.close();
      device = undefined;
    }
    const db = database();
    const approvalIri = db.resolveRowIri(approvalResource, pending.approval);
    if (outcome === 'expired') {
      await db.updateByIri(approvalResource, approvalIri, { expiresAt: new Date(Date.now() - 5_000) });
    } else {
      await db.updateByIri(approvalResource, approvalIri, {
        status: outcome === 'superseded' ? 'approved' : outcome,
        resolvedAt: new Date(), decisionBy: scope.webId,
      });
    }
    expect(modelInputs).toHaveLength(1);

    if (outcome === 'superseded') {
      await runMetadata(pending.runId, REPLACEMENT);
      const replaced = await runMetadata(pending.runId);
      expect(replaced.projection).toMatchObject({ deviceId: scope.deviceId, attemptId: REPLACEMENT });
      expect(replaced.delivery).toEqual(before.delivery);
      reconciledAttempts.length = 0;
      device = await open();
      await vi.waitFor(async () => {
        await device!.device.reconcileApprovals();
        expect(reconciledAttempts).toContain(oldAttempt);
      }, { timeout: 8_000 });
      await delay(120);
      await device.device.reconcileApprovals();
      expect(modelInputs).toHaveLength(1);
      expect(receipts).toEqual([]);
      expect((await runMetadata(pending.runId)).delivery).toEqual(before.delivery);
      await expect(pod.listRunApprovalDecisions(pending.runId, { ...scope, attemptId: oldAttempt }, context))
        .rejects.toThrow('bound to another execution attempt');
      expect(await pod.listRunApprovalDecisions(pending.runId, { ...scope, attemptId: REPLACEMENT }, context)).toEqual([]);
      // The replaced attempt cannot finalize a Session it no longer owns, and
      // no Session is created for the replacement attempt.
      expect((await readApprovalSession(pending.approval)).row.status).toBe('paused');
      expect(await countThreadSessions(thread)).toBe(1);
      return;
    }

    device = await open();
    await vi.waitFor(async () => {
      await device!.device.reconcileApprovals();
      expect(modelInputs).toHaveLength(2);
      expect(modelInputs[1].filter(message => message.role === 'tool')).toHaveLength(1);
      expect(JSON.stringify(modelInputs[1].find(message => message.role === 'tool')!.content)).toContain(`:${outcome}`);
      if (outcome === 'approved') expect(droppedReceipts).toBeGreaterThan(0);
    }, { timeout: 10_000 });
    if (outcome === 'approved') {
      expect((await runMetadata(pending.runId)).delivery?.receipts).toEqual({});
      await device.close();
      device = undefined;
      dropReceipts = false;
      device = await open();
    }

    const status = outcome === 'approved' ? 'duplicate' : 'delivered';
    await vi.waitFor(async () => {
      await device!.device.reconcileApprovals();
      const metadata = await runMetadata(pending.runId);
      expect(Object.values(metadata.delivery?.receipts ?? {})).toEqual([
        expect.objectContaining({ approval: approvalIri, status }),
      ]);
    }, { timeout: 10_000 });
    expect(receipts).toEqual([status]);
    expect(modelInputs).toHaveLength(2);

    // The admitted native terminal projection finalizes the one Session the
    // Approval already references. Nothing here asks for another Session.
    await vi.waitFor(async () => {
      await device!.device.syncProjection();
      const run = await database().findByIri(runResource, resolveDataResource(scope.podIri, pending.runId));
      expect(run?.status).toBe('completed');
      expect((await readApprovalSession(pending.approval)).row.status).toBe('completed');
    }, { timeout: 10_000 });
    // A decision stays as it was; an unanswered request is closed with its Run.
    expect((await pod.readTaskApproval(approvalIri, context))?.status).toBe(outcome);
    expect((await readApprovalSession(pending.approval)).iri).toBe(pendingSession.iri);
    expect(await countThreadSessions(thread)).toBe(1);
    if (terminateWriter) expect(lostTerminalReplies).toBe(1);

    // A failure between the Run and Session writes, replayed as the same
    // terminal version/digest, repairs the Session without rerunning the effect.
    const terminal = projected.mock.calls.map(([projection]) => projection)
      .find(projection => projection.runId === pending.runId && projection.status === 'completed');
    if (!terminal) throw new Error('The fixture never projected a terminal Run');
    await device.close();
    device = undefined;
    const paused = await database().updateByIri(sessionResource, pendingSession.iri, { status: 'paused' });
    expect(paused?.status).toBe('paused');
    const approvalRead = vi.spyOn(pod, 'readTaskApproval')
      .mockRejectedValueOnce(new Error('Fixture transient approval read failure'));
    try {
      await expect(pod.projectRunStatus(terminal, { ...scope, attemptId: oldAttempt }, context))
        .rejects.toThrow('Fixture transient approval read failure');
      expect(approvalRead).toHaveBeenCalledWith(approvalIri, context);
      expect((await readApprovalSession(pending.approval)).row.status).toBe('paused');
    } finally {
      approvalRead.mockRestore();
    }
    await pod.projectRunStatus(terminal, { ...scope, attemptId: oldAttempt }, context);
    expect((await readApprovalSession(pending.approval)).row.status).toBe('completed');
    expect(modelInputs).toHaveLength(2);
    expect(receipts).toEqual([status]);
    expect(await countThreadSessions(thread)).toBe(1);
  } finally {
    await forked?.close();
    await device?.close();
  }
}

async function verifyPodApprovalDelivery(baseUrl: string, root: string): Promise<void> {
  const fixture = await podFixture(baseUrl);
  for (const outcome of ['approved', 'rejected', 'expired', 'superseded'] as const) {
    await verifyDecision(fixture, root, outcome);
  }
}

it('reconciles approval decisions and receipts through an authenticated Local Pod', async () => {
  const root = await fixtureRoot();
  const stack = new XpodTestStack();
  try {
    await stack.start('local', {
      runtimeRoot: root, rdfIndexPath: path.join(root, 'index.sqlite'), transport: 'port', logLevel: 'warn',
    });
    await verifyPodApprovalDelivery(stack.baseUrl, root);
  } finally {
    try {
      await stack.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
}, 65_000);

it.runIf(process.platform !== 'win32')(
  'takes over a killed writer, resumes the same checkpoint and reconciles the Local Pod',
  async () => {
    const root = await fixtureRoot();
    const stack = new XpodTestStack();
    try {
      await stack.start('local', {
        runtimeRoot: root, rdfIndexPath: path.join(root, 'index.sqlite'), transport: 'port', logLevel: 'warn',
      });
      await verifyDecision(await podFixture(stack.baseUrl), root, 'approved', true);
    } finally {
      try {
        await stack.stop();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  },
  65_000,
);

const cloudPort = process.env.CLOUD_PORT;
it.runIf(Boolean(cloudPort) && process.env.XPOD_RUN_INTEGRATION_TESTS === 'true')(
  'reconciles approval decisions and receipts through an authenticated Cloud Pod',
  async () => {
    const root = await fixtureRoot();
    try {
      await verifyPodApprovalDelivery(`http://localhost:${cloudPort}/`, root);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  65_000,
);
