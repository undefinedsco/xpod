import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import { InstalledPiDevices } from '../../src/api/runs/InstalledPiDevices';
import { runExecutionScopeKey, type RunProjectionScope } from '../../src/api/runs/RunProjectionOutbox';
import { acceptScheduledLocalRun, scheduledLocalRunIdentity } from '../../src/api/runs/ScheduledLocalRun';
import type { TaskRecordData } from '../../src/api/tasks/store';
import type { LocalRunDispatch, LocalRunDispatchReceipt } from '../../src/api/runs/LocalRunDispatchStore';
import { createSqliteRuntime } from '../../packages/xpod-afs/src/sqlite/SqliteRuntime';

/**
 * The optional module admission is mocked at the durable-module boundary, not by
 * inventing a ModuleStore: the tests assert which explicit entry the installed
 * device asks for, and that a passive device never asks to install.
 */
const library = vi.hoisted(() => ({
  load: vi.fn(),
  loadFirstUse: vi.fn(),
}));
vi.mock('../../src/api/runs/InstalledPiDurableModule', () => ({
  InstalledPiDurableModule: class {
    load = library.load;
    loadFirstUse = library.loadFirstUse;
    close = async () => undefined;
  },
}));

const opened = vi.hoisted(() => ({
  calls: [] as string[],
  close: vi.fn(async () => undefined),
  /** The one durable acceptance record a real device would own. */
  accepted: new Map<string, { requestId: string; runId: string; targetDeviceId: string; attemptId: string;
    body: string; createdAt: number }>(),
}));
vi.mock('../../src/api/runs/openLocalPiDevice', () => ({
  openLocalPiDevice: async (
    options: { scope: { podIri: string } },
    load: () => Promise<{ sdkVersion: string }>,
  ) => {
    opened.calls.push(options.scope.podIri);
    // The real writer opens only after the module entry succeeds, so a module
    // failure surfaces here instead of producing a device.
    const runtime = await load();
    const scope = (() => {
      try { return JSON.parse(JSON.stringify(options.scope)) as { deviceId: string }; } catch { return undefined; }
    })();
    return {
      sdkVersion: 'fixture',
      device: {
        runtime,
        // Mirrors LocalRunDispatchStore: one occurrence, one durable receipt.
        scheduledReceiptForScope(requestId: string) {
          const found = opened.accepted.get(requestId);
          // Mirror the real receipt: the projection's createdAt is the occurrence.
          return found && { requestId: found.requestId, runId: found.runId,
            targetDeviceId: found.targetDeviceId, attemptId: found.attemptId,
            projection: { thread: 'thread', workspace: 'workspace', runner: 'pi:pi', createdAt: found.createdAt } };
        },
        accept(request: { requestId: string; runId: string; targetDeviceId: string; body: string;
          projection: { createdAt: number } }) {
          const existing = opened.accepted.get(request.requestId);
          if (existing) {
            if (existing.runId !== request.runId) throw new Error('Conflicting replay');
            return { requestId: existing.requestId, runId: existing.runId,
              targetDeviceId: existing.targetDeviceId, attemptId: existing.attemptId };
          }
          const receipt = { requestId: request.requestId, runId: request.runId,
            targetDeviceId: request.targetDeviceId ?? scope?.deviceId, attemptId: `attempt-${opened.accepted.size + 1}` };
          opened.accepted.set(request.requestId, {
            ...receipt, body: request.body, createdAt: request.projection.createdAt,
          });
          return receipt;
        },
      },
      close: opened.close,
    };
  },
}));

const runtime = createSqliteRuntime();
const scope = {
  webId: 'https://cloud.example.test/owner/profile/card#me',
  podIri: 'https://cloud.example.test/owner/',
  deviceId: 'mini',
};
const root = join('.test-data', 'managed-pi-admission');
mkdirSync(root, { recursive: true });
const storageRoot = mkdtempSync(join(root, 'scopes-'));
/** Private roots for cases that must observe an empty enrollment table. */
const isolated: string[] = [];
afterAll(() => {
  rmSync(storageRoot, { recursive: true, force: true });
  for (const directory of isolated) rmSync(directory, { recursive: true, force: true });
});
beforeEach(() => {
  opened.calls.length = 0;
  opened.close.mockClear();
  library.load.mockReset();
  library.loadFirstUse.mockReset();
  library.load.mockResolvedValue({ sdkVersion: '1.6.0' });
  library.loadFirstUse.mockResolvedValue({ sdkVersion: '1.6.0' });
});

function seedBinding(version = 1, root = storageRoot): void {
  const scopes = runtime.openDatabase(join(root, 'scopes.sqlite'));
  scopes.exec('CREATE TABLE IF NOT EXISTS pi_devices (key TEXT PRIMARY KEY, binding TEXT NOT NULL)');
  scopes.prepare('INSERT OR REPLACE INTO pi_devices (key, binding) VALUES (?, ?)').run(
    runExecutionScopeKey(scope),
    JSON.stringify({ scope, grant: { credentialRef: 'deployment-grant', version }, modelId: 'fixture-model' }),
  );
  scopes.close();
}

interface Fixture {
  device: InstalledPiDevices;
  /** `fresh` is the current Cloud confirmation, `known` the persisted one. */
  set(fresh: boolean, known: boolean): void;
  grant(active: boolean): void;
  /** Invocation key requests this installation actually made. */
  issued(): unknown[];
}

function fixture(options: { managed?: boolean; version?: number; storageRoot?: string } = {}): Fixture {
  let fresh = false;
  let known = false;
  let active = true;
  const issued: unknown[] = [];
  const pod = (current: boolean, root?: string) => current && (root === undefined || root === scope.podIri) ? scope.podIri : undefined;
  const device = new InstalledPiDevices({
    storageRoot: options.storageRoot ?? storageRoot, deviceId: scope.deviceId, pod: {} as never,
    managedPairings: options.managed,
    resolvePod: async (_webId, root) => pod(fresh, root),
    recoveryPod: async (_webId, root) => pod(known, root),
    grants: {
      activeFor: async () => active
        ? { credentialRef: 'deployment-grant', version: 1, clientId: 'id', clientSecret: 'secret' }
        : undefined,
      // The real store refuses to lease a revoked grant, exactly like a rotated version.
      forRef: async ({ version }) => active && version === (options.version ?? 1)
        ? { credentialRef: 'deployment-grant', version, clientId: 'id', clientSecret: 'secret' }
        : undefined,
    },
    invocationKeys: { issue: async (context: unknown) => {
      issued.push(context);
      return { baseUrl: 'https://gateway.example/v1', apiKey: 'fixture', model: 'fixture-model' };
    } },
    gateway: { canonicalBaseUrl: 'https://gateway.example', runtimeBaseUrl: 'https://gateway.example' },
  });
  return {
    device,
    set(nextFresh, nextKnown) { fresh = nextFresh; known = nextKnown; },
    grant(nextActive) { active = nextActive; },
    issued: () => issued,
  };
}

/** The dispatch surface the mocked writer exposes to the real receiver path. */
interface DispatchAcceptor {
  accept(request: LocalRunDispatch, authority: RunProjectionScope): LocalRunDispatchReceipt;
}

/** The exact assigned Task a device would load for one due occurrence. */
function assignedTask(ownScope: RunProjectionScope, id: string): TaskRecordData & { nextRunAt: number } {
  return {
    id, prompt: 'fixture private instruction',
    thread: 'thread', workspace: ownScope.podIri, runner: 'pi:pi',
    status: 'active', triggerKind: 'interval', intervalSeconds: 60,
    nextRunAt: 1000, createdAt: 1, updatedAt: 1,
    authBinding: {
      id: 'deployment-grant', kind: 'solid-client-credentials', webId: scope.webId,
      clientId: 'id', status: 'active', createdAt: 1,
    },
  };
}

it('never admits new work without current confirmed ownership, while keeping committed work recoverable', async () => {
  seedBinding();
  const managed = fixture({ managed: true });
  try {
    // New work needs current Cloud ownership: no catalogue, no enrollment.
    managed.set(false, true);
    await expect(managed.device.hasTaskWorkspace(scope)).resolves.toBe(false);
    await expect(managed.device.resolve(scope, true)).resolves.toBeUndefined();
    expect(opened.calls).toEqual([]);

    // The scope this installation already enrolled still reopens for recovery.
    await expect(managed.device.resolveRecovery(scope)).resolves.toBeDefined();
    expect(opened.calls).toEqual([scope.podIri]);

    // Once Cloud confirms again the same scope is admitted for new work.
    managed.set(true, false);
    await expect(managed.device.hasTaskWorkspace(scope)).resolves.toBe(true);
    await expect(managed.device.resolve(scope, true)).resolves.toBeDefined();
  } finally {
    await managed.device.close();
  }
});

it('fails recovery closed for a rotated grant and never enrolls on the recovery path', async () => {
  seedBinding(1);
  const rotated = fixture({ managed: true, version: 2 });
  try {
    rotated.set(false, true);
    await expect(rotated.device.resolveRecovery(scope)).resolves.toBeUndefined();
    await expect(rotated.device.hasTaskWorkspace(scope)).resolves.toBe(false);
    expect(opened.calls).toEqual([]);
  } finally {
    await rotated.device.close();
  }
});

it('independently approves a Cloud pairing only for this device and an active owner grant', async () => {
  const signal = new AbortController().signal;
  const withoutGrant = fixture({ managed: true });
  const withGrant = fixture({ managed: true });
  const localOnly = fixture();
  withoutGrant.grant(false);
  try {
    // An owner with no active grant cannot turn a Cloud pairing into local authority.
    expect(await withoutGrant.device.approvesRemotePairing(scope, signal)).toBe(false);
    expect(await withGrant.device.approvesRemotePairing(scope, signal)).toBe(true);
    // A different device or a replaced Pod is not this installation's scope.
    expect(await withGrant.device.approvesRemotePairing({ ...scope, deviceId: 'other' }, signal)).toBe(false);
    expect(await withGrant.device.approvesRemotePairing({ ...scope, podIri: 'https://cloud.example.test/other/' }, signal))
      .toBe(true); // the Cloud record already names the exact Pod; a Local one must resolve here.
    // A Local installation still verifies the Pod through its own resolver.
    expect(await localOnly.device.approvesRemotePairing(scope, signal)).toBe(false);
    localOnly.set(true, true);
    expect(await localOnly.device.approvesRemotePairing(scope, signal)).toBe(true);
    const aborted = new AbortController();
    aborted.abort();
    expect(await withGrant.device.approvesRemotePairing(scope, aborted.signal)).toBe(false);
    // Approving a pairing creates no model choice and no invocation key.
    expect(withGrant.issued()).toEqual([]);
  } finally {
    await Promise.all([withoutGrant.device.close(), withGrant.device.close(), localOnly.device.close()]);
  }
});

it('stops approving and admitting the moment the owner grant is revoked', async () => {
  seedBinding();
  const revoked = fixture({ managed: true });
  revoked.set(true, true);
  const signal = new AbortController().signal;
  try {
    expect(await revoked.device.approvesRemotePairing(scope, signal)).toBe(true);
    expect(await revoked.device.hasTaskWorkspace(scope)).toBe(true);
    // Revocation reaches admission on its own: the Cloud pairing may still be
    // confirmed, but no work may use an owner grant that is no longer active.
    revoked.grant(false);
    expect(await revoked.device.approvesRemotePairing(scope, signal)).toBe(false);
    expect(await revoked.device.hasTaskWorkspace(scope)).toBe(false);
    expect(await revoked.device.resolve(scope, true)).toBeUndefined();
    // The exact committed local attempt must stop as well, not just new work.
    await expect(revoked.device.resolveRecovery(scope)).resolves.toBeUndefined();
  } finally {
    await revoked.device.close();
  }
});

it('keeps an already committed scope recoverable after a restart without a fresh snapshot', async () => {
  seedBinding();
  // A restarted installation knows only the persisted binding: no snapshot this
  // process received, so nothing may be admitted, but the committed scope reopens.
  const restarted = fixture({ managed: true });
  restarted.set(false, true);
  try {
    await expect(restarted.device.hasTaskWorkspace(scope)).resolves.toBe(false);
    await expect(restarted.device.resolve(scope, true)).resolves.toBeUndefined();
    await expect(restarted.device.resolveRecovery(scope)).resolves.toBeDefined();
    // No cutoff: the committed scope stays recoverable however long Cloud is silent,
    // and it still never becomes new-work admission.
    await expect(restarted.device.resolveRecovery(scope)).resolves.toBeDefined();
    await expect(restarted.device.hasTaskWorkspace(scope)).resolves.toBe(false);

    // Explicit authoritative removal of the binding closes recovery too.
    restarted.set(false, false);
    await expect(restarted.device.resolveRecovery(scope)).resolves.toBeUndefined();
    // A later fresh confirmation re-admits that same exact scope.
    restarted.set(true, true);
    await expect(restarted.device.hasTaskWorkspace(scope)).resolves.toBe(true);
    await expect(restarted.device.resolve(scope, true)).resolves.toBeDefined();
  } finally {
    await restarted.device.close();
  }
});

/**
 * §11 cold optional native Pi at the installed-device boundary.
 *
 * `resolve(scope, true, true)` is the narrow first-use opt-in that the seam may
 * pass only after it has verified a fresh scope, an active grant and its own
 * authorized execution caller. Everything else stays a strict, offline load.
 */
describe('authorized first use of the optional Pi module', () => {
  it('installs exactly once for a verified fresh scope and reuses the admitted device', async () => {
    seedBinding();
    const fresh = fixture({ managed: true });
    fresh.set(true, true);
    try {
      await expect(fresh.device.resolve(scope, true, true)).resolves.toBeDefined();
      expect(library.loadFirstUse).toHaveBeenCalledTimes(1);
      expect(library.load).not.toHaveBeenCalled();
      // A live device is reused: no second installer run and no second writer.
      await expect(fresh.device.resolve(scope, true, true)).resolves.toBeDefined();
      expect(library.loadFirstUse).toHaveBeenCalledTimes(1);
      expect(opened.calls).toEqual([scope.podIri]);
    } finally {
      await fresh.device.close();
    }
  });

  it('never installs when the current authorization cannot be resolved', async () => {
    seedBinding();
    const unowned = fixture({ managed: true });
    unowned.set(false, true);
    const revoked = fixture({ managed: true });
    revoked.set(true, true);
    revoked.grant(false);
    const otherPod = fixture({ managed: true });
    otherPod.set(true, true);
    try {
      // No current Cloud confirmation, no active owner grant, another device:
      // each is refused before any installer is even asked.
      await expect(unowned.device.resolve(scope, true, true)).resolves.toBeUndefined();
      revoked.grant(false);
      await expect(revoked.device.resolve(scope, true, true)).resolves.toBeUndefined();
      await expect(otherPod.device.resolve({ ...scope, deviceId: 'other' }, true, true)).resolves.toBeUndefined();
      expect(library.loadFirstUse).not.toHaveBeenCalled();
      expect(opened.calls).toEqual([]);
    } finally {
      await Promise.all([unowned.device.close(), revoked.device.close(), otherPod.device.close()]);
    }
  });

  it('keeps ordinary load, catalogue, recovery and receipts strictly load-only', async () => {
    seedBinding();
    const passive = fixture({ managed: true });
    passive.set(true, true);
    try {
      await expect(passive.device.hasTaskWorkspace(scope)).resolves.toBe(true);
      // A normal resolve (no narrow opt-in) and the recovery path never install.
      await expect(passive.device.resolve(scope, true)).resolves.toBeDefined();
      await expect(passive.device.resolveRecovery(scope)).resolves.toBeDefined();
      await expect(passive.device.findReceipt(scope, 'task-absent')).resolves.toBeUndefined();
      // All three share the one cached writer and the one strict load.
      expect(library.load).toHaveBeenCalledTimes(1);
      expect(library.loadFirstUse).not.toHaveBeenCalled();
    } finally {
      await passive.device.close();
    }
  });

  it('upgrades a genuine same-scope absence from a passive open but never a corruption', async () => {
    seedBinding();
    const missing = Object.assign(new Error('absent'), { code: 'module_not_staged' });
    library.load.mockRejectedValue(missing);
    const genuine = fixture({ managed: true });
    genuine.set(true, true);
    try {
      const passive = genuine.device.resolve(scope, true).catch((error: unknown) => error);
      const authorized = genuine.device.resolve(scope, true, true);
      expect(await passive).toMatchObject({ code: 'module_not_staged' });
      await expect(authorized).resolves.toBeDefined();
      // The authorized waiter joined the one passive open, then upgraded it once.
      expect(opened.calls).toEqual([scope.podIri, scope.podIri]);
      expect(library.load).toHaveBeenCalledTimes(1);
      expect(library.loadFirstUse).toHaveBeenCalledTimes(1);
    } finally {
      await genuine.device.close();
    }

    library.load.mockReset();
    library.loadFirstUse.mockReset();
    // Corruption is never upgraded: the passive admission propagates it untouched.
    library.load.mockRejectedValue(Object.assign(new Error('changed'), { code: 'module_file_changed' }));
    library.loadFirstUse.mockResolvedValue({ sdkVersion: '1.6.0' });
    const corrupt = fixture({ managed: true });
    corrupt.set(true, true);
    try {
      const passive = corrupt.device.resolve(scope, true).catch((error: unknown) => error);
      const authorized = corrupt.device.resolve(scope, true, true);
      expect(await passive).toMatchObject({ code: 'module_file_changed' });
      await expect(authorized).rejects.toMatchObject({ code: 'module_file_changed' });
      expect(library.load).toHaveBeenCalledTimes(1);
      expect(library.loadFirstUse).not.toHaveBeenCalled();
    } finally {
      await corrupt.device.close();
    }
  });

  it('shares one upgrade between two authorized callers of the same scope', async () => {
    seedBinding();
    library.load.mockRejectedValue(Object.assign(new Error('absent'), { code: 'module_not_staged' }));
    const fresh = fixture({ managed: true });
    fresh.set(true, true);
    try {
      const passive = fresh.device.resolve(scope, true).catch((error: unknown) => error);
      const first = fresh.device.resolve(scope, true, true);
      const second = fresh.device.resolve(scope, true, true);
      expect(await passive).toMatchObject({ code: 'module_not_staged' });
      await expect(Promise.all([first, second])).resolves.toEqual([expect.anything(), expect.anything()]);
      // One passive writer plus exactly one installer run, never two.
      expect(library.load).toHaveBeenCalledTimes(1);
      expect(library.loadFirstUse).toHaveBeenCalledTimes(1);
      expect(opened.calls).toHaveLength(2);
    } finally {
      await fresh.device.close();
    }
  });

  it('leaves a failed install retryable and never strands the scope as a missing receipt', async () => {
    seedBinding();
    const absence = Object.assign(new Error('absent'), { code: 'module_not_staged' });
    library.load.mockRejectedValue(absence);
    library.loadFirstUse.mockRejectedValueOnce(Object.assign(new Error('registry unavailable'), { code: 'module_unavailable' }));
    const fresh = fixture({ managed: true });
    fresh.set(true, true);
    try {
      await expect(fresh.device.resolve(scope, true, true)).rejects.toThrow('registry unavailable');
      // The failure is not proof the scope has no prior occurrence: it fails closed.
      await expect(fresh.device.findReceipt(scope, 'task-absent')).rejects.toMatchObject({ code: 'module_not_staged' });
      // A deliberate retry is allowed and succeeds once.
      library.loadFirstUse.mockResolvedValue({ sdkVersion: '1.6.0' });
      await expect(fresh.device.resolve(scope, true, true)).resolves.toBeDefined();
      expect(library.loadFirstUse).toHaveBeenCalledTimes(2);
    } finally {
      await fresh.device.close();
    }
  });

  it('retries a failed same-scope upgrade instead of leaving an orphaned admission', async () => {
    seedBinding();
    library.load.mockRejectedValue(Object.assign(new Error('absent'), { code: 'module_not_staged' }));
    library.loadFirstUse.mockRejectedValueOnce(Object.assign(new Error('offline'), { code: 'module_unavailable' }));
    const fresh = fixture({ managed: true });
    fresh.set(true, true);
    try {
      const passive = fresh.device.resolve(scope, true).catch((error: unknown) => error);
      await expect(fresh.device.resolve(scope, true, true)).rejects.toThrow('offline');
      expect(await passive).toMatchObject({ code: 'module_not_staged' });
      // The failed upgrade did not poison the scope: one more authorized attempt
      // starts exactly one fresh installer run and succeeds.
      library.loadFirstUse.mockResolvedValueOnce({ sdkVersion: '1.6.0' });
      await expect(fresh.device.resolve(scope, true, true)).resolves.toBeDefined();
      expect(library.load).toHaveBeenCalledTimes(1);
      expect(library.loadFirstUse).toHaveBeenCalledTimes(2);
    } finally {
      await fresh.device.close();
    }
  });

  it('holds a fresh enrollment in memory until the first install admits, so a failed cold start is retryable', async () => {
    // No binding yet: a genuinely fresh scope whose first authorized use must
    // install, fail, and leave NO committed enrollment. That absence is what makes
    // the exact same scheduled request retryable instead of a permanent
    // `module_not_staged` from receipt lookup.
    library.load.mockRejectedValue(Object.assign(new Error('absent'), { code: 'module_not_staged' }));
    library.loadFirstUse.mockRejectedValueOnce(Object.assign(new Error('offline'), { code: 'module_unavailable' }));
    // A private root: this case asserts the absence of a committed enrollment, so
    // it must not inherit rows other cases in this file seeded.
    const own = mkdtempSync(join(root, 'cold-'));
    isolated.push(own);
    const fresh = fixture({ managed: true, storageRoot: own });
    fresh.set(true, true);
    const rows = () => {
      const scopes = runtime.openDatabase(join(own, 'scopes.sqlite'));
      try {
        return scopes.prepare('SELECT COUNT(*) AS count FROM pi_devices').get() as { count: number };
      } finally {
        scopes.close();
      }
    };
    try {
      await expect(fresh.device.resolve(scope, true, true)).rejects.toThrow('offline');
      // A failed install commits nothing, so receipt lookup answers "none" rather
      // than failing closed on an enrollment that never accepted a Run.
      expect(rows().count).toBe(0);
      await expect(fresh.device.findReceipt(scope, 'task-absent')).resolves.toBeUndefined();
      // The exact retry installs once and commits the one enrollment.
      library.loadFirstUse.mockResolvedValueOnce({ sdkVersion: '1.6.0' });
      await expect(fresh.device.resolve(scope, true, true)).resolves.toBeDefined();
      expect(rows().count).toBe(1);
      expect(library.loadFirstUse).toHaveBeenCalledTimes(2);
      // Now committed, so lookup is authoritative again: a known request resolves
      // and an unknown one is still "none", both without a second install.
      await expect(fresh.device.findReceipt(scope, 'task-absent')).resolves.toBeUndefined();
      expect(library.loadFirstUse).toHaveBeenCalledTimes(2);
    } finally {
      await fresh.device.close();
    }
  });

  it('fails an existing enrollment closed while the module cannot answer, and never reports a missing receipt', async () => {
    // A real previously committed scope whose optional module is unavailable: the
    // device cannot prove whether the occurrence was accepted, so it must throw
    // instead of returning `undefined` (which would start duplicate work).
    const own = mkdtempSync(join(root, 'committed-'));
    isolated.push(own);
    seedBinding(1, own);
    library.load.mockRejectedValue(Object.assign(new Error('absent'), { code: 'module_not_staged' }));
    const committed = fixture({ managed: true, storageRoot: own });
    committed.set(true, true);
    try {
      await expect(committed.device.findReceipt(scope, 'task-committed')).rejects
        .toMatchObject({ code: 'module_not_staged' });
      // Load-only: receipt lookup never installs, even for a real enrollment.
      expect(library.loadFirstUse).not.toHaveBeenCalled();
    } finally {
      await committed.device.close();
    }
  });

  /**
   * The exact production ordering of `acceptScheduledLocalRun`: it reads the
   * device receipt FIRST, then loads the Task, then accepts. A cold scope whose
   * first install fails must therefore leave no committed enrollment, or the
   * retry would see a row and its strict receipt lookup would throw
   * `module_not_staged` forever instead of retrying the install.
   */
  it.each([
    { failure: 'module install', message: 'registry unavailable', openedBeforeFailure: false },
    { failure: 'enrollment write', message: 'enrollment unavailable', openedBeforeFailure: true },
  ])('retries a cold scheduled occurrence after a $failure failure and reuses its receipt', async ({
    failure, message, openedBeforeFailure,
  }) => {
    const own = mkdtempSync(join(root, 'scheduled-first-use-'));
    isolated.push(own);
    opened.accepted.clear();
    const absence = Object.assign(new Error('absent'), { code: 'module_not_staged' });
    library.load.mockRejectedValue(absence);
    const scopes = runtime.openDatabase(join(own, 'scopes.sqlite'));
    const fresh = fixture({ managed: true, storageRoot: own });
    fresh.set(true, true);
    const ownScope: RunProjectionScope = { ...scope };
    // A real assigned Task definition, as the device would load it.
    const task = assignedTask(ownScope, 'index.ttl#task_cold_scheduled');
    const reference = {
      kind: 'scheduled-task' as const, taskId: task.id, targetDeviceId: scope.deviceId,
      schedule: 'interval' as const, scheduledFor: 1000,
    };
    const expected = scheduledLocalRunIdentity(reference);
    const deliverOnce = () => acceptScheduledLocalRun({
      reference, scope: ownScope,
      // The real receiver's provider: strictly load-only, never installs.
      receipt: (requestId, authority) => fresh.device.findReceipt(authority, requestId),
      loadTask: async () => task,
      // The real receiver's `accept` opens through `resolve(scope, true, true)`
      // only after the receipt and occurrence checks above.
      accept: async request => {
        const openedDevice = await fresh.device.resolve(ownScope, true, true);
        if (!openedDevice) throw new Error('Execution device is unavailable');
        return (openedDevice.device as unknown as DispatchAcceptor).accept(request, ownScope) as never;
      },
    });
    try {
      if (failure === 'enrollment write') {
        scopes.exec(`
          CREATE TABLE pi_devices (key TEXT PRIMARY KEY, binding TEXT NOT NULL);
          CREATE TRIGGER reject_enrollment BEFORE INSERT ON pi_devices
            BEGIN SELECT RAISE(ABORT, 'enrollment unavailable'); END;
        `);
      } else {
        library.loadFirstUse.mockRejectedValueOnce(Object.assign(new Error(message), { code: 'module_unavailable' }));
      }
      await expect(deliverOnce()).rejects.toThrow(message);
      expect(opened.close).toHaveBeenCalledTimes(openedBeforeFailure ? 1 : 0);
      await expect(fresh.device.findReceipt(ownScope, expected.requestId)).resolves.toBeUndefined();
      scopes.exec('DROP TRIGGER IF EXISTS reject_enrollment');
      // The exact retry installs, accepts, and returns that one receipt.
      library.loadFirstUse.mockResolvedValueOnce({ sdkVersion: '1.6.0' });
      const receipt = await deliverOnce();
      expect(receipt).toMatchObject({ requestId: expected.requestId, runId: expected.runId,
        targetDeviceId: scope.deviceId });
      expect(opened.accepted.size).toBe(1);
      // The occurrence is now durable: every repeat reuses it with no new install
      // and no second execution.
      const installs = library.loadFirstUse.mock.calls.length;
      await expect(deliverOnce()).resolves.toMatchObject({ requestId: expected.requestId, runId: expected.runId });
      await expect(deliverOnce()).resolves.toMatchObject({ requestId: expected.requestId, runId: expected.runId });
      expect(library.loadFirstUse.mock.calls.length).toBe(installs);
      expect(opened.accepted.size).toBe(1);
      expect(library.loadFirstUse).toHaveBeenCalledTimes(2);
    } finally {
      try { await fresh.device.close(); } finally { scopes.close(); }
    }
  });

  it('an existing enrollment whose module cannot answer fails the same occurrence closed instead of re-accepting', async () => {
    const own = mkdtempSync(join(root, 'scheduled-enrolled-'));
    isolated.push(own);
    opened.accepted.clear();
    seedBinding(1, own);
    library.load.mockRejectedValue(Object.assign(new Error('absent'), { code: 'module_not_staged' }));
    const committed = fixture({ managed: true, storageRoot: own });
    committed.set(true, true);
    const ownScope: RunProjectionScope = { ...scope };
    const task = assignedTask(ownScope, 'index.ttl#task_enrolled_cold');
    const reference = {
      kind: 'scheduled-task' as const, taskId: task.id, targetDeviceId: scope.deviceId,
      schedule: 'interval' as const, scheduledFor: 1000,
    };
    try {
      await expect(acceptScheduledLocalRun({
        reference, scope: ownScope,
        receipt: (requestId, authority) => committed.device.findReceipt(authority, requestId),
        loadTask: async () => task,
        accept: async request => {
          const openedDevice = await committed.device.resolve(ownScope, true, true);
          if (!openedDevice) throw new Error('Execution device is unavailable');
          return (openedDevice.device as unknown as DispatchAcceptor).accept(request, ownScope) as never;
        },
      })).rejects.toMatchObject({ code: 'module_not_staged' });
      // Nothing was accepted, and receipt lookup never installed.
      expect(opened.accepted.size).toBe(0);
      expect(library.loadFirstUse).not.toHaveBeenCalled();
    } finally {
      await committed.device.close();
    }
  });

  it('commits the enrollment when a receipt read opened the scope before the authorized writer', async () => {
    // Production order: `acceptScheduledLocalRun` reads the receipt FIRST. On a
    // cold scope that read is a load-only miss, so it must not be the thing that
    // either blocks or forgets the later authorized enrollment.
    const own = mkdtempSync(join(root, 'receipt-then-writer-'));
    isolated.push(own);
    const absence = Object.assign(new Error('absent'), { code: 'module_not_staged' });
    library.load.mockRejectedValue(absence);
    const fresh = fixture({ managed: true, storageRoot: own });
    fresh.set(true, true);
    const rows = () => {
      const scopes = runtime.openDatabase(join(own, 'scopes.sqlite'));
      try {
        return scopes.prepare('SELECT COUNT(*) AS count FROM pi_devices').get() as { count: number };
      } finally {
        scopes.close();
      }
    };
    try {
      // A cold scope has no committed enrollment, so first use may install; the
      // receipt read itself must not have created the row.
      await expect(fresh.device.findReceipt(scope, 'task-cold')).resolves.toBeUndefined();
      expect(rows().count).toBe(0);
      await expect(fresh.device.resolve(scope, true, true)).resolves.toBeDefined();
      // The authorized writer committed exactly one enrollment.
      expect(rows().count).toBe(1);
      expect(library.loadFirstUse).toHaveBeenCalledTimes(1);
    } finally {
      await fresh.device.close();
    }
  });

  it('commits one fresh enrollment when the authorized upgrade, not the passive miss, admits the module', async () => {
    // A fresh scope whose strict lookup is already in flight and fails absent: the
    // authorized caller upgrades it, so THAT writer owns the single enrollment.
    const own = mkdtempSync(join(root, 'upgrade-commit-'));
    isolated.push(own);
    library.load.mockRejectedValue(Object.assign(new Error('absent'), { code: 'module_not_staged' }));
    const fresh = fixture({ managed: true, storageRoot: own });
    fresh.set(true, true);
    const rows = () => {
      const scopes = runtime.openDatabase(join(own, 'scopes.sqlite'));
      try {
        return scopes.prepare('SELECT COUNT(*) AS count FROM pi_devices').get() as { count: number };
      } finally {
        scopes.close();
      }
    };
    try {
      const passive = fresh.device.resolve(scope, true).catch((error: unknown) => error);
      const authorized = fresh.device.resolve(scope, true, true);
      expect(await passive).toMatchObject({ code: 'module_not_staged' });
      await expect(authorized).resolves.toBeDefined();
      expect(rows().count).toBe(1);
      expect(library.load).toHaveBeenCalledTimes(1);
      expect(library.loadFirstUse).toHaveBeenCalledTimes(1);
      // The committed enrollment is now authoritative for receipt lookup.
      await expect(fresh.device.findReceipt(scope, 'task-absent')).resolves.toBeUndefined();
      expect(library.loadFirstUse).toHaveBeenCalledTimes(1);
    } finally {
      await fresh.device.close();
    }
  });

  it('closes a device whose same-scope upgrade is still opening at shutdown', async () => {
    seedBinding();
    library.load.mockRejectedValue(Object.assign(new Error('absent'), { code: 'module_not_staged' }));
    let finishInstall!: (value: { sdkVersion: string }) => void;
    library.loadFirstUse.mockReturnValueOnce(new Promise(resolve => { finishInstall = resolve; }));
    const fresh = fixture({ managed: true });
    fresh.set(true, true);
    const passive = fresh.device.resolve(scope, true).catch((error: unknown) => error);
    const authorized = fresh.device.resolve(scope, true, true);
    expect(await passive).toMatchObject({ code: 'module_not_staged' });
    await new Promise(resolve => setImmediate(resolve));
    expect(library.loadFirstUse).toHaveBeenCalledTimes(1);
    // Shutdown begins while the one claimed upgrade is still opening.
    const close = fresh.device.close();
    finishInstall({ sdkVersion: '1.6.0' });
    await close;
    // The authorized caller never receives the late device...
    await expect(authorized).resolves.toBeUndefined();
    // ...and the device the upgrade did open is closed exactly once.
    expect(opened.close).toHaveBeenCalledTimes(1);
  });

  it('does not acquire after shutdown, even when an authorized call is in flight', async () => {
    seedBinding();
    let rejectLoad!: (cause: Error) => void;
    let loads = 0;
    library.load.mockImplementation(() => {
      loads += 1;
      return new Promise((_, reject) => { rejectLoad = reject; });
    });
    const fresh = fixture({ managed: true });
    fresh.set(true, true);
    // One strict lookup is already pending when shutdown begins, exactly like a
    // catalogue read that overlapped a fresh authorized start.
    const passive = fresh.device.resolve(scope, true).catch((error: unknown) => error);
    await new Promise(resolve => setImmediate(resolve));
    expect(loads).toBe(1);
    const close = fresh.device.close();
    // The pending strict lookup settles as absent after shutdown began.
    rejectLoad(Object.assign(new Error('absent'), { code: 'module_not_staged' }));
    expect(await passive).toMatchObject({ code: 'module_not_staged' });
    await close;
    // Every later admission, including the narrow opt-in, is refused and never
    // turns the observed absence into an acquisition.
    await expect(fresh.device.resolve(scope, true, true)).resolves.toBeUndefined();
    expect(loads).toBe(1);
    expect(library.loadFirstUse).not.toHaveBeenCalled();
    // Nothing was acquired, so nothing needs closing.
    expect(opened.close).not.toHaveBeenCalled();
  });
});
