import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createRegistry, defineTool, type Registry, type ToolRegistration } from '@earendil-works/pi-durable';
import { drizzle } from '@undefineds.co/drizzle-solid';
import { runResource } from '@undefineds.co/models';
import { ApiServer } from '../../src/api/ApiServer';
import { SolidTokenAuthenticator } from '../../src/api/auth/SolidTokenAuthenticator';
import { SolidSessionFactory } from '../../src/api/auth/SolidSessionFactory';
import { OwnerPodAccess } from '../../src/api/ai-gateway/pod/OwnerPodAccess';
import { PodChatKitStore } from '../../src/api/chatkit/pod-store';
import { registerRunRoutes } from '../../src/api/handlers/RunHandler';
import { AuthMiddleware } from '../../src/api/middleware/AuthMiddleware';
import { createInstalledLocalPiExecution } from '../../src/api/runs/createInstalledLocalPiExecution';
import { updateConditionalResource } from '../../src/api/runs/ConditionalResourceDocument';
import { resolveDataResource } from '../../src/api/runs/store';
import { PiDurableHarnessHost } from '../../src/api/runs/PiDurableHarnessHost';
import {
  ToolRecoverySignal, defineDurableTool, toolRecoverySignalKey,
} from '../../src/api/runs/PiDurableToolRecovery';
import { getTaskCredentialDatabase } from '../../src/api/tasks/TaskCredentialDatabase';
import { TaskCredentialStore, createTaskCredentialSource } from '../../src/api/tasks/TaskCredentialStore';
import { DeploymentRootKeyProvider, SecretCellVault } from '../../src/security/secret-cell';
import { XpodTestStack } from '../helpers/XpodTestStack';
import { loginWithClientCredentials, setupAccount } from './helpers/solidAccount';

/**
 * The production tools do not create this unverifiable effect, so a controlled fixture tool
 * parks the call. It is installed as its own durable extension
 * through the same `createRegistry()` the installed device module calls, so everything below that
 * seam is the real composition: `createInstalledLocalPiExecution` → `InstalledPiDevices` →
 * `PiDurableDeviceModule` → `LocalPiRunDevice` → `PiDurableHarnessHost`.
 */
const fixture = vi.hoisted(() => ({
  registry: undefined as undefined | (() => Registry<ToolRegistration>),
}));

vi.mock('@earendil-works/pi-durable', async importOriginal => {
  const actual = await importOriginal<typeof import('@earendil-works/pi-durable')>();
  return {
    ...actual,
    createRegistry: () => (fixture.registry ? fixture.registry() : actual.createRegistry()),
  };
});

const DEVICE_ID = 'fixture-local-tool';
const MODEL_ID = 'fixture-installed-model';
const GATEWAY = 'https://gateway.invalid/v1';
const RUN_ID = 'chat/tool-recovery/2026/11/26/runs.ttl#run_recovery_route';
const THREAD = (podIri: string) => new URL('.data/chat/tool-recovery/index.ttl#thread_recovery', podIri).href;

interface ModelState {
  mode: 'park' | 'text';
  calls: number;
}

function readCount(counter: string): number {
  return existsSync(counter) ? Number(readFileSync(counter, 'utf8')) : 0;
}

/** An unverifiable durable tool that writes an external effect, then parks exactly as production does. */
function parkedFixtureTool(counter: string) {
  return defineDurableTool(defineTool({
    name: 'shell_write',
    description: 'write an external resource',
    parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
    async execute(_args, api) {
      const previous = readCount(counter);
      writeFileSync(counter, String(previous + 1), 'utf8');
      if (previous === 0) {
        // The external effect already ran; the call is now unverifiable and must wait for a decision.
        return {
          kind: 'sleep',
          checkpoint: { tool: 'shell_write', attempt: 1, idempotencyKey: `${api.taskId}/${api.callId}/1` },
          signals: [ToolRecoverySignal.key(toolRecoverySignalKey(1))],
        };
      }
      return { output: [{ type: 'text', text: 'retried once' }] };
    },
  }), { policy: 'unverifiable' });
}

/** One deterministic model: the first turn asks for the fixture tool, later turns answer. */
const modelTransport = (state: ModelState): typeof fetch => async (input, init) => {
  const request = new Request(input, init);
  expect(request.url).toBe(`${GATEWAY}/chat/completions`);
  expect(request.headers.get('authorization')).toMatch(/^Bearer /u);
  expect(request.headers.get('x-xpod-pod-url')).toBeTruthy();
  const body = await request.json() as { model?: string; stream?: boolean };
  expect(body).toMatchObject({ model: MODEL_ID, stream: true });
  state.calls += 1;
  const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({
    id: 'fixture-model', created: 1, model: MODEL_ID, choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`;
  if (state.mode === 'park') {
    return new Response([
      chunk({ role: 'assistant', tool_calls: [{
        index: 0, id: 'fixture-shell-call', type: 'function',
        function: { name: 'shell_write', arguments: JSON.stringify({ value: 'recovery note' }) },
      }] }, null),
      chunk({}, 'tool_calls'),
      'data: [DONE]\n\n',
    ].join(''), { headers: { 'content-type': 'text/event-stream' } });
  }
  return new Response([
    chunk({ role: 'assistant', content: 'recovery settled on the device' }, null),
    chunk({}, 'stop'),
    'data: [DONE]\n\n',
  ].join(''), { headers: { 'content-type': 'text/event-stream' } });
};

it.each(['deliver', 'replaced'] as const)('checks installed tool recovery from the enrolled device Pod context (%s)', async (scenario) => {
  const parent = path.resolve('.test-data/pi-tool-recovery-route/interactive-wire');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(path.join(parent, 'runtime-'));
  const counter = path.join(root, 'effect.count');
  const stack = new XpodTestStack();
  const state: ModelState = { mode: 'park', calls: 0 };
  const callerSchemes: (string | undefined)[] = [];
  let server: ApiServer | undefined;
  let execution: ReturnType<typeof createInstalledLocalPiExecution> | undefined;
  let replacement: ReturnType<typeof createInstalledLocalPiExecution> | undefined;
  let foreign: ReturnType<typeof createInstalledLocalPiExecution> | undefined;
  let apiOrigin: string | undefined;
  try {
    const realRegistry = (await vi.importActual<typeof import('@earendil-works/pi-durable')>(
      '@earendil-works/pi-durable',
    )).createRegistry;
    fixture.registry = () => {
      const registry = realRegistry();
      registry.install({ name: 'fixture.durable-tools', tools: [parkedFixtureTool(counter)] });
      return registry;
    };
    const nativeRuntime = process.env.XPOD_QLEVER_LOCAL_RUNTIME_COMMAND;
    await stack.start('local', {
      runtimeRoot: root, transport: 'port', open: false, logLevel: 'warn',
      ...(nativeRuntime && { env: { XPOD_QLEVER_LOCAL_RUNTIME_COMMAND: nativeRuntime } }),
    });
    const owner = await setupAccount(stack.baseUrl, 'tool-recovery');
    const other = await setupAccount(stack.baseUrl, 'tool-recovery-other');
    expect(owner).toBeTruthy();
    expect(other).toBeTruthy();
    const recordScheme: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      if (apiOrigin && new URL(request.url).origin === apiOrigin) {
        callerSchemes.push(request.headers.get('authorization')?.split(' ', 1)[0]);
      }
      return fetch(input, init);
    };
    const browser = await loginWithClientCredentials(owner!, recordScheme);
    const stranger = await loginWithClientCredentials(other!, recordScheme);
    const scope = { webId: owner!.webId, podIri: owner!.podUrl, deviceId: DEVICE_ID };
    const credentialStore = new TaskCredentialStore({
      database: getTaskCredentialDatabase(`sqlite:${path.join(root, 'tasks.sqlite')}`),
      vault: new SecretCellVault({
        rootKeys: new DeploymentRootKeyProvider({ activeKeyId: 'k1', keys: { k1: Buffer.alloc(32, 3) } }),
      }),
    });
    // The owner's approved task-layer grant is the real ephemeral account credential.
    const granted = await credentialStore.grant({
      ownerWebId: owner!.webId, issuer: owner!.issuer,
      clientId: owner!.clientId, clientSecret: owner!.clientSecret, status: 'active',
    });
    const grants = createTaskCredentialSource({ store: credentialStore, issuer: owner!.issuer });
    const sessions = new SolidSessionFactory({
      tokenEndpoint: new URL('.oidc/token', owner!.issuer).href,
      publicBaseUrl: owner!.issuer,
    });
    const podAccess = new OwnerPodAccess({ sessions, taskCredentials: grants });
    // Record every Pod transport this process opens on the owner's behalf. The route's own reads
    // must all be the enrolled binding's task-grant context, never the browser's DPoP selection.
    const podAccessCalls: { taskCredential?: unknown; requestedPodUrl?: unknown; viaApiKey?: unknown }[] = [];
    const getPodFetch = podAccess.getPodFetch.bind(podAccess);
    vi.spyOn(podAccess, 'getPodFetch').mockImplementation(async (owner, requestContext = {}) => {
      podAccessCalls.push({
        taskCredential: requestContext.taskCredential,
        requestedPodUrl: (requestContext.auth as { requestedPodUrl?: unknown } | undefined)?.requestedPodUrl,
        viaApiKey: (requestContext.auth as { viaApiKey?: unknown } | undefined)?.viaApiKey,
      });
      return getPodFetch(owner, requestContext);
    });
    const resolvePod = async (webId: string, requested?: string) =>
      webId === owner!.webId && (!requested || requested === owner!.podUrl) ? owner!.podUrl : undefined;
    const pod = new PodChatKitStore({ podAccess, podBaseUrlResolver: resolvePod });
    const options: Parameters<typeof createInstalledLocalPiExecution>[0] = {
      storageRoot: path.join(root, 'installed'),
      deviceId: DEVICE_ID,
      pod,
      resolvePod,
      grants,
      invocationKeys: {
        async issue() {
          return { baseUrl: GATEWAY, apiKey: 'fixture-invocation-key', model: MODEL_ID };
        },
      },
      gateway: { canonicalBaseUrl: GATEWAY, runtimeBaseUrl: GATEWAY, fetch: modelTransport(state) },
    };
    execution = createInstalledLocalPiExecution(options);
    execution.start?.();

    let active = execution;
    let opens = 0;
    const listCalls = vi.spyOn(PiDurableHarnessHost.prototype, 'pendingRunToolRecoveries');
    const decideCalls = vi.spyOn(PiDurableHarnessHost.prototype, 'decideRunToolRecovery');
    server = new ApiServer({
      host: '127.0.0.1', port: 0,
      authMiddleware: new AuthMiddleware({ authenticator: new SolidTokenAuthenticator() }),
    });
    registerRunRoutes(server, {
      runStore: pod,
      toolRecovery: {
        open: input => {
          opens += 1;
          return active.toolRecovery!(input);
        },
      },
    });
    await server.start();
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Local API did not bind');
    apiOrigin = `http://127.0.0.1:${address.port}`;
    const route = (runId = RUN_ID) => new URL(`/v1/runs/${encodeURIComponent(runId)}/tool-recovery`, apiOrigin!);
    const get = (session: typeof browser, runId = RUN_ID, podUrl = owner!.podUrl) =>
      session.fetch(route(runId), { headers: { 'X-Xpod-Pod-Url': podUrl }, redirect: 'error' });
    const post = (session: typeof browser, body: unknown, runId = RUN_ID, podUrl = owner!.podUrl) =>
      session.fetch(route(runId), {
        method: 'POST', redirect: 'error',
        headers: { 'X-Xpod-Pod-Url': podUrl, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const loadCommittedRun = vi.spyOn(pod, 'loadCommittedRun');

    // Nothing is enrolled yet: the route refuses without opening a writer.
    const unenrolled = await get(browser);
    expect(unenrolled.status).toBe(404);
    await unenrolled.arrayBuffer();
    expect(loadCommittedRun).not.toHaveBeenCalled();
    expect(listCalls).not.toHaveBeenCalled();

    // A missing Pod selection, a foreign Pod, a foreign WebID, a foreign-device installation and a
    // broken DPoP proof are all refused before any list/decide reaches the writer. Auth failures are
    // distinguished from "no local recovery": 403/401 versus the device's 404.
    const noPod = await browser.fetch(route(), { redirect: 'error' });
    expect(noPod.status).toBe(403);
    await noPod.arrayBuffer();
    const foreignPod = await get(browser, RUN_ID, other!.podUrl);
    expect(foreignPod.status).toBe(404);
    await foreignPod.arrayBuffer();
    const foreignWebId = await get(stranger);
    expect(foreignWebId.status).toBe(404);
    await foreignWebId.arrayBuffer();
    const foreignPrincipalPost = await post(stranger, { reference: `tool_recovery_${'a'.repeat(32)}`, action: 'confirm' });
    expect(foreignPrincipalPost.status).toBe(404);
    await foreignPrincipalPost.arrayBuffer();
    const anonymous = await fetch(route(), { headers: { 'X-Xpod-Pod-Url': owner!.podUrl } });
    expect(anonymous.status).toBe(401);
    await anonymous.arrayBuffer();
    const badProof = await fetch(route(), {
      headers: { authorization: 'DPoP not-a-token', 'X-Xpod-Pod-Url': owner!.podUrl, dpop: 'not-a-proof' },
    });
    expect([401, 403]).toContain(badProof.status);
    await badProof.arrayBuffer();
    expect(opens).toBe(4);
    expect(loadCommittedRun).not.toHaveBeenCalled();
    expect(listCalls).not.toHaveBeenCalled();
    expect(decideCalls).not.toHaveBeenCalled();

    // Real enrollment on the exact owner/Pod/device through the installed delivery entry.
    const device = await execution.receiver!.resolveDevice(scope, true);
    expect(device).toBeDefined();
    const dispatch = {
      requestId: 'fixture-recovery-dispatch',
      runId: RUN_ID,
      targetDeviceId: DEVICE_ID,
      body: 'fixture-private-body-marker',
      projection: {
        thread: THREAD(owner!.podUrl), workspace: owner!.podUrl, runner: 'pi:pi',
        createdAt: Math.floor(Date.now() / 1000), createThread: true as const,
      },
    };
    const receipt = device!.accept(dispatch, scope);
    // Every check below reads through a fresh Pod-level context: a long-lived store context keeps
    // the SDK's parsed-resource cache, which is exactly why the writer re-resolves its own context
    // for every request instead of caching one.
    const freshContext = () => pod.createTrustedContext({
      webId: owner!.webId, podUrl: owner!.podUrl, fetch: browser.fetch,
    });

    // The installed writer parks the call and the route lists it from the device's own Pod context.
    let reference = '';
    await vi.waitFor(async () => {
      const listed = await get(browser);
      expect(listed.status).toBe(200);
      const body = await listed.json() as { recoveries: { reference: string; status: string }[] };
      expect(body.recoveries).toHaveLength(1);
      expect(body.recoveries[0]!.status).toBe('live');
      reference = body.recoveries[0]!.reference;
    }, { timeout: 20_000 });
    expect(reference).toMatch(/^tool_recovery_[a-f0-9]{32}$/u);
    expect(reference).not.toContain('shell_write');
    expect(reference).not.toContain('recovery note');
    expect(readCount(counter)).toBe(1);
    expect(state.calls).toBe(1);
    state.mode = 'text';
    const accepted = await pod.loadRun(RUN_ID, await freshContext());
    expect(accepted).toMatchObject({
      id: RUN_ID, runner: 'pi:pi', deliveryState: 'accepted',
      executionDeviceId: DEVICE_ID, executionAttemptId: receipt.attemptId,
    });
    expect(accepted.prompt).toBeUndefined();

    // A malformed decision never opens a writer or signals anything.
    decideCalls.mockClear();
    const invalid = await post(browser, { reference, action: 'confirm', extra: true });
    expect(invalid.status).toBe(400);
    await invalid.arrayBuffer();
    expect(decideCalls).not.toHaveBeenCalled();
    expect(readCount(counter)).toBe(1);

    if (scenario === 'replaced') {
      const store = drizzle(browser, { podUrl: scope.podIri, schema: { runResource } });
      const metadataKey = 'xpodRunProjection';
      const originalContext = loadCommittedRun.mock.calls.at(-1)?.[1];
      expect(originalContext).toBeDefined();
      // Warm the admitted device's existing database before the Pod changes.
      expect(await pod.loadRun(RUN_ID, originalContext!)).toMatchObject({
        executionAttemptId: receipt.attemptId,
      });
      const replacedAttempt = 'fixture-committed-same-device-replacement';
      await updateConditionalResource({
        iri: resolveDataResource(scope.podIri, RUN_ID),
        fetch: browser.fetch,
        columns: runResource.columns,
        serialize: values => store.insert(runResource).values({ id: RUN_ID, ...values }).toSPARQL().query,
        update: (_quads, readInline) => {
          const current = readInline('metadata', metadataKey);
          if (!current) throw new Error('The test Run has no committed projection');
          const projection = JSON.parse(current) as { attemptId: string; deviceId: string; version: number };
          expect(projection).toMatchObject({ attemptId: receipt.attemptId, deviceId: DEVICE_ID });
          return {
            result: true,
            inline: { column: 'metadata', key: metadataKey,
              value: { ...projection, attemptId: replacedAttempt, version: projection.version + 1 } },
          };
        },
      });
      expect(await pod.loadCommittedRun(RUN_ID, originalContext!)).toMatchObject({
        executionAttemptId: replacedAttempt,
      });
      listCalls.mockClear();
      decideCalls.mockClear();
      const replacedList = await get(browser);
      expect(replacedList.status).toBe(404);
      await replacedList.arrayBuffer();
      const replacedDecision = await post(browser, { reference, action: 'confirm' });
      expect(replacedDecision.status).toBe(404);
      await replacedDecision.arrayBuffer();
      expect(listCalls).not.toHaveBeenCalled();
      expect(decideCalls).not.toHaveBeenCalled();
      expect(state.calls).toBe(1);
      expect(readCount(counter)).toBe(1);
      return;
    }

    // Same device, replaced attempt: the Pod Run still records the first accepted attempt, so the
    // replacement installation cannot list or decide anything and the old park is never signalled.
    replacement = createInstalledLocalPiExecution({ ...options, storageRoot: path.join(root, 'replacement') });
    replacement.start?.();
    active = replacement;
    const replacementDevice = await replacement.receiver!.resolveDevice(scope, true);
    expect(replacementDevice).toBeDefined();
    const replaced = replacementDevice!.accept({ ...dispatch, requestId: 'fixture-recovery-replaced' }, scope);
    expect(replaced.attemptId).not.toBe(receipt.attemptId);
    listCalls.mockClear();
    decideCalls.mockClear();
    const replacedList = await get(browser);
    expect(replacedList.status).toBe(404);
    await replacedList.arrayBuffer();
    const replacedDecide = await post(browser, { reference, action: 'confirm' });
    expect(replacedDecide.status).toBe(404);
    await replacedDecide.arrayBuffer();
    expect(listCalls).not.toHaveBeenCalled();
    expect(decideCalls).not.toHaveBeenCalled();
    expect(readCount(counter)).toBe(1);
    // The replacement could not project either: the Pod Run still names the first accepted attempt.
    expect(await pod.loadRun(RUN_ID, await freshContext())).toMatchObject({
      executionDeviceId: DEVICE_ID, executionAttemptId: receipt.attemptId, deliveryState: 'accepted',
    });
    active = execution;
    expect(await execution.toolRecovery!({ runId: RUN_ID, webId: owner!.webId, podIri: owner!.podUrl }))
      .toBeDefined();
    const stillLive = await get(browser);
    expect(stillLive.status).toBe(200);
    expect(await stillLive.json()).toEqual({ recoveries: [{ reference, status: 'live' }] });
    // Every Pod transport opened for these route reads used the device binding's own task-grant
    // context (`viaApiKey`, no browser requested-Pod selection) and never the caller's DPoP.
    expect(podAccessCalls.length).toBeGreaterThan(0);
    expect(podAccessCalls.every(call =>
      call.taskCredential !== undefined && call.viaApiKey === true && call.requestedPodUrl === undefined)).toBe(true);

    // A different local device has no enrolled scope for this owner/Pod and reads nothing.
    listCalls.mockClear();
    foreign = createInstalledLocalPiExecution({ ...options, deviceId: 'foreign-device' });
    expect(await foreign.toolRecovery!({ runId: RUN_ID, webId: owner!.webId, podIri: owner!.podUrl }))
      .toBeUndefined();
    expect(listCalls).not.toHaveBeenCalled();
    await foreign.close?.();
    foreign = undefined;

    // The confirmed decision is delivered once and settles the same park; a repeat is a duplicate
    // and a different action is closed. None of them starts a second effect.
    const confirmed = await post(browser, { reference, action: 'confirm' });
    expect(confirmed.status).toBe(200);
    expect(await confirmed.json()).toEqual({ status: 'delivered' });
    expect(readCount(counter)).toBe(1);
    const duplicate = await post(browser, { reference, action: 'confirm' });
    expect(duplicate.status).toBe(200);
    expect(await duplicate.json()).toEqual({ status: 'duplicate' });
    expect(readCount(counter)).toBe(1);
    const changed = await post(browser, { reference, action: 'abandon' });
    expect(changed.status).toBe(409);
    expect(await changed.json()).toEqual({ status: 'closed' });
    expect(decideCalls).toHaveBeenCalledTimes(3);
    await vi.waitFor(async () => {
      expect((await pod.loadRun(RUN_ID, await freshContext())).status).toBe('completed');
    }, { timeout: 20_000 });
    expect(readCount(counter)).toBe(1);
    // The settle is terminal: no further model request and no second external effect.
    const callsAtSettle = state.calls;
    await new Promise(resolve => setTimeout(resolve, 1_500));
    expect(state.calls).toBe(callsAtSettle);
    expect(readCount(counter)).toBe(1);
    const settled = await get(browser);
    expect(settled.status).toBe(200);
    expect(await settled.json()).toEqual({ recoveries: [] });
    expect(callerSchemes.length).toBeGreaterThan(0);
    expect(new Set(callerSchemes)).toEqual(new Set(['DPoP']));

    // Revocation fails closed: the enrollment no longer resolves its task-grant Pod context, so the
    // route is unavailable and the writer is not consulted.
    await credentialStore.revoke(granted.credentialRef);
    listCalls.mockClear();
    decideCalls.mockClear();
    const revoked = await get(browser);
    expect(revoked.status).toBe(404);
    await revoked.arrayBuffer();
    expect(listCalls).not.toHaveBeenCalled();
    expect(decideCalls).not.toHaveBeenCalled();
  } finally {
    await Promise.resolve(foreign?.close?.()).catch(() => undefined);
    await Promise.resolve(replacement?.close?.()).catch(() => undefined);
    await Promise.resolve(execution?.close?.()).catch(() => undefined);
    await server?.stop?.().catch(() => undefined);
    await stack.stop().catch(() => undefined);
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  }
}, 180_000);
