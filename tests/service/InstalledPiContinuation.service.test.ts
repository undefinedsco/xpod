import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import { createSqliteRuntime } from '../../packages/xpod-afs/src/sqlite/SqliteRuntime';
import { InstalledPiDevices } from '../../src/api/runs/InstalledPiDevices';
import { LocalRunDispatchStore, type LocalRunDispatch } from '../../src/api/runs/LocalRunDispatchStore';
import { runExecutionScopeKey } from '../../src/api/runs/RunProjectionOutbox';

const runtime = createSqliteRuntime();
const scope = { webId: 'https://id.example.test/owner#me', podIri: 'https://pod.example.test/owner/', deviceId: 'mini' };
const root = join('.test-data', 'pi-paired-continuation');
mkdirSync(root, { recursive: true });
const storageRoot = mkdtempSync(join(root, 'scopes-'));
const scopeKey = runExecutionScopeKey(scope);
const scopeDirectory = join(storageRoot, createHash('sha256').update(scopeKey).digest('hex'));
const accepted: LocalRunDispatch = {
  requestId: 'paired-pi-request', runId: 'chat/default/2026/11/26/runs.ttl#paired_source',
  targetDeviceId: scope.deviceId, body: 'the original private turn',
  projection: {
    thread: `${scope.podIri}.data/chat/default/index.ttl#thread_original`, workspace: scope.podIri,
    runner: 'pi:pi', createdAt: 1, createThread: true,
  },
};
const continuation = {
  requestId: 'paired-pi-continuation', runId: 'chat/default/2026/11/26/runs.ttl#paired_continuation',
  targetDeviceId: scope.deviceId,
  projection: { ...accepted.projection, createThread: undefined, continueFrom: accepted.runId },
};
afterAll(() => rmSync(storageRoot, { recursive: true, force: true }));

function install(): { devices: InstalledPiDevices; close(): Promise<void> } {
  mkdirSync(scopeDirectory, { recursive: true, mode: 0o700 });
  const binding = { scope, grant: { credentialRef: 'paired-grant', version: 1 }, modelId: 'fixture-model' };
  const scopes = runtime.openDatabase(join(storageRoot, 'scopes.sqlite'));
  scopes.exec('CREATE TABLE IF NOT EXISTS pi_devices (key TEXT PRIMARY KEY, binding TEXT NOT NULL)');
  scopes.prepare('INSERT INTO pi_devices (key, binding) VALUES (?, ?) ON CONFLICT DO NOTHING')
    .run(scopeKey, JSON.stringify(binding));
  scopes.close();
  const devices = new InstalledPiDevices({
    storageRoot, deviceId: scope.deviceId,
    pod: {} as never,
    resolvePod: vi.fn(async (_webId: string, requested?: string) =>
      requested === undefined || requested === scope.podIri ? scope.podIri : undefined),
    grants: {
      activeFor: vi.fn(async () => undefined),
      forRef: vi.fn(async ({ version }) => version === 1
        ? { credentialRef: 'paired-grant', version: 1, clientId: 'fixture-id', clientSecret: 'fixture-secret' }
        : undefined),
    },
    invocationKeys: { issue: vi.fn(async () => ({ baseUrl: 'https://gateway.example/v1', apiKey: 'fixture' })) },
    gateway: { canonicalBaseUrl: 'https://gateway.example', runtimeBaseUrl: 'https://gateway.example' },
  });
  return { devices, close: () => devices.close() };
}

function seed(): void {
  const database = runtime.openDatabase(join(scopeDirectory, 'device.sqlite'));
  const store = new LocalRunDispatchStore(database, scope);
  const receipt = store.accept(accepted, scope);
  store.bindSubmissionConversation(receipt, 21);
  store.confirmSubmission(receipt, { conversationId: 21, submissionId: 47 });
  database.close();
}

it('proves the exact accepted Pi predecessor without enrolling or opening the writer', async () => {
  const database = runtime.openDatabase(join(scopeDirectory, 'device.sqlite'));
  const store = new LocalRunDispatchStore(database, scope);
  const receipt = store.accept(accepted, scope);
  database.close();

  const { devices, close } = install();
  try {
    // The predecessor is accepted but Pi has not acknowledged a submission yet.
    await expect(devices.checkContinuation(continuation, scope)).rejects.toThrow('has not been established');

    const reopened = runtime.openDatabase(join(scopeDirectory, 'device.sqlite'));
    const seeded = new LocalRunDispatchStore(reopened, scope);
    seeded.bindSubmissionConversation(receipt, 21);
    seeded.confirmSubmission(receipt, { conversationId: 21, submissionId: 47 });
    reopened.close();

    await expect(devices.checkContinuation(continuation, scope)).resolves.toBeUndefined();
    // Nothing was enrolled, admitted or written: the accepted row is still alone and bodyless.
    const verify = runtime.openDatabase(join(scopeDirectory, 'device.sqlite'), { readonly: true });
    try {
      expect(verify.prepare('SELECT count(*) AS count FROM local_run_accepted').get()).toEqual({ count: 1 });
      expect(verify.prepare('SELECT count(*) AS count FROM local_run_outgoing').get()).toEqual({ count: 0 });
      expect(verify.prepare<{ body: string }>('SELECT body FROM local_run_accepted').get()?.body).toBe('');
    } finally {
      verify.close();
    }

    await expect(devices.checkContinuation({ ...continuation, targetDeviceId: 'other-device' }, scope))
      .rejects.toThrow('Invalid local Pi continuation');
    await expect(devices.checkContinuation(continuation, { ...scope, deviceId: 'other-device' }))
      .rejects.toThrow('Original device is unavailable');
    await expect(devices.checkContinuation(continuation, { ...scope, podIri: 'https://pod.example.test/other/' }))
      .rejects.toThrow('scope is unavailable');
    await expect(devices.checkContinuation({
      ...continuation, projection: { ...continuation.projection, continueFrom: continuation.runId },
    }, scope)).rejects.toThrow('has not been established');
    await expect(devices.checkContinuation({
      ...continuation, projection: { ...continuation.projection, workspace: `${scope.podIri}other/` },
    }, scope)).rejects.toThrow('has not been established');
  } finally {
    await close();
  }
});

it('does not create enrollment state when this device has no recorded scope', async () => {
  const emptyRoot = mkdtempSync(join(root, 'empty-'));
  const devices = new InstalledPiDevices({
    storageRoot: emptyRoot, deviceId: scope.deviceId, pod: {} as never,
    resolvePod: async () => scope.podIri,
    grants: { activeFor: async () => undefined, forRef: async () => undefined },
    invocationKeys: { issue: async () => ({ baseUrl: 'https://gateway.example/v1', apiKey: 'fixture' }) },
    gateway: { canonicalBaseUrl: 'https://gateway.example', runtimeBaseUrl: 'https://gateway.example' },
  });
  try {
    await expect(devices.checkContinuation(continuation, scope)).rejects.toThrow('scope is unavailable');
    expect(existsSync(join(emptyRoot, 'scopes.sqlite'))).toBe(false);
    expect(existsSync(join(emptyRoot, createHash('sha256').update(scopeKey).digest('hex')))).toBe(false);
  } finally {
    await devices.close();
    rmSync(emptyRoot, { recursive: true, force: true });
  }
});

it('fails closed when the recorded grant is rotated or its Pod is no longer verified', async () => {
  seed();
  const { devices, close } = install();
  try {
    // The stored binding still names grant version 1, so a rotated version is unusable.
    const rotated = new InstalledPiDevices({
      storageRoot, deviceId: scope.deviceId, pod: {} as never,
      resolvePod: async () => scope.podIri,
      grants: {
        activeFor: async () => undefined,
        forRef: async () => ({ credentialRef: 'paired-grant', version: 2, clientId: 'i', clientSecret: 's' }),
      },
      invocationKeys: { issue: async () => ({ baseUrl: 'https://gateway.example/v1', apiKey: 'fixture' }) },
      gateway: { canonicalBaseUrl: 'https://gateway.example', runtimeBaseUrl: 'https://gateway.example' },
    });
    try {
      await expect(rotated.checkContinuation(continuation, scope))
        .rejects.toThrow('authorization is unavailable');
      await expect(rotated.checkContinuation(continuation, { ...scope, podIri: 'https://pod.example.test/replaced/' }))
        .rejects.toThrow('scope is unavailable');
    } finally {
      await rotated.close();
    }
    await expect(devices.checkContinuation(continuation, scope)).resolves.toBeUndefined();
  } finally {
    await close();
  }
});
