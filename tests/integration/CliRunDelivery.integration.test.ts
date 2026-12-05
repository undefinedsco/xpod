import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, it } from 'vitest';
import { getAccessToken } from '@undefineds.co/xpod-client';
import { ApiServer } from '../../src/api/ApiServer';
import { SolidTokenAuthenticator } from '../../src/api/auth/SolidTokenAuthenticator';
import { PodChatKitStore } from '../../src/api/chatkit/pod-store';
import { registerLocalRunDeliveryRoute } from '../../src/api/handlers/LocalRunDeliveryHandler';
import { AuthMiddleware } from '../../src/api/middleware/AuthMiddleware';
import { LOCAL_RUN_DELIVERY_PATH } from '../../src/api/runs/LocalRunDelivery';
import { LocalRunDispatchStore } from '../../src/api/runs/LocalRunDispatchStore';
import { getSqliteRuntime } from '../../src/storage/SqliteRuntime';
import { XpodTestStack } from '../helpers/XpodTestStack';
import { loginWithClientCredentials, setupAccount } from './helpers/solidAccount';

function runCli(solidHome: string, args: string[], input?: object): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const child = spawn('bun', ['--no-env-file', path.resolve('src/cli/index.ts'), 'run', ...args, '--json'], {
      env: { ...process.env, SOLID_HOME: solidHome }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
    child.stderr.resume();
    child.stdin.on('error', reject);
    child.stdin.end(input === undefined ? undefined : JSON.stringify(input));
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('Run delivery CLI timed out')); }, 50_000);
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => {
      clearTimeout(timer);
      try {
        const result = JSON.parse(output);
        if (code !== 0 || !result.ok) throw new Error();
        resolve(result.data);
      } catch { reject(new Error(`Run delivery CLI returned an invalid result (exit ${code})`)); }
    });
  });
}

const nativeCommand = process.env.XPOD_QLEVER_LOCAL_RUNTIME_COMMAND;

it.skipIf(!nativeCommand)('retains an offline Run across CLI processes until the actual receiver returns its exact receipt', async () => {
  await mkdir('.test-data', { recursive: true });
  const root = await mkdtemp(path.resolve('.test-data/cli-run-delivery-'));
  const solidHome = path.join(root, 'origin');
  const authDir = path.join(solidHome, 'auth');
  const stack = new XpodTestStack();
  const sqlite = getSqliteRuntime();
  const targetDb = sqlite.openDatabase(path.join(root, 'target.sqlite'));
  const receiver = new ApiServer({
    host: '127.0.0.1', port: 0,
    authMiddleware: new AuthMiddleware({ authenticator: new SolidTokenAuthenticator() }),
  });
  try {
    await stack.start('local', {
      runtimeRoot: path.join(root, 'pod'), transport: 'port', apiOpen: false, logLevel: 'error',
      env: { XPOD_QLEVER_LOCAL_RUNTIME_COMMAND: nativeCommand },
    });
    const account = await setupAccount(stack.baseUrl, 'cli-run-origin');
    if (!account) throw new Error('A fixture account is required');
    await mkdir(authDir, { recursive: true, mode: 0o700 });
    await writeFile(path.join(authDir, 'credentials.json'), JSON.stringify({
      authType: 'client_credentials', url: account.issuer, webId: account.webId,
      secrets: { clientId: account.clientId, clientSecret: account.clientSecret },
    }), { mode: 0o600 });
    const scope = { webId: account.webId, podIri: account.podUrl, deviceId: 'fixture-target' };
    const target = new LocalRunDispatchStore(targetDb, scope);
    let online = false;
    let lost = true;
    const admissionModes: boolean[] = [];
    registerLocalRunDeliveryRoute(receiver, {
      podBaseUrlResolver: async (owner, requested) => owner === scope.webId && requested === scope.podIri ? scope.podIri : undefined,
      resolveDevice: async (authority, firstUse) => {
        admissionModes.push(firstUse);
        if (!online || authority.deviceId !== scope.deviceId) return undefined;
        return {
          accept: (dispatch, verified) => {
            const receipt = target.accept(dispatch, verified);
            if (!lost) return receipt;
            lost = false;
            throw new Error('Fixture interrupts the reply after commit');
          },
        };
      },
    });
    await receiver.start();
    const server = receiver.address();
    if (!server || typeof server === 'string') throw new Error('The execution device did not listen');

    const request = {
      requestId: 'cli-lost-reply', runId: 'chat/work/2026/11/25/runs.ttl#cli',
      targetDeviceId: scope.deviceId, body: 'Fixture input retained locally until receipt',
      projection: {
        thread: new URL('.data/chat/work/index.ttl#thread', scope.podIri).href,
        workspace: new URL('work/', scope.podIri).href,
        runner: 'pi:pi', createdAt: 99,
      },
    };
    const flags = ['--endpoint', `http://127.0.0.1:${server.port}`, '--device', scope.deviceId, '--pod', scope.podIri];
    await expect(runCli(solidHome, ['dispatch', ...flags], request)).resolves.toEqual({
      delivery: 'pending', requestId: request.requestId, runId: request.runId, targetDeviceId: scope.deviceId,
    });
    expect(target.receipt(request.requestId)).toBeUndefined();
    const session = await loginWithClientCredentials(account);
    const pod = new PodChatKitStore({});
    const context = await pod.createTrustedContext({ webId: scope.webId, podUrl: scope.podIri, fetch: session.fetch });
    const pending = await pod.loadRun(request.runId, context);
    expect(pending).toMatchObject({ status: 'queued', deliveryState: 'pending' });
    expect(pending.prompt).toBeUndefined();
    const document = new URL(`.data/${request.runId.split('#')[0]}`, scope.podIri);
    const persisted = await session.fetch(document, { headers: { Accept: 'text/turtle' } });
    expect(persisted.status).toBe(200);
    expect(await persisted.text()).not.toContain(request.body);

    const pendingEndpoint = new URL('/v1/runs/pending', scope.podIri);
    const bearer = await getAccessToken(account.clientId, account.clientSecret, account.issuer);
    if (!bearer) throw new Error('The fixture needs a reusable Solid access token');
    const endpoint = `http://127.0.0.1:${server.port}${LOCAL_RUN_DELIVERY_PATH}`;
    const postDispatch = (projection: object) => fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Xpod-Pod-Url': scope.podIri, Authorization: `Bearer ${bearer.accessToken}` },
      body: JSON.stringify({ ...request, projection }),
    });
    expect(admissionModes).toEqual([true]);
    const malformed = await postDispatch({ ...request.projection, createdAt: '99' });
    expect(malformed.status).toBe(409);
    await malformed.body?.cancel();
    expect(admissionModes).toEqual([true]);
    const followup = await postDispatch({ ...request.projection, continueFrom: 'chat/work/2026/11/25/runs.ttl#earlier' });
    expect(followup.status).toBe(503);
    await followup.body?.cancel();
    expect(admissionModes).toEqual([true, false]);
    const postProjection = (projection: object, podIri = scope.podIri) => fetch(pendingEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Xpod-Pod-Url': podIri, Authorization: `Bearer ${bearer.accessToken}` },
      body: JSON.stringify(projection), redirect: 'error',
    });
    const { body, ...retainedProjection } = request;
    const withBody = await postProjection({ ...retainedProjection, body });
    expect(withBody.status).toBe(400);
    await withBody.body?.cancel();
    const outsidePod = await postProjection({ ...retainedProjection, projection: { ...request.projection, workspace: 'https://elsewhere.invalid/' } });
    expect(outsidePod.status).toBe(400);
    await outsidePod.body?.cancel();
    const wrongPod = await postProjection(retainedProjection, new URL('/another-pod/', scope.podIri).href);
    expect(wrongPod.status).toBe(403);
    await wrongPod.body?.cancel();

    const dpop = await session.fetch(pendingEndpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Xpod-Pod-Url': scope.podIri },
      body: JSON.stringify(retainedProjection),
    });
    expect(dpop.status).toBe(403);
    await dpop.body?.cancel();

    const outbox = path.join(solidHome, 'run-outbox');
    const [originFile] = (await readdir(outbox)).filter(file => file.endsWith('.sqlite'));
    const originDb = sqlite.openDatabase(path.join(outbox, originFile));
    try {
      const origin = new LocalRunDispatchStore(originDb, { ...scope, deviceId: 'cli-origin' });
      expect(origin.pendingTo(scope.deviceId)).toEqual(request);
      online = true;
      await expect(runCli(solidHome, ['resume', ...flags])).resolves.toEqual({ pending: [scope.deviceId] });
      const accepted = target.receipt(request.requestId);
      expect(accepted).toBeDefined();
      expect(origin.pendingTo(scope.deviceId)).toEqual(request);
      await pod.initializeAcceptedRun(target, request.runId, scope, context);
      const late = await postProjection(retainedProjection);
      expect(late.status).toBe(204);
      const readback = await pod.createTrustedContext({ webId: scope.webId, podUrl: scope.podIri, fetch: session.fetch });
      expect(await pod.loadRun(request.runId, readback)).toMatchObject({ status: 'queued', deliveryState: 'accepted' });
      await expect(runCli(solidHome, ['resume', ...flags])).resolves.toEqual({ pending: [] });
      expect(origin.outgoingReceipt(request.requestId)).toEqual(accepted);
      expect(originDb.prepare('SELECT body FROM local_run_outgoing').get()).toEqual({ body: null });
      expect(target.nextAccepted()?.body).toBe(request.body);
    } finally { originDb.close(); }
  } finally {
    try { await receiver.stop(); } finally {
      targetDb.close();
      await stack.stop();
      await rm(root, { recursive: true, force: true });
    }
  }
}, 240_000);
