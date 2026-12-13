import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createModels } from '@earendil-works/pi-ai';
import { fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createRegistry } from '@earendil-works/pi-durable';
import { PiDurableHarnessHost } from '../../../src/api/runs/PiDurableHarnessHost';
import { LocalRunDispatchStore, type LocalRunDispatchReceipt } from '../../../src/api/runs/LocalRunDispatchStore';
import { RunProjectionOutbox, runExecutionScopeKey, type RunProjectionScope } from '../../../src/api/runs/RunProjectionOutbox';
import { createInstalledLocalPiExecution } from '../../../src/api/runs/createInstalledLocalPiExecution';
import { createSqliteRuntime, type SqliteDatabase } from '../../../src/storage/SqliteRuntime';

const ROOT = join(process.cwd(), '.test-data/pi-tool-recovery-route/scope');
const SCOPE: RunProjectionScope = {
  webId: 'https://id.example.test/owner#me',
  podIri: 'https://pod.example.test/owner/',
  deviceId: 'fixture-device',
};
const RUN_ID = 'task/work/2026/11/26/runs.ttl#run_scope';

function freshDir(): string {
  mkdirSync(ROOT, { recursive: true });
  return mkdtempSync(join(ROOT, 'case-'));
}

function accept(store: LocalRunDispatchStore): LocalRunDispatchReceipt {
  return store.accept({
    requestId: 'scope-run',
    runId: RUN_ID,
    targetDeviceId: SCOPE.deviceId,
    body: 'scope fixture',
    projection: {
      thread: 'https://pod.example.test/owner/.data/task/work/index.ttl#thread',
      workspace: 'https://pod.example.test/owner/work/',
      runner: 'pi:pi',
      createdAt: 1,
    },
  }, SCOPE);
}

describe('installed local Pi tool recovery scope', () => {
  it('binds only the accepted pi Run with a confirmed native submission of this device', async () => {
    const dir = freshDir();
    const sqlite = createSqliteRuntime();
    const db = sqlite.openDatabase(join(dir, 'dispatch.sqlite'));
    const store = new LocalRunDispatchStore(db, SCOPE);
    const receipt = accept(store);
    try {
      expect(runExecutionScopeKey(SCOPE)).toBe(JSON.stringify([
        SCOPE.webId, SCOPE.podIri, SCOPE.deviceId,
      ]));
      // Accepted, but not yet acknowledged by Pi: never a candidate.
      expect(store.findProjection(RUN_ID, SCOPE)).toBeDefined();
      expect(store.confirmedSubmission(receipt)).toBeUndefined();

      const models = createModels();
      models.setProvider(fauxProvider().provider);
      const outbox = new RunProjectionOutbox(db, SCOPE);
      const opened = await PiDurableHarnessHost.open({
        storageDir: dir,
        models,
        registry: createRegistry(),
        settings: { restartLimit: 3 },
        localRunDevice: () => ({
          dispatch: store,
          outbox,
          syncNextProjection: async () => false,
        }),
      }, BACKGROUND_CONTEXT);
      try {
        expect(opened.localRuns).toBeDefined();
        // Opening the writer resumes the accepted Run: the device admits its stable request id
        // and then exposes the Run's writable recovery entry.
        let binding;
        for (let index = 0; index < 200 && !binding; index += 1) {
          binding = opened.localRuns!.toolRecoveryBinding(RUN_ID, SCOPE);
          if (!binding) await new Promise(resolve => setTimeout(resolve, 25));
        }
        expect(binding).toEqual({
          runId: RUN_ID,
          requestId: receipt.requestId,
          attemptId: receipt.attemptId,
          conversationId: expect.any(Number),
          submissionId: expect.any(Number),
        });
        expect(store.confirmedSubmission(receipt)).toEqual({
          conversationId: binding!.conversationId,
          submissionId: binding!.submissionId,
        });
        // A foreign execution scope never reads this device's receipt.
        expect(() => opened.localRuns!.toolRecoveryBinding(RUN_ID, { ...SCOPE, deviceId: 'other-device' }))
          .toThrow(/outside this execution device scope/u);
        // Unknown Runs and non-Pi Runs have no writable entry.
        expect(opened.localRuns!.toolRecoveryBinding(
          'task/work/2026/11/26/runs.ttl#run_unknown', SCOPE,
        )).toBeUndefined();
      } finally {
        await opened.host.close();
      }
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('opens no Pod and no writer for an unenrolled or foreign scope', async () => {
    const loadCommittedRun = vi.fn(async () => {
      throw new Error('An unenrolled scope must not read the Pod');
    });
    const execution = createInstalledLocalPiExecution({
      storageRoot: join(ROOT, 'unused'),
      deviceId: SCOPE.deviceId,
      pod: { loadCommittedRun } as never,
      resolvePod: async () => SCOPE.podIri,
      grants: { activeFor: async () => undefined, forRef: async () => undefined },
      invocationKeys: { issue: (async () => undefined) as never },
      gateway: { canonicalBaseUrl: 'https://gateway.example.test', runtimeBaseUrl: 'https://gateway.example.test' },
    });
    // Only the exact WebID and selected Pod reach the entry; the local device is server-owned.
    for (const input of [
      { runId: RUN_ID, webId: SCOPE.webId, podIri: SCOPE.podIri },
      { runId: RUN_ID, webId: 'https://id.example.test/other#me', podIri: SCOPE.podIri },
      { runId: RUN_ID, webId: SCOPE.webId, podIri: 'https://pod.example.test/other/' },
    ]) {
      await expect(execution.toolRecovery!(input)).resolves.toBeUndefined();
    }
    expect(loadCommittedRun).not.toHaveBeenCalled();
  });
});
