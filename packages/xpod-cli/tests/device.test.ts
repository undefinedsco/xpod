import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import type { StoredCredentials } from '@undefineds.co/xpod-client';
import {
  executeDeviceApprove,
  executeDeviceConcurrency,
  executeDeviceConnect,
  executeDeviceDisconnect,
  executeDeviceList,
  executeDeviceStatus,
} from '../src/commands/device';

const CLIENT_ID = 'cli-test-client-id';
const CLIENT_SECRET = 'SUPER_SECRET_CLIENT_VALUE_DO_NOT_LEAK';
const ACCESS_TOKEN = 'SUPER_SECRET_BEARER_TOKEN_DO_NOT_LEAK';
const NODE_TOKEN = 'SUPER_SECRET_NODE_TOKEN_DO_NOT_LEAK';
const API_KEY_WRAPPER = `sk-${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`, 'utf8').toString('base64')}`;
const WEB_ID = 'https://id.example.test/alice/profile/card#me';
const POD_IRI = 'https://pod.example.test/alice/';
const PAIRING_UUID = '11111111-2222-3333-4444-555555555555';
const PENDING_UUID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const DEVICE_ID = 'mac-mini-home';
const DEVICE_ORIGIN = 'https://mini.example.test';
const CORE_PATH = new URL('../src/core.ts', import.meta.url).pathname;

function assertNoSecrets(text: string): void {
  expect(text).not.toContain(CLIENT_SECRET);
  expect(text).not.toContain(ACCESS_TOKEN);
  expect(text).not.toContain(NODE_TOKEN);
  expect(text).not.toContain(API_KEY_WRAPPER);
  expect(text).not.toContain('Authorization');
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function sendJson(res: ServerResponse, status: number, body?: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(body === undefined ? undefined : JSON.stringify(body));
}

interface MockPairing {
  id: string;
  deviceId: string;
  label?: string;
  confirmed: boolean;
  origin?: string;
  expiresAt?: number;
  needsRepair?: boolean;
}

interface MockState {
  localReady: boolean;
  pairings: MockPairing[];
  candidates: Array<{ deviceId: string; label?: string }>;
  taskCredentials: Array<{ credentialRef: string; status: string; issuer: string; version: number; clientSecret?: string }>;
  receivedPairingBodies: unknown[];
  receivedTaskCredBodies: unknown[];
  approvedDeviceCodes: unknown[];
  confirmCalls: string[];
  deletedIds: string[];
  concurrency: {
    limit: number;
    defaultLimit: number;
    mode: 'auto' | 'custom';
    min: number;
    max: number;
    running: number;
    waitingInput: number;
    available: number;
  };
  receivedConcurrencyBodies: unknown[];
}

function createInitialState(): MockState {
  return {
    localReady: true,
    pairings: [
      {
        id: PAIRING_UUID,
        deviceId: 'macbook-pro',
        label: 'MacBook Pro',
        confirmed: true,
        origin: 'https://book.example.test',
      },
    ],
    candidates: [
      { deviceId: DEVICE_ID, label: 'Mac mini' },
    ],
    taskCredentials: [
      {
        credentialRef: 'taskcred_existing_1',
        status: 'pending',
        issuer: 'https://id.example.test/',
        version: 1,
        clientSecret: CLIENT_SECRET,
      },
    ],
    receivedPairingBodies: [],
    receivedTaskCredBodies: [],
    approvedDeviceCodes: [],
    confirmCalls: [],
    deletedIds: [],
    concurrency: {
      limit: 16,
      defaultLimit: 16,
      mode: 'auto',
      min: 1,
      max: 64,
      running: 2,
      waitingInput: 1,
      available: 14,
    },
    receivedConcurrencyBodies: [],
  };
}

function runSubprocess(args: string[], solidHome?: string) {
  return spawnSync('bun', ['-e', `
    import { runCli } from ${JSON.stringify(CORE_PATH)};
    await runCli(${JSON.stringify(args)});
  `], {
    encoding: 'utf8',
    timeout: 10_000,
    env: {
      ...process.env,
      ...(solidHome ? { SOLID_HOME: solidHome } : {}),
    },
  });
}

function runSubprocessAsync(args: string[], solidHome?: string): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('bun', ['-e', `
      import { runCli } from ${JSON.stringify(CORE_PATH)};
      await runCli(${JSON.stringify(args)});
    `], {
      env: {
        ...process.env,
        ...(solidHome ? { SOLID_HOME: solidHome } : {}),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Subprocess timed out: ${args.join(' ')}`));
    }, 10_000);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ status: code, stdout, stderr });
    });
  });
}

describe('xpod device CLI commands', () => {
  let server: Server;
  let baseUrl = '';
  let state: MockState;
  let tmpHome = '';
  let storedCreds: StoredCredentials;

  beforeEach(async () => {
    state = createInitialState();
    tmpHome = mkdtempSync(path.join(os.tmpdir(), 'xpod-device-cli-'));
    mkdirSync(path.join(tmpHome, 'auth'), { recursive: true });

    server = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');

      if (url.pathname === '/.well-known/openid-configuration') {
        sendJson(res, 200, { token_endpoint: `${baseUrl}/token` });
        return;
      }
      if (url.pathname === '/token' && req.method === 'POST') {
        sendJson(res, 200, { access_token: ACCESS_TOKEN, expires_in: 3600 });
        return;
      }
      if (url.pathname === '/service/status') {
        sendJson(res, state.localReady ? 200 : 503, [
          { name: 'css', status: state.localReady ? 'running' : 'starting', pid: 101, uptime: 5000, restartCount: 0 },
          { name: 'api', status: state.localReady ? 'running' : 'stopped', pid: 102, uptime: 5000, restartCount: 0 },
        ]);
        return;
      }

      if (url.pathname === '/api/tasks/execution') {
        if (req.headers.authorization !== `Bearer ${ACCESS_TOKEN}` || req.headers['x-xpod-pod-url'] !== POD_IRI) {
          sendJson(res, 403, { error: 'Select the exact Pod for this device' });
          return;
        }
        sendJson(res, 200, {
          execution: {
            deviceId: DEVICE_ID,
            piWorkspace: POD_IRI,
            continuesPi: true,
            acceptsManagedSchedules: true,
            executors: [
              { runner: 'acp:agy', label: 'AGY', selectable: true },
              { runner: 'acp:claude', label: 'Claude Code', selectable: true },
            ],
            workspaces: [{ runner: 'acp:agy', workspace: `${POD_IRI}repo/` }],
            concurrency: state.concurrency,
          },
        });
        return;
      }

      if (url.pathname === '/api/tasks/execution/concurrency' && req.method === 'PATCH') {
        if (req.headers.authorization !== `Bearer ${ACCESS_TOKEN}` || req.headers['x-xpod-pod-url'] !== POD_IRI) {
          sendJson(res, 403, { error: 'Select the exact Pod for this device' });
          return;
        }
        const parsed = JSON.parse(await readBody(req)) as { maxConcurrentRuns: number | null };
        state.receivedConcurrencyBodies.push(parsed);
        if (parsed.maxConcurrentRuns === null) {
          state.concurrency = {
            ...state.concurrency,
            mode: 'auto',
            limit: state.concurrency.defaultLimit,
            available: Math.max(0, state.concurrency.defaultLimit - state.concurrency.running),
          };
        } else if (
          typeof parsed.maxConcurrentRuns === 'number' &&
          Number.isInteger(parsed.maxConcurrentRuns) &&
          parsed.maxConcurrentRuns >= 1 &&
          parsed.maxConcurrentRuns <= 64
        ) {
          state.concurrency = {
            ...state.concurrency,
            mode: 'custom',
            limit: parsed.maxConcurrentRuns,
            available: Math.max(0, parsed.maxConcurrentRuns - state.concurrency.running),
          };
        } else {
          sendJson(res, 400, { error: 'Invalid maxConcurrentRuns' });
          return;
        }
        sendJson(res, 200, { concurrency: state.concurrency });
        return;
      }

      if (url.pathname === '/api/ai/task-credentials' && req.method === 'GET') {
        if (req.headers.authorization !== `Bearer ${ACCESS_TOKEN}`) {
          sendJson(res, 401, { error: 'Authentication required' });
          return;
        }
        sendJson(res, 200, {
          data: state.taskCredentials.map((item) => ({
            credentialRef: item.credentialRef,
            status: item.status,
            issuer: item.issuer,
            version: item.version,
          })),
        });
        return;
      }

      if (url.pathname === '/api/ai/task-credentials' && req.method === 'POST') {
        if (req.headers.authorization !== `Bearer ${ACCESS_TOKEN}`) {
          sendJson(res, 401, { error: 'Authentication required' });
          return;
        }
        const parsed = JSON.parse(await readBody(req)) as { apiKey?: string };
        state.receivedTaskCredBodies.push(parsed);
        if (parsed.apiKey !== API_KEY_WRAPPER) {
          sendJson(res, 400, { error: 'Invalid credential wrapper' });
          return;
        }
        const created = {
          credentialRef: 'taskcred_created_1',
          status: 'active',
          issuer: baseUrl,
          version: 1,
        };
        state.taskCredentials.push(created);
        sendJson(res, 201, { credential: created });
        return;
      }

      const activateMatch = /^\/api\/ai\/task-credentials\/([^/]+)\/activate$/u.exec(url.pathname);
      if (activateMatch && req.method === 'POST') {
        const match = state.taskCredentials.find((item) => item.credentialRef === decodeURIComponent(activateMatch[1]!));
        if (!match) {
          sendJson(res, 404, { error: 'task_credential_not_found' });
          return;
        }
        match.status = 'active';
        sendJson(res, 200, { credential: { credentialRef: match.credentialRef, status: match.status, version: match.version } });
        return;
      }

      if (url.pathname === '/v1/runs/device-pairings' && req.method === 'GET') {
        if (req.headers.authorization !== `Bearer ${ACCESS_TOKEN}` || req.headers['x-xpod-pod-url'] !== POD_IRI) {
          sendJson(res, 403, { error: 'Select an owned Pod with a Solid session' });
          return;
        }
        sendJson(res, 200, {
          pairings: state.pairings,
          candidates: state.candidates.filter((c) => !state.pairings.some((p) => p.deviceId === c.deviceId)),
        });
        return;
      }

      if (url.pathname === '/v1/runs/device-pairings' && req.method === 'POST') {
        if (req.headers.authorization !== `Bearer ${ACCESS_TOKEN}` || req.headers['x-xpod-pod-url'] !== POD_IRI) {
          sendJson(res, 403, { error: 'Select an owned Pod with a Solid session' });
          return;
        }
        const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
        state.receivedPairingBodies.push(body);
        if (Object.keys(body).length !== 1 || typeof body.deviceId !== 'string') {
          sendJson(res, 400, { error: 'Select a registered device' });
          return;
        }
        const existing = state.pairings.find((p) => p.deviceId === body.deviceId);
        if (existing) {
          sendJson(res, 200, { pairing: existing });
          return;
        }
        if (!state.candidates.some((c) => c.deviceId === body.deviceId)) {
          sendJson(res, 403, { error: 'No authorized route to this device' });
          return;
        }
        const created: MockPairing = {
          id: PENDING_UUID,
          deviceId: body.deviceId,
          label: 'Mac mini',
          confirmed: false,
          expiresAt: Date.now() + 600_000,
        };
        state.pairings.push(created);
        sendJson(res, 200, { pairing: created });
        return;
      }

      const deletePairingMatch = /^\/v1\/runs\/device-pairings\/([^/]+)$/u.exec(url.pathname);
      if (deletePairingMatch && req.method === 'DELETE') {
        if (req.headers.authorization !== `Bearer ${ACCESS_TOKEN}` || req.headers['x-xpod-pod-url'] !== POD_IRI) {
          sendJson(res, 403, { error: 'Select an owned Pod with a Solid session' });
          return;
        }
        const id = decodeURIComponent(deletePairingMatch[1]!);
        state.deletedIds.push(id);
        state.pairings = state.pairings.filter((p) => p.id !== id);
        sendJson(res, 204);
        return;
      }

      const confirmMatch = /^\/v1\/runs\/device-pairing-requests\/([^/]+)\/confirm$/u.exec(url.pathname);
      if (confirmMatch && req.method === 'POST') {
        if (req.headers.authorization !== `XpodNode ${DEVICE_ID}:${NODE_TOKEN}`) {
          sendJson(res, 401, { error: 'Registered device authentication is required' });
          return;
        }
        const id = decodeURIComponent(confirmMatch[1]!);
        const pair = state.pairings.find((p) => p.id === id && p.deviceId === DEVICE_ID);
        if (!pair) {
          sendJson(res, 404, { error: 'No active pairing request' });
          return;
        }
        pair.confirmed = true;
        pair.origin = DEVICE_ORIGIN;
        delete pair.expiresAt;
        state.confirmCalls.push(id);
        sendJson(res, 204);
        return;
      }

      if (url.pathname === '/v1/auth/device/info' && req.method === 'GET') {
        if (url.searchParams.get('user_code') !== 'ABCD-2345') {
          sendJson(res, 404, { error: 'Device code not found or expired.' });
          return;
        }
        sendJson(res, 200, {
          userCode: 'ABCD-2345',
          deviceName: 'Headless Mini',
          deviceRole: 'workstation',
          status: 'pending',
        });
        return;
      }

      if (url.pathname === '/v1/auth/device/approve' && req.method === 'POST') {
        const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
        state.approvedDeviceCodes.push(body);
        sendJson(res, 200, { ok: true });
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing mock server address');
    baseUrl = `http://127.0.0.1:${address.port}`;

    storedCreds = {
      url: `${baseUrl}/`,
      webId: WEB_ID,
      podUrl: POD_IRI,
      authType: 'client_credentials',
      secrets: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET },
    };
    writeFileSync(path.join(tmpHome, 'auth', 'credentials.json'), JSON.stringify(storedCreds), 'utf8');
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(tmpHome, { recursive: true, force: true });
  });

  for (const args of [
    ['device', '--help'],
    ['device', 'status', '--help'],
    ['device', 'list', '--help'],
    ['device', 'connect', '--help'],
    ['device', 'approve', '--help'],
    ['device', 'disconnect', '--help'],
    ['device', 'concurrency', '--help'],
  ]) {
    it(`renders help for ${args.join(' ')}`, () => {
      const result = runSubprocess(args);
      expect(result.status).toBe(0);
      expect(result.stderr).not.toContain('Error:');
      expect(result.stdout).toContain('device');
    });
  }

  it('reports healthy local gateway, execution catalogue, non-secret task credentials, and cloud pairings', async () => {
    const result = await executeDeviceStatus({
      url: baseUrl,
      cloud: baseUrl,
      podUrl: POD_IRI,
      loadCredentialsImpl: () => storedCreds,
      getStoredAuthStatusImpl: () => ({
        authenticated: true,
        authType: 'client_credentials',
        baseUrl: `${baseUrl}/`,
        webId: WEB_ID,
        podRoot: POD_IRI,
      }),
      requireAuthContextImpl: async () => ({
        baseUrl: `${baseUrl}/`,
        webId: WEB_ID,
        podRoot: POD_IRI,
        baseIri: POD_IRI,
        accessToken: ACCESS_TOKEN,
        credentials: storedCreds,
      }),
    });

    expect(result.local.reachable).toBe(true);
    expect(result.local.ready).toBe(true);
    expect(result.execution?.deviceId).toBe(DEVICE_ID);
    expect(result.execution?.executors.map((e) => e.runner)).toEqual(['acp:agy', 'acp:claude']);
    expect(result.execution?.concurrency).toEqual(state.concurrency);
    expect(result.taskCredentials).toEqual([
      {
        credentialRef: 'taskcred_existing_1',
        status: 'pending',
        issuer: 'https://id.example.test/',
        version: 1,
      },
    ]);
    expect(result.cloud?.pairings[0]?.deviceId).toBe('macbook-pro');
    expect(result.cloud?.candidates[0]?.deviceId).toBe(DEVICE_ID);
    assertNoSecrets(JSON.stringify(result));
  });

  it('handles offline local gateway gracefully in device status', async () => {
    const offlinePort = 1;
    const result = await executeDeviceStatus({
      url: `http://127.0.0.1:${offlinePort}`,
      cloud: baseUrl,
      podUrl: POD_IRI,
      loadCredentialsImpl: () => storedCreds,
      getStoredAuthStatusImpl: () => ({
        authenticated: true,
        authType: 'client_credentials',
        baseUrl: `${baseUrl}/`,
        webId: WEB_ID,
        podRoot: POD_IRI,
      }),
      requireAuthContextImpl: async () => ({
        baseUrl: `${baseUrl}/`,
        webId: WEB_ID,
        podRoot: POD_IRI,
        baseIri: POD_IRI,
        accessToken: ACCESS_TOKEN,
        credentials: storedCreds,
      }),
    });

    expect(result.local.reachable).toBe(false);
    expect(result.local.ready).toBe(false);
    expect(result.execution).toBeUndefined();
    expect(result.cloud?.reachable).toBe(true);
    assertNoSecrets(JSON.stringify(result));
  });

  it('lists devices in table and JSON envelope and fails cleanly when unauthenticated', async () => {
    const emptyHome = mkdtempSync(path.join(os.tmpdir(), 'xpod-device-empty-'));
    try {
      const unauth = await runSubprocessAsync(['device', 'list', '--url', baseUrl, '--json'], emptyHome);
      expect(unauth.status).toBe(2);
      expect(unauth.stdout).toContain('xpod login --device');
      expect(unauth.stdout).toContain('auth_required');
    } finally {
      rmSync(emptyHome, { recursive: true, force: true });
    }

    const jsonRes = await runSubprocessAsync(['device', 'list', '--url', baseUrl, '--pod-url', POD_IRI, '--json'], tmpHome);
    expect(jsonRes.status).toBe(0);
    assertNoSecrets(jsonRes.stdout);
    assertNoSecrets(jsonRes.stderr);
    const envelope = JSON.parse(jsonRes.stdout);
    expect(envelope.ok).toBe(true);
    expect(envelope.code).toBe('device_list');
    expect(envelope.data.devices.map((d: { deviceId: string }) => d.deviceId)).toEqual([DEVICE_ID, 'macbook-pro']);

    const tableRes = await runSubprocessAsync(['device', 'list', '--url', baseUrl, '--pod-url', POD_IRI], tmpHome);
    expect(tableRes.status).toBe(0);
    expect(tableRes.stdout).toContain('DEVICE ID');
    expect(tableRes.stdout).toContain('macbook-pro');
    expect(tableRes.stdout).toContain('confirmed');
    assertNoSecrets(tableRes.stdout);
    assertNoSecrets(tableRes.stderr);
  });

  it('runs connect -> approve (owner check + XpodNode confirm) -> disconnect lifecycle without leaking secrets', async () => {
    const deps = {
      loadCredentialsImpl: () => storedCreds,
      requireAuthContextImpl: async () => ({
        baseUrl: `${baseUrl}/`,
        webId: WEB_ID,
        podRoot: POD_IRI,
        baseIri: POD_IRI,
        accessToken: ACCESS_TOKEN,
        credentials: storedCreds,
      }),
    };

    // 1. Connect discovers local deviceId, sends exact single-key { deviceId }, activates pending TaskCredential.
    const connected = await executeDeviceConnect({
      ...deps,
      cloud: baseUrl,
      local: baseUrl,
      podUrl: POD_IRI,
      role: 'workstation',
      label: 'Home Mini',
      activateGrant: true,
    });
    expect(state.receivedPairingBodies).toEqual([{ deviceId: DEVICE_ID }]);
    expect(connected.status).toBe('pending_confirmation');
    expect(connected.pairing?.id).toBe(PENDING_UUID);
    expect(connected.taskCredential).toEqual({
      action: 'activated',
      credentialRef: 'taskcred_existing_1',
      status: 'active',
    });
    expect(connected.nextStep).toContain(PENDING_UUID);
    assertNoSecrets(JSON.stringify(connected));

    // 2. Owner-side UUID approve reports awaiting_device_confirmation (never bypasses XpodNode auth).
    const awaiting = await executeDeviceApprove({
      ...deps,
      target: PENDING_UUID,
      url: baseUrl,
      podUrl: POD_IRI,
    });
    expect(awaiting.action).toBe('awaiting_device_confirmation');
    expect(awaiting.confirmed).toBe(false);
    assertNoSecrets(JSON.stringify(awaiting));

    // 3. Device-side XpodNode confirmation succeeds with 204.
    const confirmed = await executeDeviceApprove({
      ...deps,
      target: PENDING_UUID,
      url: baseUrl,
      deviceId: DEVICE_ID,
      nodeToken: NODE_TOKEN,
    });
    expect(confirmed.action).toBe('confirmed');
    expect(confirmed.confirmed).toBe(true);
    expect(state.confirmCalls).toEqual([PENDING_UUID]);
    assertNoSecrets(JSON.stringify(confirmed));

    // 4. Subsequent connect is idempotent and sees confirmed pairing.
    const alreadyConnected = await executeDeviceConnect({
      ...deps,
      cloud: baseUrl,
      local: baseUrl,
      podUrl: POD_IRI,
    });
    expect(alreadyConnected.status).toBe('connected');
    expect(alreadyConnected.pairing?.origin).toBe(DEVICE_ORIGIN);

    // 5. Disconnect by deviceId revokes the matching pairing.
    const disconnected = await executeDeviceDisconnect({
      ...deps,
      target: DEVICE_ID,
      url: baseUrl,
      podUrl: POD_IRI,
    });
    expect(disconnected.removedPairingIds).toEqual([PENDING_UUID]);
    expect(state.deletedIds).toEqual([PENDING_UUID]);
    assertNoSecrets(JSON.stringify(disconnected));
  });

  it('creates a TaskCredential grant when none exist, skips for observer role, and supports --wait', async () => {
    state.taskCredentials = [];
    const deps = {
      loadCredentialsImpl: () => storedCreds,
      requireAuthContextImpl: async () => ({
        baseUrl: `${baseUrl}/`,
        webId: WEB_ID,
        podRoot: POD_IRI,
        baseIri: POD_IRI,
        accessToken: ACCESS_TOKEN,
        credentials: storedCreds,
      }),
    };

    const observerResult = await executeDeviceConnect({
      ...deps,
      cloud: baseUrl,
      local: baseUrl,
      podUrl: POD_IRI,
      role: 'observer',
      activateGrant: true,
    });
    expect(observerResult.taskCredential?.action).toBe('skipped');
    expect(state.receivedTaskCredBodies).toHaveLength(0);

    // Simulate the device confirming during the first wait poll.
    const waited = await executeDeviceConnect({
      ...deps,
      cloud: baseUrl,
      local: baseUrl,
      podUrl: POD_IRI,
      role: 'workstation',
      activateGrant: true,
      wait: true,
      waitIntervalMs: 10,
      waitTimeoutMs: 5_000,
      sleepImpl: async () => {
        const pair = state.pairings.find((p) => p.id === PENDING_UUID);
        if (pair) {
          pair.confirmed = true;
          pair.origin = DEVICE_ORIGIN;
        }
      },
    });
    expect(waited.status).toBe('connected');
    expect(waited.taskCredential?.action).toBe('created');
    expect(state.receivedTaskCredBodies).toEqual([{ apiKey: API_KEY_WRAPPER }]);
    assertNoSecrets(JSON.stringify(waited));
  });

  it('approves a pending device login user code using a cached account session without leaking secrets', async () => {
    const approved = await executeDeviceApprove({
      target: 'abcd2345',
      url: baseUrl,
      podUrl: POD_IRI,
      loadCredentialsImpl: () => storedCreds,
      accountSessionStoreImpl: {
        load: () => ({ token: 'ACCOUNT_TOKEN_SECRET', email: 'alice@example.test' }),
      },
      getAccountDataImpl: async () => ({
        ok: true,
        value: {
          webIds: { [WEB_ID]: true },
          pods: { [POD_IRI]: 'alice' },
          controls: { clientCredentials: `${baseUrl}/creds` },
        },
      }) as never,
      createAccountClientCredentialsImpl: async () => ({
        ok: true,
        value: { id: 'minted-id', secret: CLIENT_SECRET },
      }) as never,
    });

    expect(approved.action).toBe('device_code_approved');
    expect(approved.userCode).toBe('ABCD-2345');
    expect(state.approvedDeviceCodes).toEqual([
      {
        userCode: 'ABCD-2345',
        webId: WEB_ID,
        podUrl: POD_IRI,
        clientId: 'minted-id',
        clientSecret: CLIENT_SECRET,
      },
    ]);
    assertNoSecrets(JSON.stringify(approved));
  });

  it('verifies CLI list returns clean output when executed via subprocess after disconnect alias', async () => {
    const res = await runSubprocessAsync(['device', 'unpair', PAIRING_UUID, '--url', baseUrl, '--pod-url', POD_IRI, '--json'], tmpHome);
    expect(res.status).toBe(0);
    assertNoSecrets(res.stdout);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.ok).toBe(true);
    expect(parsed.data.removedPairingIds).toEqual([PAIRING_UUID]);
    expect(state.deletedIds).toEqual([PAIRING_UUID]);
  });

  it('does not leak secrets returned by executeDeviceList error paths', async () => {
    const badResult = await executeDeviceList({
      url: baseUrl,
      podUrl: POD_IRI,
      loadCredentialsImpl: () => storedCreds,
      requireAuthContextImpl: async () => ({
        baseUrl: `${baseUrl}/`,
        webId: WEB_ID,
        podRoot: POD_IRI,
        baseIri: POD_IRI,
        accessToken: 'wrong-token',
        credentials: storedCreds,
      }),
    }).catch((error) => error);
    expect(badResult instanceof Error).toBe(true);
    assertNoSecrets(String(badResult));
  });

  it('reads and updates ACP concurrency via executeDeviceConcurrency and CLI subprocess', async () => {
    const deps = {
      loadCredentialsImpl: () => storedCreds,
      requireAuthContextImpl: async () => ({
        baseUrl: `${baseUrl}/`,
        webId: WEB_ID,
        podRoot: POD_IRI,
        baseIri: POD_IRI,
        accessToken: ACCESS_TOKEN,
        credentials: storedCreds,
      }),
    };

    const current = await executeDeviceConcurrency({ ...deps, url: baseUrl, podUrl: POD_IRI });
    expect(current.action).toBe('get');
    expect(current.concurrency).toEqual(state.concurrency);

    const updated = await executeDeviceConcurrency({ ...deps, url: baseUrl, podUrl: POD_IRI, value: '24' });
    expect(updated.action).toBe('set');
    expect(updated.requested).toBe(24);
    expect(updated.concurrency).toMatchObject({ mode: 'custom', limit: 24, available: 22 });

    const reset = await executeDeviceConcurrency({ ...deps, url: baseUrl, podUrl: POD_IRI, value: 'auto' });
    expect(reset.action).toBe('set');
    expect(reset.requested).toBe('auto');
    expect(reset.concurrency).toMatchObject({ mode: 'auto', limit: 16, available: 14 });
    expect(state.receivedConcurrencyBodies).toEqual([
      { maxConcurrentRuns: 24 },
      { maxConcurrentRuns: null },
    ]);

    for (const invalid of ['0', '65', '2.5', 'invalid']) {
      await expect(executeDeviceConcurrency({ ...deps, url: baseUrl, podUrl: POD_IRI, value: invalid }))
        .rejects.toThrow();
    }

    const cliSet = await runSubprocessAsync(['device', 'concurrency', '32', '--url', baseUrl, '--pod-url', POD_IRI, '--json'], tmpHome);
    expect(cliSet.status).toBe(0);
    const parsed = JSON.parse(cliSet.stdout);
    expect(parsed.ok).toBe(true);
    expect(parsed.code).toBe('device_concurrency');
    expect(parsed.data.concurrency).toMatchObject({ mode: 'custom', limit: 32 });
    assertNoSecrets(cliSet.stdout);
  });
});
