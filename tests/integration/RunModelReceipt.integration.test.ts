import { mkdir, mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import { XpodTestStack } from '../helpers/XpodTestStack';
import { setupAccount, loginWithClientCredentials, type AccountSetup } from './helpers/solidAccount';
import { PodChatKitStore } from '../../src/api/chatkit/pod-store';
import { LocalAcpRunDevice } from '../../src/api/runs/LocalAcpRunDevice';
import { confirmAcpModel } from '../../src/api/chatkit/runtime/AcpModelConfirmation';
import { acpHandshakeBudget } from '../../src/api/chatkit/runtime/AcpHandshake';
import type { AcpRunner } from '../../src/api/chatkit/runtime/AcpRunner';
import type { RunExecutionInput } from '../../src/api/runs/RunExecutionBackend';
import type { RunRecordData } from '../../src/api/runs/store';

const execute = promisify(execFile);
const phase = process.env.XPOD_SYNTHETIC_RECEIPT_PHASE;
const runId = 'task/synthetic-receipt/2026/12/30/runs.ttl#run_synthetic';
interface PrivateFixture {
  synthetic: true;
  account: AccountSetup;
  origin: string;
  port: number;
  projection: RunRecordData['executionProjection'];
  writerPid: number;
}

// The two children have separate Node processes, SQLite handles, caches, and HTTP services.
it.skipIf(Boolean(phase))('persists synthetic ACP evidence across process exit and reads it with the actual CLI', async () => {
  await mkdir('.test-data', { recursive: true });
  const root = await mkdtemp(path.resolve('.test-data/model-receipt-'));
  try {
    for (const step of ['write', 'read']) {
      try {
        const result = await execute(process.execPath, [path.resolve('node_modules/vitest/vitest.mjs'), 'run',
          'tests/integration/RunModelReceipt.integration.test.ts', '--reporter=dot'], {
          env: { ...process.env, XPOD_SYNTHETIC_RECEIPT_PHASE: step, XPOD_SYNTHETIC_RECEIPT_ROOT: root },
          timeout: 90_000, maxBuffer: 16 * 1024 * 1024,
        });
        await writeFile(path.resolve(`../receipt-process-${step}.log`), result.stdout + result.stderr);
      } catch (error) {
        const result = error as { stdout?: string; stderr?: string };
        await writeFile(path.resolve(`../receipt-process-${step}.log`), (result.stdout ?? '') + (result.stderr ?? ''));
        throw new Error(`Synthetic ${step} process failed; see receipt-process-${step}.log`, { cause: error });
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 180_000);

// Protocol replies and executable events are explicitly synthetic; no model provider is invoked.
it.runIf(Boolean(phase))('runs one isolated synthetic receipt phase', async () => {
  if (!['write', 'read'].includes(phase!)) throw new Error('Unknown synthetic phase');
  const root = path.resolve(process.env.XPOD_SYNTHETIC_RECEIPT_ROOT!);
  if (!root.startsWith(path.resolve('.test-data/model-receipt-'))) throw new Error('Invalid synthetic fixture root');
  const stack = new XpodTestStack();
  let device: LocalAcpRunDevice | undefined;
  const base = { apiOpen: false, runtimeRoot: root, rdfIndexPath: path.join(root, 'index.sqlite'),
    transport: 'port' as const, logLevel: 'warn' };
  try {
    const previous: PrivateFixture | undefined = phase === 'read'
      ? JSON.parse(await readFile(path.join(root, 'private-fixture.json'), 'utf8')) : undefined;
    await stack.start('local', { ...base, ...(previous ? { gatewayPort: previous.port, baseUrl: previous.origin } : {}) });
    const account = previous?.account ?? await setupAccount(stack.baseUrl, 'synthetic-receipt');
    if (!account || !['localhost', '127.0.0.1'].includes(new URL(account.issuer).hostname)) throw new Error('Local synthetic account required');
    const session = await loginWithClientCredentials(account);
    const store = new PodChatKitStore({});
    const scope = { webId: account.webId, podIri: account.podUrl, deviceId: 'synthetic-device' };
    const context = await store.createTrustedContext({ webId: scope.webId, podUrl: scope.podIri, fetch: session.fetch });
    if (phase === 'write') {
      const taskId = `${scope.podIri}.data/task/index.ttl#task_synthetic`;
      await store.saveTask({ id: 'index.ttl#task_synthetic', title: 'SYNTHETIC receipt test',
        prompt: 'SYNTHETIC fixture only', thread: `${scope.podIri}.data/task/synthetic-receipt/index.ttl#thread`,
        workspace: `${scope.podIri}work/`, runner: 'acp:claude', status: 'open', triggerKind: 'once',
        metadata: { model: 'synthetic-model', modelReceipt: { reportedModel: 'forged-request-field' } }, createdAt: Date.now() / 1000, updatedAt: Date.now() / 1000 }, context);
      let online = false;
      const start = vi.fn(async function* (input: RunExecutionInput) {
        const syntheticRunner = { request: async () => { throw new Error('No external protocol calls permitted'); } } as unknown as AcpRunner;
        const observation = await confirmAcpModel(syntheticRunner, 'synthetic-native-session',
          { sessionId: 'synthetic-native-session', models: { currentModelId: 'synthetic-model' } },
          'synthetic-model', false, undefined, acpHandshakeBudget());
        yield { type: 'text' as const, text: 'SYNTHETIC fixture, not a model result' };
        input.localExecution?.confirmTurnCompleted?.(observation);
      });
      const options = {
        storageDir: path.join(root, 'device'), scope,
        registry: { hasProbedRuntime: () => true, start }, resolveContext: async () => context,
        syncNextProjection: async (outbox: Parameters<PodChatKitStore['syncNextLocalRunProjection']>[0], dispatch: Parameters<PodChatKitStore['syncNextLocalRunProjection']>[1]) => {
          if (!online) throw new Error('Synthetic Pod outage');
          return store.syncNextLocalRunProjection(outbox, dispatch, scope, context);
        },
      };
      device = await LocalAcpRunDevice.open(options);
      const receipt = device.accept({ requestId: 'synthetic-request', runId, targetDeviceId: scope.deviceId,
        body: 'SYNTHETIC fixture only', projection: { task: taskId, runner: 'acp:claude', workspace: `${scope.podIri}work/`,
          thread: `${scope.podIri}.data/task/synthetic-receipt/index.ttl#thread`, createdAt: Date.now() / 1000 } }, scope);
      await vi.waitFor(() => expect(start).toHaveBeenCalledOnce(), { timeout: 10_000 });
      await new Promise(resolve => setTimeout(resolve, 100));
      await device.close(); device = undefined;
      online = true;
      device = await LocalAcpRunDevice.open(options);
      let committed: RunRecordData | undefined;
      await vi.waitFor(async () => {
        committed = await store.loadCommittedRun(runId, context);
        expect(committed.status).toBe('completed');
      }, { timeout: 15_000 });
      expect(start).toHaveBeenCalledOnce();
      expect(committed!.executionProjection?.snapshot?.modelReceipt).toMatchObject({
        requestedModel: 'synthetic-model', reportedModel: 'synthetic-model', attemptId: receipt.attemptId,
        nativeSessionId: 'synthetic-native-session', lifecycle: 'turn-completed', taskId, ...scope,
      });
      await writeFile(path.join(root, 'private-fixture.json'), JSON.stringify({ synthetic: true, account,
        origin: stack.baseUrl, port: stack.port, projection: committed!.executionProjection, writerPid: process.pid }), { mode: 0o600 });
      return;
    }
    expect(previous!.writerPid).not.toBe(process.pid);
    const task = await store.loadTask('index.ttl#task_synthetic', context);
    await store.saveTask({ ...task, notes: 'SYNTHETIC self-report is not execution evidence',
      metadata: { ...task.metadata, model: 'changed-after-execution', modelReceipt: { reportedModel: 'forged-request-field' } } }, context);
    const after = await store.loadCommittedRun(runId, context);
    expect(after.executionProjection).toEqual(previous!.projection);
    expect(after.taskIri).toBe(after.executionProjection!.snapshot!.modelReceipt!.taskId);
    expect(after.startedAt).toBe(after.executionProjection!.snapshot!.startedAt);
    expect(after.completedAt).toBe(after.executionProjection!.snapshot!.completedAt);
    expect(after.updatedAt).toBe(after.executionProjection!.snapshot!.updatedAt);
    await writeFile(path.resolve('../synthetic-run-readback.json'), JSON.stringify(after, null, 2));
    const solidHome = path.join(root, 'cli-solid');
    await mkdir(path.join(solidHome, 'auth'), { recursive: true });
    await writeFile(path.join(solidHome, 'auth/credentials.json'), JSON.stringify({
      url: stack.baseUrl, webId: account.webId, podUrl: account.podUrl, authType: 'client_credentials',
      secrets: { clientId: account.clientId, clientSecret: account.clientSecret },
    }), { mode: 0o600 });
    const cli = path.resolve('packages/xpod-cli/dist/xpod.mjs');
    const result = await execute(process.execPath, [cli, 'task', 'model-receipt', runId, '--json'], {
      env: { ...process.env, SOLID_HOME: solidHome }, timeout: 30_000,
    });
    const output = JSON.parse(result.stdout);
    expect(JSON.stringify(output)).toContain('synthetic-model');
    expect(JSON.stringify(output)).toContain('executor-confirmed');
    expect(JSON.stringify(output)).toContain('synthetic-native-session');
    await writeFile(path.resolve('../synthetic-pod-cli-result.json'), JSON.stringify({ synthetic: true,
      writerPid: previous!.writerPid, readerPid: process.pid, noModelProviderInvoked: true,
      runId, projection: after.executionProjection, cli: output }, null, 2));
  } finally {
    await device?.close(); await stack.stop();
  }
}, 80_000);
