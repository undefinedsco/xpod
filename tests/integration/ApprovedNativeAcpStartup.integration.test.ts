import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { expect, it } from 'vitest';
import { startApiService, type ApiServiceHandle } from '../../src/api/runtime';
import { NATIVE_ACP_REVIEW_FILENAME } from '../../src/api/runs/ApprovedNativeAcpReview';
import { localPiStorageRoot } from '../../src/api/runs/createInstalledLocalPiExecution';
import { listenOnUnreservedPort } from '../../src/runtime/port-reservations';
import { reserveNonEphemeralPortBlock, type ReservedPortBlock } from '../helpers/nonEphemeralPorts';
import { XpodTestStack } from '../helpers/XpodTestStack';
import { setupAccount } from './helpers/solidAccount';

it.skipIf(process.platform === 'win32')('opens the native ACP review independently of Local Gateway model execution', async () => {
  const fixtures = path.resolve('.test-data', 'acp-installed');
  await mkdir(fixtures, { recursive: true });
  const root = await realpath(await mkdtemp(path.join(fixtures, 'approved-')));
  const stack = new XpodTestStack();
  const deviceId = 'approved-mini';
  const model = 'gpt-4o-mini';
  let completions = 0;
  const upstream = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        object: 'list', data: [{ id: model, object: 'model' }],
      }));
    } else if (req.method === 'POST' && req.url === '/v1/chat/completions' &&
        req.headers.authorization === 'Bearer fixture-provider-key') {
      req.resume();
      completions += 1;
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        id: 'fixture', object: 'chat.completion', model,
        choices: [{ index: 0, message: { role: 'assistant', content: 'fixture provider response' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
      }));
    } else {
      res.writeHead(404).end();
    }
  });
  let api!: ApiServiceHandle;
  let providerBase: string;
  let reservedBlock: ReservedPortBlock | undefined;
  let pinnedPorts: { gatewayPort: number; cssPort: number; apiPort: number };
  const start = (extra: { baseUrl?: string } = {}) => stack.start('local', {
    runtimeRoot: root, transport: 'port', apiOpen: false, logLevel: 'warn',
    env: { XPOD_NODE_ID: deviceId, DEFAULT_API_BASE: providerBase, DEFAULT_API_KEY: 'fixture-provider-key', DEFAULT_MODEL: model },
    apiRunner: { name: 'ordinary-local-api', start: async options => {
      api = await startApiService({ ...options, initializeLogger: false });
      return api;
    } },
    ...pinnedPorts,
    ...extra,
  });
  try {
    const upstreamPort = await listenOnUnreservedPort(upstream, '127.0.0.1');
    providerBase = `http://127.0.0.1:${upstreamPort}/v1`;
    reservedBlock = await reserveNonEphemeralPortBlock(
      `ApprovedNativeAcpStartup-${randomUUID()}`,
      [0, 1, 2],
      'preserve gateway origin across restart',
    );
    const [gatewayPort, cssPort, apiPort] = reservedBlock.ports;
    pinnedPorts = { gatewayPort, cssPort, apiPort };
    await start();
    expect(api.config.localAcpInstallation).toBeUndefined();
    const account = (await setupAccount(stack.baseUrl, 'approved-native'))!;
    expect(account).toBeTruthy();
    const wrapper = `sk-${Buffer.from(`${account.clientId}:${account.clientSecret}`).toString('base64')}`;
    const headers = { authorization: `Bearer ${wrapper}`, 'x-xpod-pod-url': account.podUrl };
    const readModels = async (): Promise<string[]> => {
      const result = await stack.runtimeFetch(new URL('/v1/models', stack.baseUrl), { headers });
      expect(result.status).toBe(200);
      const { data } = await result.json() as { data: { id: string }[] };
      return data.map(item => item.id).sort();
    };
    const complete = async (modelId: string) => {
      const result = await stack.runtimeFetch(new URL('/v1/chat/completions', stack.baseUrl), {
        method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ model: modelId, messages: [{ role: 'user', content: 'fixture prompt' }] }),
      });
      expect(result.status).toBe(200);
      expect(await result.json()).toMatchObject({
        choices: [{ message: { content: 'fixture provider response' }, finish_reason: 'stop' }],
      });
    };
    const initialModels = await readModels();
    const modelId = initialModels.find(id => id.endsWith(model));
    expect(modelId).toBeDefined();
    await complete(modelId!);
    const issuer = api.config.solidBaseUrl ?? api.config.publicUrl;
    const grant = await api.container.resolve('taskCredentialStore')!.grant({
      ownerWebId: account.webId, issuer: issuer!, clientId: account.clientId, clientSecret: account.clientSecret, status: 'active',
    });
    const review = localPiStorageRoot(api.config.databaseUrl, api.config.solidRootFilePath!)!;
    const origin = { baseUrl: stack.baseUrl };
    await stack.stop();
    await mkdir(review, { recursive: true, mode: 0o700 });
    const directory = path.join(root, 'workspace');
    await mkdir(directory);
    const filename = path.join(review, NATIVE_ACP_REVIEW_FILENAME);
    const missingClaude = path.join(root, 'missing-claude-release');
    const workspace = new URL('work/', account.podUrl).href;
    const document = {
      schemaVersion: 1, deviceId,
      executors: [
        { id: 'agy', executable: path.join(root, 'missing-agy'), sha256: 'a'.repeat(64), version: 'agy 1.2.3' },
        { id: 'claude', version: '1.0.0',
          adapter: { executable: path.join(missingClaude, 'claude-agent-acp'), sha256: 'b'.repeat(64) },
          cli: { executable: path.join(missingClaude, 'claude'), sha256: 'c'.repeat(64) } },
      ],
      scopes: [{ webId: account.webId, podIri: account.podUrl, grant: { credentialRef: grant.credentialRef, version: grant.version },
        workspaces: [{ uri: workspace, directory, executor: 'agy' }, { uri: workspace, directory, executor: 'claude' }] }],
    };
    await writeFile(filename, JSON.stringify(document), { mode: 0o600 });
    await start(origin);
    expect(api.config.localAcpInstallation).toBeDefined();
    const catalogue = () => stack.runtimeFetch(new URL('/api/tasks', stack.baseUrl), { headers });
    const catalog = await catalogue();
    expect(catalog.status).toBe(200);
    expect(await catalog.json()).toMatchObject({ execution: { deviceId, executors: [
      { runner: 'acp:agy', installed: false, availability: 'unavailable', authenticated: 'unknown', verified: false },
      { runner: 'acp:claude', installed: false, availability: 'unavailable', authenticated: 'unknown', verified: false,
        reason: { code: 'not-installed' } },
    ] } });
    expect(await readModels()).toEqual(initialModels);
    await complete(modelId!);
    await writeFile(filename, JSON.stringify({ ...document, executors: [] }), { mode: 0o600 });
    const revoked = await catalogue();
    expect(revoked.status).toBe(200);
    expect(await revoked.json()).toMatchObject({ execution: { deviceId, executors: [] } });
    await rm(filename);
    const disabled = await catalogue();
    expect(disabled.status).toBe(200);
    expect(await disabled.json()).toMatchObject({
      execution: { deviceId, executors: [], piWorkspace: account.podUrl, continuesPi: true },
    });
    expect(await readModels()).toEqual(initialModels);
    await complete(modelId!);
    expect(completions).toBe(3);
  } finally {
    try {
      await stack.stop();
    } finally {
      if (upstream.listening) {
        upstream.close();
        upstream.closeAllConnections();
        await once(upstream, 'close');
      }
      reservedBlock?.release();
      await rm(root, { recursive: true, force: true });
    }
  }
}, 90_000);
