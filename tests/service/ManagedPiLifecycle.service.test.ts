import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import type { PodChatKitStore } from '../../src/api/chatkit/pod-store';
import { InstalledPiDevices } from '../../src/api/runs/InstalledPiDevices';
import { runExecutionScopeKey } from '../../src/api/runs/RunProjectionOutbox';
import { createSqliteRuntime } from '../../packages/xpod-afs/src/sqlite/SqliteRuntime';

const opened = vi.hoisted(() => ({ count: 0, closed: 0 }));
vi.mock('../../src/api/runs/openLocalPiDevice', () => ({
  openLocalPiDevice: async () => {
    opened.count += 1;
    return {
      sdkVersion: 'fixture',
      device: {},
      close: async () => { opened.closed += 1; },
    };
  },
}));

const directory = path.resolve('.test-data', 'managed-pi-lifecycle');

afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});

interface Deferred {
  promise: Promise<void>;
  resolve(): void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>(settle => { resolve = settle; });
  return { promise, resolve };
}

async function install(): Promise<InstalledPiDevices> {
  await mkdir(directory, { recursive: true });
  const root = await mkdtemp(path.join(directory, 'scopes-'));
  return new InstalledPiDevices({
    storageRoot: root, deviceId: 'fixture-only-device', pod: {} as PodChatKitStore,
    resolvePod: async () => undefined,
    grants: { activeFor: async () => undefined, forRef: async () => undefined },
    invocationKeys: { issue: async () => { throw new Error('No inference in a lifecycle fixture'); } },
    gateway: { canonicalBaseUrl: 'https://unused.fixture.invalid/v1', runtimeBaseUrl: 'http://127.0.0.1:1/v1' },
  });
}

it('drains the owned aborted pairing request before close resolves', async () => {
  const began = deferred();
  const aborted = deferred();
  const settle = deferred();
  let settled = false;
  const devices = await install();
  try {
    devices.start(async signal => {
      signal.addEventListener('abort', aborted.resolve, { once: true });
      began.resolve();
      // The callback keeps working after the abort, exactly like a request whose
      // cleanup has not finished yet.
      try { await settle.promise; } finally { settled = true; }
    });
    await began.promise;
    const closing = devices.close();
    await aborted.promise;
    expect(await Promise.race([closing.then(() => 'closed'), delay(75).then(() => 'early')])).toBe('early');
    expect(settled).toBe(false);
    settle.resolve();
    await closing;
    expect(settled).toBe(true);
  } finally {
    settle.resolve();
    await devices.close();
  }
});

it('does not add a Cloud request once the installation is aborting', async () => {
  let polls = 0;
  const began = deferred();
  const settle = deferred();
  const devices = await install();
  try {
    devices.start(async () => {
      polls += 1;
      began.resolve();
      await settle.promise;
    });
    await began.promise;
    const closing = devices.close();
    // A resume already scheduled before the abort must not start a second request.
    settle.resolve();
    await closing;
    expect(polls).toBe(1);
  } finally {
    settle.resolve();
    await devices.close();
  }
});

it('closes repeatedly and settles one lifecycle', async () => {
  let polls = 0;
  const devices = await install();
  devices.start(async signal => {
    polls += 1;
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
  });
  await Promise.resolve();
  const first = devices.close();
  const second = devices.close();
  expect(second).toBe(first);
  await Promise.all([first, second, devices.close()]);
  const seen = polls;
  await devices.close();
  expect(polls).toBe(seen);
});

/**
 * Real teardown control for the §11 installed-device window: an authorized
 * first-use device that is already open must be closed exactly once by shutdown,
 * and a repeat close must not close it again. The device fixture is the real
 * `InstalledPiDevices` lifecycle, not a hand-built admission.
 */
it('closes an admitted first-use device exactly once across repeat closes', async () => {
  opened.count = 0;
  opened.closed = 0;
  await mkdir(directory, { recursive: true });
  const storageRoot = await mkdtemp(path.join(directory, 'first-use-'));
  const runtime = createSqliteRuntime();
  const scope = {
    webId: 'https://cloud.example.test/owner/profile/card#me',
    podIri: 'https://cloud.example.test/owner/',
    deviceId: 'fixture-first-use-device',
  };
  const scopes = runtime.openDatabase(path.join(storageRoot, 'scopes.sqlite'));
  scopes.exec('CREATE TABLE IF NOT EXISTS pi_devices (key TEXT PRIMARY KEY, binding TEXT NOT NULL)');
  scopes.prepare('INSERT INTO pi_devices (key, binding) VALUES (?, ?)').run(
    runExecutionScopeKey(scope),
    JSON.stringify({ scope, grant: { credentialRef: 'deployment-grant', version: 1 }, modelId: 'fixture-model' }),
  );
  scopes.close();
  const devices = new InstalledPiDevices({
    storageRoot, deviceId: scope.deviceId, pod: {} as PodChatKitStore,
    resolvePod: async (_webId, root) => root === undefined || root === scope.podIri ? scope.podIri : undefined,
    grants: {
      activeFor: async () => ({ credentialRef: 'deployment-grant', version: 1, clientId: 'id', clientSecret: 'secret' }),
      forRef: async () => ({ credentialRef: 'deployment-grant', version: 1, clientId: 'id', clientSecret: 'secret' }),
    },
    invocationKeys: { issue: async () => ({ baseUrl: 'https://gateway.example/v1', apiKey: 'fixture', model: 'fixture-model' }) },
    gateway: { canonicalBaseUrl: 'https://gateway.example', runtimeBaseUrl: 'https://gateway.example' },
  });
  try {
    await expect(devices.resolve(scope, true, true)).resolves.toBeDefined();
    // The life of the installation owns exactly one device for this scope.
    expect(opened.count).toBe(1);
    const first = devices.close();
    const second = devices.close();
    expect(second).toBe(first);
    await Promise.all([first, second, devices.close()]);
    expect(opened.closed).toBe(1);
    // A later admission after shutdown acquires nothing more.
    await expect(devices.resolve(scope, true, true)).resolves.toBeUndefined();
    expect(opened.count).toBe(1);
  } finally {
    await devices.close();
    await rm(storageRoot, { recursive: true, force: true });
  }
});
