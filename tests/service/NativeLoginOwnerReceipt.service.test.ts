import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { AcpAgentRuntime } from '../../src/api/chatkit/runtime/AcpAgentRuntime';
import type { AgentRuntimeEvent } from '../../src/api/runs/AgentRuntimeTypes';
import { AgentWorker } from '../../src/api/runs/AgentWorker';
import { InstalledAcpDevices } from '../../src/api/runs/InstalledAcpDevices';
import { NativeLoginOwnerReviewRequiredError } from '../../src/api/runs/NativeLoginSession';
import type { RunExecutionInput } from '../../src/api/runs/RunExecutionBackend';
import type { RunProjection, RunProjectionOutbox } from '../../src/api/runs/RunProjectionOutbox';

it.each([true, false])('carries the actual runtime failure to the owner receipt across restart (owner review: %s)', async permanent => {
  const root = resolve('.test-data/login-owner-receipt');
  mkdirSync(root, { recursive: true });
  const storageRoot = mkdtempSync(join(root, 'fixture-'));
  const scope = { webId: 'https://id.example.test/owner#me', podIri: 'https://pod.example.test/owner/', deviceId: 'mini' };
  const runId = 'task/example/2026/11/25/runs.ttl#run_owner';
  const failureReason = permanent ? 'sign-in-owner-review-required' : 'sign-in-required';
  const safeMessage = new NativeLoginOwnerReviewRequiredError().message;
  const vendorText = 'synthetic-private-vendor-detail';
  const published: RunProjection[] = [];
  const signIn = vi.fn(async () => {
    const error = permanent ? new NativeLoginOwnerReviewRequiredError() : new Error(vendorText);
    // Even an altered local Error message must never become persisted/displayed text.
    error.message = vendorText;
    throw error;
  });
  const process = { async *runProcess(): AsyncGenerator<AgentRuntimeEvent> {
    yield { type: 'error', failureReason: 'sign-in-required', message: 'original authentication required' };
  } };
  const start = vi.fn(async function* (input: RunExecutionInput): AsyncGenerator<AgentRuntimeEvent> {
    yield* (AcpAgentRuntime.prototype as any).runTurn.call(process,
      { ...input, localExecution: { ...input.localExecution, signIn } }, true);
  });
  let authorized = true;
  const read = vi.fn().mockResolvedValue({ status: 'unavailable', items: [] });
  const options = {
    storageRoot, deviceId: scope.deviceId, resolvePod: async () => scope.podIri,
    installation: {
      registry: { hasProbedRuntime: vi.fn().mockReturnValue(true), start },
      resolveContext: async (owner: typeof scope) => owner.webId === scope.webId && owner.podIri === scope.podIri
        ? { _cachedWebId: scope.webId, _cachedPodBaseUrl: scope.podIri } : undefined,
      verifyExecution: async () => authorized, readSessionHistory: read,
    },
    pod: {
      syncNextLocalRunProjection: (outbox: RunProjectionOutbox) => outbox.syncNext(async projection => {
        published.push(projection);
        return { runId: projection.runId, version: projection.version };
      }),
      isProjectedRunCancellationRequested: vi.fn(), createRunApprovalSource: vi.fn(), loadTask: vi.fn(),
    },
    authorizeScheduledTask: async () => false,
  };
  let devices = new InstalledAcpDevices(options);
  const history = (id = runId) => devices.readSessionHistory(id, scope, new AbortController().signal);
  const receipt = async () => (await (AgentWorker.prototype as any).describeResult.call({ store: { listRuns: async () => [{ id: runId }] } },
    'synthetic-execution', 'failed', { scope, devices }, {})).notes as string;
  try {
    const writer = await devices.resolve(scope, 'codex');
    expect(writer).toBeDefined();
    await writer!.accept({ requestId: 'synthetic-owner', runId, targetDeviceId: scope.deviceId,
      projection: { workspace: scope.podIri + 'work/', thread: scope.podIri + 'thread', runner: 'acp:codex', createdAt: 1 },
      body: 'synthetic',
    }, scope);
    await vi.waitFor(() => expect(published.map(p => p.status)).toEqual(['running', 'failed']), { timeout: 6_000 });
    expect(await history()).toEqual({ status: 'unavailable', items: [], failureReason });
    expect(await receipt()).toContain(permanent ? safeMessage : 'Reason: sign-in-required');
    expect(await receipt()).not.toContain(vendorText);
    expect(JSON.stringify(published)).not.toContain(vendorText);
    expect(signIn).toHaveBeenCalledOnce();
    await devices.close();
    devices = new InstalledAcpDevices(options);
    // Before startup has restored the scope, history must neither enroll it nor claim the conversation is missing.
    expect(await history()).toEqual({ status: 'unavailable', items: [], reason: 'the device has not restored this scope yet' });
    devices.start();
    await vi.waitFor(async () => expect(await history()).toEqual({ status: 'unavailable', items: [], failureReason }));
    expect(await receipt()).toContain(permanent ? safeMessage : 'Reason: sign-in-required');
    expect(start).toHaveBeenCalledOnce();
    expect(signIn).toHaveBeenCalledOnce();
    expect(await history('task/example/2026/11/25/runs.ttl#run_missing')).toEqual({
      status: 'missing', items: [], reason: 'this device has no conversation recorded for the run',
    });
    expect(await devices.readSessionHistory(runId, { ...scope, webId: 'https://id.example.test/other#me' },
      new AbortController().signal)).toEqual({
      status: 'unavailable', items: [], reason: 'the owner login does not open this device scope',
    });
    authorized = false;
    expect(await history()).toEqual({
      status: 'unavailable', items: [], reason: 'the approved workspace is not verified on this device',
    });
    expect(await receipt()).not.toContain(safeMessage);
  } finally {
    await devices.close();
    rmSync(storageRoot, { recursive: true, force: true });
  }
});

it.each([undefined, 'vendor-private', 'future-unknown-reason'])('omits unrecognized receipt causes (%s)', async failureReason => {
  const { notes } = await (AgentWorker.prototype as any).describeResult.call({ store: { listRuns: async () => [{ id: 'run' }] } },
    'execution', 'failed', { scope: { deviceId: 'mini' }, devices: {
      readSessionHistory: async () => ({ status: 'complete', items: [], failureReason }),
    } }, {});
  expect(notes).toBe('Finished on mini with status failed (execution)\n\nReply unavailable: the executor sent no reply text');
});
