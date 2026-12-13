import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SolidAuthSession } from '@undefineds.co/drizzle-solid';
import { approvalResource, runResource, sessionResource } from '@undefineds.co/models';
import {
  acceptLiveTaskApproval, inspectNativeRunBinding, readNativeApprovalReceipt,
  requireNativePendingApproval, requireNativeRunBinding, summarizeLiveTaskFailure,
  type LiveTaskBoundApproval,
} from '../../scripts/helpers/live-task-approval';
import {
  RUN_APPROVAL_DELIVERY_METADATA, type RunApprovalDeliveryMarker,
} from '../../src/shared/run-approval-delivery-marker';

const podUrl = 'https://storage.example/alice/';
const webId = 'https://identity.example/alice/profile/card#me';
const deviceId = 'fixture-pi-device';
const attemptId = 'attempt-one';
const threadIri = `${podUrl}.data/index.ttl#thread`;
const target = `${podUrl}acceptance/task-x/marker.txt`;
const sessionIri = `${podUrl}.data/sessions/one.ttl#session`;
const approvalIri = `${podUrl}.data/approvals/index.ttl#approval`;
const approvalId = 'native-approval-one';
const runId = 'task/t/2026/11/28/runs.ttl#run';

const projection = { version: 7, digest: 'a'.repeat(64), deviceId, attemptId };
const marker: RunApprovalDeliveryMarker = {
  version: 1, deviceId, attemptId, bindings: {}, receipts: {},
};

/**
 * One controlled Pod/ORM fixture shared by the unit orchestration cases.
 *
 * Only the shared ORM and the owner CAS helper are simulated; the verification
 * loop, its deadlines, its receipt matching and its cleanup all run for real.
 */
const state = vi.hoisted(() => ({
  approvalStatus: 'pending' as 'pending' | 'approved' | 'rejected',
  decisionBy: undefined as string | undefined,
  runStatus: 'waiting_input' as string,
  runError: undefined as unknown,
  receipt: undefined as { approval: string; status: 'delivered' | 'duplicate' | 'closed'; at: number } | undefined,
  markerBody: undefined as string | undefined,
  grantCreated: false,
  /** Target of the Task workspace the fixture device actually accepted. */
  target: 'https://storage.example/alice/acceptance/task-x/marker.txt',
  /** Exact marker line the created Task prompt asked the device to write. */
  expected: '',
  requests: [] as string[],
  sessions: [] as unknown[],
  receivedBodies: [] as string[],
}));

// Referenced only inside the mocked callbacks, which run after module init.
const simulation = {
  bindings: { [approvalId]: approvalIri } as Record<string, string>,
  receipts: {} as Record<string, { approval: string; status: string; at: number }>,
};

vi.mock('@undefineds.co/drizzle-solid', async importOriginal => {
  const actual = await importOriginal<typeof import('@undefineds.co/drizzle-solid')>();
  const db = {
    getDialect: () => 'sqlite',
    getSession: () => ({ info: { isLoggedIn: true, podUrl, webId } }),
    findByIri: async (resource: unknown) => {
      if (resource === runResource) {
        return {
          id: runId, thread: threadIri, status: state.runStatus, error: state.runError,
          metadata: {
            xpodRunProjection: projection,
            [RUN_APPROVAL_DELIVERY_METADATA]: {
              ...marker,
              bindings: simulation.bindings,
              receipts: {
                ...simulation.receipts,
                ...(state.receipt ? { [approvalId]: state.receipt } : {}),
              },
            },
          },
        };
      }
      if (resource === approvalResource) {
        return {
          id: approvalId, session: sessionIri, thread: threadIri, toolCallId: approvalId,
          toolName: 'request_approval', target: state.target, assignedTo: webId, status: state.approvalStatus,
          ...(state.decisionBy ? { decisionBy: state.decisionBy } : {}),
          ...(state.approvalStatus === 'pending' ? {} : { resolvedAt: new Date() }),
        };
      }
      if (resource === sessionResource) {
        // The native device parks its approval turn as `paused` and finalizes it
        // once the receipt and the terminal Run are durable.
        return {
          id: sessionIri, owner: webId, thread: threadIri,
          status: state.runStatus === 'waiting_input' ? 'paused'
            : ['completed', 'cancelled', 'failed'].includes(state.runStatus) ? 'completed' : 'running',
        };
      }
      return null;
    },
    select: () => ({ from: () => ({ execute: async () => state.sessions }) }),
  };
  return { ...actual, drizzle: () => db };
});

vi.mock('@undefineds.co/models', async importOriginal => ({
  ...await importOriginal<typeof import('@undefineds.co/models')>(),
  decideApprovalRequest: async (input: { decision: 'approved' | 'rejected'; decisionBy: string }) => {
    state.approvalStatus = input.decision;
    state.decisionBy = input.decisionBy;
    // The device observes the owner decision and writes its first stable receipt
    // for this exact attempt; the verifier never advances the Run itself.
    state.receipt = { approval: approvalIri, status: 'delivered', at: 3 };
    return { status: 'decided' };
  },
}));

beforeEach(() => {
  state.approvalStatus = 'pending';
  state.decisionBy = undefined;
  state.runStatus = 'waiting_input';
  state.runError = undefined;
  state.receipt = undefined;
  state.markerBody = undefined;
  state.grantCreated = false;
  state.target = `${podUrl}acceptance/task-x/marker.txt`;
  state.expected = '';
  state.requests = [];
  // The device persists one paused approval Session per parked attempt.
  state.sessions = [{
    id: sessionIri, owner: webId, thread: threadIri, status: 'completed',
  }];
  state.receivedBodies = [];
  simulation.bindings = { [approvalId]: approvalIri };
  simulation.receipts = {};
});
afterEach(() => { vi.clearAllMocks(); });

const ownerSession = () => ({
  info: { isLoggedIn: true, webId, podUrl },
  fetch: async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    if (method === 'PUT') return new Response('', { status: 201 });
    if (url.pathname.endsWith('/marker.txt')) {
      return state.markerBody === undefined
        ? new Response('', { status: 404 })
        : new Response(state.markerBody, { status: 200, headers: { etag: '"marker-etag"' } });
    }
    return new Response('', { status: 404 });
  },
}) as unknown as SolidAuthSession;

/** The same routes the native device path uses, with one in-memory device. */
function ownerFetch(overrides: {
  failCatalogue?: 'managed' | 'workspace' | 'missing-workspace' | 'malformed-workspace' | 'device';
  noCatalogue?: boolean;
  /** The device parked the native write before the owner's Stop arrived. */
  parkedBeforeStop?: boolean;
} = {}): typeof fetch {
  return async (input, init) => {
    const url = new URL(String(input));
    const route = url.pathname;
    const method = init?.method ?? 'GET';
    state.requests.push(`${method} ${route}`);
    if (route === '/api/ai/task-credentials' && method === 'POST') {
      state.grantCreated = true;
      return Response.json({ credential: { credentialRef: 'grant' } });
    }
    if (route === '/api/ai/task-credentials' && method === 'GET') {
      // The caller requires a grant-free account before it creates its own.
      return Response.json({ data: state.grantCreated
        ? [{ credentialRef: 'grant', status: 'active' }] : [] });
    }
    if (route === '/api/ai/task-credentials/grant' && method === 'DELETE') {
      state.grantCreated = false;
      return Response.json({});
    }
    if (route === '/api/tasks/execution') {
      if (overrides.noCatalogue) return Response.json({});
      return Response.json({ execution: {
        deviceId: overrides.failCatalogue === 'device' ? 'another-device' : deviceId,
        ...(overrides.failCatalogue === 'missing-workspace' ? {}
          : { piWorkspace: overrides.failCatalogue === 'workspace' ? 'https://foreign.example/alice/'
            : overrides.failCatalogue === 'malformed-workspace' ? 'not a url' : podUrl }),
        continuesPi: true,
        ...(overrides.failCatalogue === 'managed' ? {} : { acceptsManagedSchedules: true }),
        executors: [],
      } });
    }
    if (route === '/api/tasks' && method === 'POST') {
      const body = String(init?.body ?? '');
      state.receivedBodies.push(body);
      const workspace = JSON.parse(body).workspace;
      // A fresh Task is a fresh device attempt: drop everything the previous
      // case observed so the fixture cannot leak a decision or a receipt.
      state.target = new URL('marker.txt', workspace).href;
      state.expected = /XPOD_TASK_[0-9a-f-]{36}/u.exec(body)?.[0] ?? '';
      state.approvalStatus = 'pending';
      state.decisionBy = undefined;
      state.runStatus = 'waiting_input';
      state.receipt = undefined;
      state.markerBody = undefined;
      simulation.receipts = {};
      return Response.json({ task: { id: 'task-one', deviceId } });
    }
    if (route === '/api/tasks/pause') return Response.json({ task: { schedule: { paused: true } } });
    if (route === '/api/tasks/run') {
      state.receivedBodies.push(String(init?.body ?? ''));
      // The immediate ack is projected from the just-materialized Run, which has
      // no committed metadata yet; `deliveryState` only exists on a stored read.
      return Response.json({ task: { id: 'task-one', deviceId }, run: {
        id: runId, thread: threadIri, status: 'queued', runner: 'pi:pi',
      } });
    }
    if (route === '/api/tasks/runs') {
      return Response.json({ runs: [{
        id: runId, thread: threadIri, status: state.runStatus, runner: 'pi:pi',
        deliveryState: 'accepted', ...(state.runError === undefined ? {} : { error: state.runError }),
      }] });
    }
    if (route === '/api/tasks/stop') {
      state.runStatus = 'cancelled';
      // A device that is stopped before it ever parked has no bound approval,
      // so its marker carries no binding for the cleanup Session requirement.
      // One that had already parked keeps its binding and still finalizes the
      // paused approval Session it created.
      if (!overrides.parkedBeforeStop) simulation.bindings = {};
      return Response.json({ run: { id: runId, status: 'cancelled' } });
    }
    if (route === '/api/tasks/steps') return Response.json({ steps: [] });
    throw new Error(`Unexpected request ${method} ${route}`);
  };
}

/**
 * Drive all three cases through one in-memory device.
 *
 * The device answers the owner's decision itself: an approved write lands the
 * exact marker, a rejected one writes nothing, and both complete the Run. A
 * Stop is settled by the Stop route alone, without ever parking a tool.
 */
function deviceFetch(overrides: Parameters<typeof ownerFetch>[0] = {}) {
  const fetch = ownerFetch(overrides);
  return async (input: string | URL | Request, init?: RequestInit) => {
    const decision = state.approvalStatus;
    if (state.receipt && decision !== 'pending') {
      state.runStatus = 'completed';
      if (decision === 'approved') state.markerBody = `${state.expected}\n`;
    }
    return fetch(input, init);
  };
}

function accepted(overrides: Parameters<typeof ownerFetch>[0] = {}) {
  return acceptLiveTaskApproval({
    gateway: 'https://gateway.example/', podUrl, webId, ownerInterfaceKey: 'synthetic-private-key',
    ownerFetch: deviceFetch(overrides), session: ownerSession(),
    onEvidence: () => undefined, mode: 'device',
  });
}

describe('native device Run binding (unit assertions only)', () => {
  it('accepts the exact device and attempt the Run document recorded', () => {
    const value = requireNativeRunBinding({ deviceId, run: storedRun() });
    expect(value.projection).toEqual({ deviceId, attemptId });
    expect(value.marker.bindings).toEqual({ [approvalId]: approvalIri });
    expect(value.thread).toBe(threadIri);
  });
  it('treats an unprojected or unbound Run as not-yet, never as a device binding', () => {
    expect(inspectNativeRunBinding({ deviceId, run: storedRun({ metadata: {} }) })).toBeUndefined();
    expect(inspectNativeRunBinding({ deviceId, run: storedRun({ metadata: undefined }) })).toBeUndefined();
    // Projection committed, approval not parked yet.
    expect(inspectNativeRunBinding({ deviceId, run: storedRun({
      metadata: { xpodRunProjection: projection },
    }) })).toBeUndefined();
    expect(() => requireNativeRunBinding({ deviceId, run: storedRun({ metadata: {} }) }))
      .toThrow('has no execution projection');
    expect(() => requireNativeRunBinding({ deviceId, run: storedRun({
      metadata: { xpodRunProjection: projection },
    }) })).toThrow('has no native approval delivery marker');
  });
  it('never accepts a marker that stands without the projection it belongs to', () => {
    expect(() => inspectNativeRunBinding({ deviceId, run: storedRun({
      metadata: { [RUN_APPROVAL_DELIVERY_METADATA]: { ...marker, bindings: { [approvalId]: approvalIri } } },
    }) })).toThrow('without an execution projection');
  });
  it('fails closed on a foreign device, a broken projection or a replaced attempt', () => {
    expect(() => requireNativeRunBinding({ deviceId: 'other-device', run: storedRun() }))
      .toThrow('accepted by a different device');
    expect(() => requireNativeRunBinding({ deviceId, run: storedRun({
      metadata: { xpodRunProjection: { ...projection, digest: 'short' } },
    }) })).toThrow('projection is invalid');
    expect(() => requireNativeRunBinding({ deviceId, run: storedRun({
      metadata: {
        xpodRunProjection: { ...projection, attemptId: 'replacement' },
        [RUN_APPROVAL_DELIVERY_METADATA]: { ...marker, bindings: { [approvalId]: approvalIri } },
      },
    }) })).toThrow('marker belongs to another execution attempt');
    expect(() => requireNativeRunBinding({ deviceId, run: storedRun({
      metadata: { xpodRunProjection: projection, [RUN_APPROVAL_DELIVERY_METADATA]: '{not json' },
    }) })).toThrow('marker is invalid');
  });
  it('rejects a missing Run instead of inventing a binding', () => {
    expect(() => requireNativeRunBinding({ deviceId, run: null })).toThrow('was not found');
  });
});

describe('native pending approval selection (unit assertions only)', () => {
  const run = { id: runId, thread: threadIri, status: 'waiting_input' };

  it('matches exactly one pending approval by owner, thread, target and binding', () => {
    const selected = requireNativePendingApproval({
      run, marker: { ...marker, bindings: { [approvalId]: approvalIri } }, target, owner: webId, bound: bound(),
    });
    expect(selected).toMatchObject({ approvalId, approvalIri, attemptId });
  });
  it('waits while the Run is not parked and refuses a terminal one', () => {
    const value = { ...marker, bindings: { [approvalId]: approvalIri } };
    expect(requireNativePendingApproval({ run: { ...run, status: 'running' }, marker: value, target, owner: webId, bound: bound() }))
      .toBeUndefined();
    expect(() => requireNativePendingApproval({
      run: { ...run, status: 'failed' }, marker: value, target, owner: webId, bound: bound(),
    })).toThrow('ended failed before requesting native approval');
  });
  it('refuses a binding whose stored row disagrees on any scoped fact', () => {
    const value = { ...marker, bindings: { [approvalId]: approvalIri } };
    for (const changed of [
      { assignedTo: 'https://identity.example/bob/profile/card#me' },
      { thread: `${threadIri}-other` },
      { target: `${target}-other` },
    ]) {
      expect(() => requireNativePendingApproval({
        run, marker: value, target, owner: webId, bound: bound(changed),
      })).toThrow(/another owner|another Run thread|another target/u);
    }
    expect(() => requireNativePendingApproval({
      run, marker: { ...value, bindings: { [approvalId]: `${approvalIri}-other` } }, target, owner: webId, bound: bound(),
    })).toThrow('does not name its stored IRI');
    // An already-decided row is no longer a pending checkpoint, but it must not
    // be silently accepted as one either.
    expect(requireNativePendingApproval({
      run, marker: value, target, owner: webId, bound: bound({ status: 'approved' }),
    })).toBeUndefined();
    expect(() => requireNativePendingApproval({
      run, marker: { ...marker, bindings: {} }, target, owner: webId, bound: [],
    })).toThrow('has no bound approval');
  });
  it('refuses ambiguous bindings and an already-receipted approval', () => {
    const value = { ...marker, bindings: { [approvalId]: approvalIri, second: `${approvalIri}-2` } };
    expect(() => requireNativePendingApproval({
      run, marker: value, target, owner: webId,
      bound: [...bound(), { approvalId: 'second', approvalIri: `${approvalIri}-2`, row: pendingRow({ id: 'second' }) as never }],
    })).toThrow('Multiple pending approvals');
    expect(() => requireNativePendingApproval({
      run, marker: { ...marker, bindings: { [approvalId]: approvalIri },
        receipts: { [approvalId]: { approval: approvalIri, status: 'delivered', at: 1 } } },
      target, owner: webId, bound: bound(),
    })).toThrow('already has a delivery receipt');
  });
  it('refuses to keep polling when a bound Approval cannot be read back', () => {
    expect(() => requireNativePendingApproval({
      run, marker: { ...marker, bindings: { [approvalId]: approvalIri } }, target, owner: webId,
      bound: [{ approvalId, approvalIri, row: null }],
    })).toThrow('could not be read back');
  });
  it('reads only the receipt bound to the same Approval IRI', () => {
    const value = { ...marker, bindings: { [approvalId]: approvalIri },
      receipts: { [approvalId]: { approval: approvalIri, status: 'delivered' as const, at: 4 } } };
    expect(readNativeApprovalReceipt(value, approvalId, approvalIri)).toMatchObject({ status: 'delivered', at: 4 });
    expect(readNativeApprovalReceipt(value, 'other', approvalIri)).toBeUndefined();
    expect(() => readNativeApprovalReceipt(value, approvalId, `${approvalIri}-other`))
      .toThrow('another Approval');
  });
});

describe('native device verification loop (controlled fixtures only)', () => {
  it('creates an explicit Pi+device interval Task and drives it with the owner decision', async () => {
    const result = await accepted();
    const created = result.cases[0];
    expect(created.ok, JSON.stringify(result)).toBe(true);
    expect(created.native).toMatchObject({
      mode: 'device', deviceId, attemptId, projectionVerified: true,
      approvalBound: true, approvalReceipt: 'delivered', legacyResume: false,
    });
    expect(created.duplicateResume).toBeUndefined();
    expect(created.duplicateNativeDelivery).toBe(true);
    expect(created.native?.duplicateManualDelivery).toBe(true);
    expect(created.markerMatches).toBe(true);
    expect(created.sessionPaused).toBe(true);
    expect(created.sessionCompleted).toBe(true);
    expect(created.stableAfterDuplicateOrStop).toBe(true);
    const create = state.receivedBodies.find(body => body.includes('"kind":"interval"'));
    expect(create).toBeDefined();
    expect(JSON.parse(create!)).toMatchObject({ kind: 'interval', runner: 'pi:pi', deviceId });
    expect(JSON.parse(create!).workspace).toMatch(new RegExp(`^${podUrl}acceptance/task-[0-9a-f-]{36}/$`, 'u'));
    expect(create).toContain('write_workspace_file');
    expect(create).not.toContain('request_approval');
    // The stable manual identity is replayed verbatim and never posted to resume.
    // Approved and rejected each replay their identity twice; the Stop case
    // owns a different identity and is never replayed after its terminal state.
    const runs = state.receivedBodies.filter(body => body.includes('"requestId"'));
    expect(runs).toHaveLength(8);
    expect(runs.slice(0, 3).every(body => body === runs[0])).toBe(true);
    expect(runs.slice(3, 6).every(body => body === runs[3])).toBe(true);
    expect(runs[6]).toBe(runs[7]);
    expect(new Set(runs).size).toBe(3);
    expect(state.requests).not.toContain('POST /api/tasks/resume');
    expect(result.cleanup.ok).toBe(true);
    expect(JSON.stringify(result)).not.toContain('synthetic-private-key');
  });

  it('completes a rejected native approval without any Pod effect', async () => {
    const result = await accepted();
    const row = result.cases[1];
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(row.terminalStatus).toBe('completed');
    expect(row.markerAbsent).toBe(true);
    expect(row.decision).toBe('rejected');
    expect(row.native?.approvalReceipt).toBe('delivered');
    expect(state.requests).not.toContain('POST /api/tasks/resume');
  });

  it('stops through the existing API and never requires a native approval', async () => {
    const result = await accepted();
    const row = result.cases[2];
    expect(row.ok, JSON.stringify(result)).toBe(true);
    expect(row.terminalStatus).toBe('cancelled');
    expect(row.markerAbsent).toBe(true);
    expect(row.native).toMatchObject({ mode: 'device', duplicateStop: true, legacyResume: false });
    expect(row.native?.approvalBound).toBeUndefined();
    expect(row.approvalPending).toBeUndefined();
    expect(state.requests.filter(route => route === 'POST /api/tasks/stop').length).toBeGreaterThanOrEqual(2);
    expect(state.requests).not.toContain('POST /api/tasks/resume');
  });

  it('finalizes a Session when the device parked before the Stop arrived', async () => {
    const result = await accepted({ parkedBeforeStop: true });
    const row = result.cases[2];
    expect(row.ok, JSON.stringify(result)).toBe(true);
    expect(row.terminalStatus).toBe('cancelled');
    expect(row.sessionCompleted).toBe(true);
    expect(row.markerAbsent).toBe(true);
    expect(row.native?.approvalBound).toBeUndefined();
    expect(result.cleanup.ok).toBe(true);
  });

  it('fails closed when the catalogue is not a manageable Pi workspace', async () => {
    for (const [failure, message] of [
      ['managed', 'does not accept managed schedules'],
      ['workspace', 'not the approved Pod root'],
      ['missing-workspace', 'no approved Pi workspace'],
      ['malformed-workspace', 'not the approved Pod root'],
      ['device', 'different device than the caller selected'],
    ] as const) {
      state.requests = [];
      const result = await acceptLiveTaskApproval({
        gateway: 'https://gateway.example/', podUrl, webId, ownerInterfaceKey: 'synthetic-private-key',
        ownerFetch: ownerFetch({ failCatalogue: failure }), session: ownerSession(),
        onEvidence: () => undefined, mode: 'device',
        ...(failure === 'device' ? { deviceId } : {}),
      });
      expect(result.ok).toBe(false);
      expect(result.cases[0].failureDetails?.substage).toBe('device-execution-assert');
      expect(result.failure).toContain(message === 'not the approved Pod root' ? 'not the approved Pod root' : message);
      expect(state.receivedBodies).toHaveLength(0);
      expect(result.cleanup.grantRevoked).toBe(true);
    }
  });

  it('rejects an unknown mode instead of silently choosing one', async () => {
    await expect(acceptLiveTaskApproval({
      gateway: 'https://gateway.example/', podUrl, webId, ownerInterfaceKey: 'synthetic-private-key',
      ownerFetch: async () => Response.json({}), session: ownerSession(), onEvidence: () => undefined,
      mode: 'fallback' as never,
    })).rejects.toThrow('Unknown live Task verification mode');
  });

  it('refuses to fall back to legacy diagnostics when device mode is explicitly requested', async () => {
    const result = await acceptLiveTaskApproval({
      gateway: 'https://gateway.example/', podUrl, webId, ownerInterfaceKey: 'synthetic-private-key',
      ownerFetch: ownerFetch({ noCatalogue: true }), session: ownerSession(),
      onEvidence: () => undefined, mode: 'device',
    });
    expect(result.ok).toBe(false);
    expect(result.cases[0].native?.mode).toBe('device');
    expect(state.receivedBodies).toHaveLength(0);
    expect(state.requests).toContain('GET /api/tasks/execution');
    expect(result.failure).toContain('No eligible execution device');
  });
});

describe('native device failure summary', () => {
  it('projects only typed native flags into the safe summary', () => {
    const summary = summarizeLiveTaskFailure({
      ok: false,
      cases: [{
        kind: 'approved', ok: false, duplicateResume: true,
        native: { mode: 'device', deviceId, attemptId, projectionVerified: true,
          approvalBound: true, approvalReceipt: 'delivered', legacyResume: false },
        failureDetails: { substage: 'device-receipt-wait', category: 'timeout', name: 'TimeoutError' },
      }],
      failureDetails: { substage: 'device-receipt-wait', category: 'timeout', name: 'TimeoutError' },
      cleanup: { ok: true, tasksPaused: 1, runsStopped: 0, sessionsTerminal: 1, grantRevoked: true },
    });
    expect(summary).toMatchObject({
      substage: 'device-receipt-wait', nativeMode: true, nativeProjectionVerified: true,
      nativeApprovalBound: true, nativeApprovalReceipt: 'delivered', cleanupOk: true,
    });
    expect(summary).not.toHaveProperty('duplicateResume');
    expect(JSON.stringify(summary)).not.toContain(deviceId);
  });
  it('omits native flags for a legacy case', () => {
    const summary = summarizeLiveTaskFailure({
      ok: false,
      cases: [{ kind: 'approved', ok: false, failureDetails: { substage: 'decision-resume-request', category: 'other', name: 'other' } }],
      failureDetails: { substage: 'decision-resume-request', category: 'other', name: 'other' },
      cleanup: { ok: true, tasksPaused: 1, runsStopped: 0, sessionsTerminal: 0, grantRevoked: true },
    });
    expect(summary).not.toHaveProperty('nativeMode');
    expect(summary).not.toHaveProperty('duplicateResume');
    expect(summary.substage).toBe('decision-resume-request');
  });
});

function storedRun(overrides: Record<string, unknown> = {}) {
  return {
    id: runId, thread: threadIri, status: 'waiting_input',
    metadata: {
      xpodRunProjection: projection,
      [RUN_APPROVAL_DELIVERY_METADATA]: {
        ...marker, bindings: { [approvalId]: approvalIri },
      },
    },
    ...overrides,
  };
}

function pendingRow(overrides: Record<string, unknown> = {}) {
  return {
    id: approvalId, session: sessionIri, thread: threadIri,
    toolCallId: approvalId, toolName: 'request_approval', target, action: 'http://www.w3.org/ns/odrl/2/write',
    risk: 'medium', assignedTo: webId, status: 'pending', ...overrides,
  };
}

function bound(overrides: Record<string, unknown> = {}): LiveTaskBoundApproval[] {
  return [{ approvalId, approvalIri, row: pendingRow(overrides) as never }];
}
