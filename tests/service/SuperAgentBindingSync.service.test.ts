import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SuperAgentAlignmentStatus,
  SuperAgentBindingStatus,
  superAgentBindingResourceId,
} from '@undefineds.co/models';
import type { ContinueExecutionResult } from '@undefineds.co/xpod-client';
import {
  SuperAgentBindingSync,
  type SuperAgentBindingEntry,
  type SuperAgentBindingPatch,
  type SuperAgentBindingStore,
} from '../../src/api/runs/SuperAgentBindingSync';
import {
  buildPodAuthorityAlignmentEnvelope,
  SUPERAGENT_ENVELOPE_MAX_CHARS,
} from '../../src/api/service/host-sessions';

const POD_IRI = 'https://id.example/bob/';
const WEB_ID = `${POD_IRI}profile/card#me`;
const DEVICE_ID = 'dev_mini';
const ROADMAP_URL = `${POD_IRI}projects/alpha/ROADMAP.md`;

const openSyncs: SuperAgentBindingSync[] = [];

afterEach(async () => {
  await Promise.all(openSyncs.splice(0).map((sync) => sync.close()));
});

function makeBinding(overrides: Partial<SuperAgentBindingEntry> = {}): SuperAgentBindingEntry {
  const sessionKey = overrides.sessionKey ?? 'hs_codex_1';
  return {
    id: overrides.id ?? superAgentBindingResourceId(sessionKey),
    sessionKey,
    harnessId: 'codex',
    deviceId: DEVICE_ID,
    nativeSessionId: '01a27d70-8a63-7ca1-ad5e-5d73af831658',
    title: 'SuperAgent mini',
    cwd: '/Users/bob/dev/app',
    status: SuperAgentBindingStatus.PROMOTED,
    alignmentStatus: SuperAgentAlignmentStatus.PENDING,
    authorityRoot: POD_IRI,
    roadmapUrl: ROADMAP_URL,
    ...overrides,
  };
}

function makeStore(initial: SuperAgentBindingEntry[]) {
  const rows = new Map(initial.map((row) => [row.id, { ...row }]));
  const updates: Array<{ id: string; patch: SuperAgentBindingPatch }> = [];

  const store: SuperAgentBindingStore = {
    async list() {
      return Array.from(rows.values(), (row) => ({ ...row }));
    },
    async updateById(id, patch) {
      updates.push({ id, patch: { ...patch } });
      const existing = rows.get(id);
      if (existing) {
        rows.set(id, {
          ...existing,
          ...patch,
        });
      }
    },
  };

  return { store, rows, updates };
}

function makeOkResult(overrides: Partial<Extract<ContinueExecutionResult, { ok: true }>> = {}): ContinueExecutionResult {
  return {
    ok: true,
    harnessId: 'codex',
    mode: 'resume',
    strategy: 'cli',
    nativeSessionId: '01a27d70-8a63-7ca1-ad5e-5d73af831658',
    replyText: 'Aligned',
    usedHandoff: false,
    dryRun: false,
    exitCode: 0,
    activeCheck: { active: false },
    command: { executable: 'codex', args: [] },
    ...overrides,
  } as ContinueExecutionResult;
}

function makeErrorResult(message: string, code: 'session_busy' | 'execution_failed' = 'execution_failed'): ContinueExecutionResult {
  if (code === 'session_busy') {
    return {
      ok: false,
      code: 'session_busy',
      status: 409,
      sessionStatus: 'active',
      suggestion: 'fork_or_wait',
      capabilities: { canTakeover: true, canFork: true },
      message,
      harnessId: 'codex',
      mode: 'resume',
      nativeSessionId: '01a27d70-8a63-7ca1-ad5e-5d73af831658',
    };
  }
  return {
    ok: false,
    code: 'execution_failed',
    status: 500,
    message,
    harnessId: 'codex',
    mode: 'resume',
    nativeSessionId: '01a27d70-8a63-7ca1-ad5e-5d73af831658',
  };
}

function noWsPodFetch() {
  return async () => (async () => new Response('', { status: 404 })) as typeof fetch;
}

describe('SuperAgentBindingSync', () => {
  it('executes pending promote locally and writes back aligned status, lastAlignedAt, and skillsChecksum', async () => {
    const fixedNow = new Date('2027-01-01T14:30:00.000Z');
    const binding = makeBinding();
    const { store, rows, updates } = makeStore([binding]);
    const execute = vi.fn(async (_entry: SuperAgentBindingEntry, _prompt: string) => makeOkResult());

    const sync = new SuperAgentBindingSync({
      login: { podIri: POD_IRI, webId: WEB_ID },
      deviceId: DEVICE_ID,
      podFetch: noWsPodFetch(),
      report: vi.fn(),
      store,
      execute,
      now: () => fixedNow,
      checkMs: 60_000,
    });
    openSyncs.push(sync);

    await sync.syncOnce();
    await vi.waitFor(() => expect(updates).toHaveLength(1));

    const expectedEnvelope = buildPodAuthorityAlignmentEnvelope({
      podUrl: POD_IRI,
      webId: WEB_ID,
      sessionKey: binding.sessionKey,
      harnessId: binding.harnessId,
      nativeSessionId: binding.nativeSessionId,
      deviceId: binding.deviceId,
      title: binding.title ?? undefined,
      cwd: binding.cwd ?? undefined,
      roadmapUrl: ROADMAP_URL,
    });

    expect(execute).toHaveBeenCalledTimes(1);
    const prompt = execute.mock.calls[0]![1];
    expect(prompt).toBe(expectedEnvelope.prompt);
    expect(prompt.length).toBeLessThanOrEqual(SUPERAGENT_ENVELOPE_MAX_CHARS);
    expect(prompt).toContain(ROADMAP_URL);
    expect(prompt).toContain('xpod head <path> --json');
    expect(prompt).not.toContain('xpod obj');
    expect(prompt).not.toContain('projects/linx-pod/');

    expect(updates[0]).toEqual({
      id: binding.id,
      patch: {
        alignmentStatus: SuperAgentAlignmentStatus.ALIGNED,
        lastAlignedAt: fixedNow,
        skillsChecksum: expectedEnvelope.skillsChecksum,
        alignmentError: null,
        updatedAt: fixedNow,
      },
    });
    expect(rows.get(binding.id)?.status).toBe(SuperAgentBindingStatus.PROMOTED);
    expect(rows.get(binding.id)?.alignmentStatus).toBe(SuperAgentAlignmentStatus.ALIGNED);
  });

  it('writes queued when continuation reports queued=true', async () => {
    const fixedNow = new Date('2027-01-01T14:31:00.000Z');
    const binding = makeBinding({ sessionKey: 'hs_queued' });
    const { store, updates } = makeStore([binding]);
    const execute = vi.fn(async () => makeOkResult({ queued: true, queuedMessageId: 'q_1' }));

    const sync = new SuperAgentBindingSync({
      login: { podIri: POD_IRI, webId: WEB_ID },
      deviceId: DEVICE_ID,
      podFetch: noWsPodFetch(),
      report: vi.fn(),
      store,
      execute,
      now: () => fixedNow,
    });
    openSyncs.push(sync);

    await sync.syncOnce();
    await vi.waitFor(() => expect(updates).toHaveLength(1));

    expect(updates[0]!.patch.alignmentStatus).toBe(SuperAgentAlignmentStatus.QUEUED);
    expect(updates[0]!.patch.lastAlignedAt).toEqual(fixedNow);
    expect(updates[0]!.patch.skillsChecksum).toMatch(/^sha256-[a-f0-9]{16}$/);
    expect(updates[0]!.patch.alignmentError).toBeNull();
  });

  it('writes failed with redacted alignmentError when continuation fails or is busy', async () => {
    const fixedNow = new Date('2027-01-01T14:32:00.000Z');
    const busyBinding = makeBinding({ sessionKey: 'hs_busy' });
    const errorBinding = makeBinding({ sessionKey: 'hs_err' });
    const { store, updates } = makeStore([busyBinding, errorBinding]);
    const execute = vi.fn(async (entry: SuperAgentBindingEntry) => {
      if (entry.sessionKey === 'hs_busy') {
        return makeErrorResult('Session busy with Bearer top_secret_token_999', 'session_busy');
      }
      throw new Error('Failed with sk-1234567890abcdef and ?token=abc123');
    });

    const sync = new SuperAgentBindingSync({
      login: { podIri: POD_IRI, webId: WEB_ID },
      deviceId: DEVICE_ID,
      podFetch: noWsPodFetch(),
      report: vi.fn(),
      store,
      execute,
      now: () => fixedNow,
    });
    openSyncs.push(sync);

    await sync.syncOnce();
    await vi.waitFor(() => expect(updates).toHaveLength(2));

    const busyUpdate = updates.find((u) => u.id === busyBinding.id)!;
    expect(busyUpdate.patch.alignmentStatus).toBe(SuperAgentAlignmentStatus.FAILED);
    expect(busyUpdate.patch.alignmentError).toContain('Bearer [REDACTED]');
    expect(busyUpdate.patch.alignmentError).not.toContain('top_secret_token_999');
    expect(busyUpdate.patch.lastAlignedAt).toBeUndefined();

    const errUpdate = updates.find((u) => u.id === errorBinding.id)!;
    expect(errUpdate.patch.alignmentStatus).toBe(SuperAgentAlignmentStatus.FAILED);
    expect(errUpdate.patch.alignmentError).not.toContain('sk-1234567890abcdef');
    expect(errUpdate.patch.alignmentError).not.toContain('abc123');
  });

  it('sends demotion notice on pending demote and updates alignmentStatus without clobbering status=demoted', async () => {
    const fixedNow = new Date('2027-01-01T14:33:00.000Z');
    const binding = makeBinding({
      sessionKey: 'hs_demote',
      status: SuperAgentBindingStatus.DEMOTED,
      alignmentStatus: SuperAgentAlignmentStatus.PENDING,
    });
    const { store, rows, updates } = makeStore([binding]);
    const execute = vi.fn(async (_entry: SuperAgentBindingEntry, _prompt: string) => makeOkResult());

    const sync = new SuperAgentBindingSync({
      login: { podIri: POD_IRI, webId: WEB_ID },
      deviceId: DEVICE_ID,
      podFetch: noWsPodFetch(),
      report: vi.fn(),
      store,
      execute,
      now: () => fixedNow,
    });
    openSyncs.push(sync);

    await sync.syncOnce();
    await vi.waitFor(() => expect(updates).toHaveLength(1));

    expect(execute).toHaveBeenCalledTimes(1);
    const notice = execute.mock.calls[0]![1];
    expect(notice).toContain('demoted');
    expect(notice).toContain('Stop acting as the Pod control plane');

    expect(updates[0]!.patch).not.toHaveProperty('status');
    expect(updates[0]!.patch.alignmentStatus).toBe(SuperAgentAlignmentStatus.ALIGNED);
    expect(rows.get(binding.id)?.status).toBe(SuperAgentBindingStatus.DEMOTED);
    expect(rows.get(binding.id)?.alignmentStatus).toBe(SuperAgentAlignmentStatus.ALIGNED);
  });

  it('ignores bindings belonging to other devices and already-settled bindings', async () => {
    const otherDevice = makeBinding({ sessionKey: 'hs_other', deviceId: 'dev_macbook' });
    const alreadyAligned = makeBinding({
      sessionKey: 'hs_done',
      alignmentStatus: SuperAgentAlignmentStatus.ALIGNED,
    });
    const { store, updates } = makeStore([otherDevice, alreadyAligned]);
    const execute = vi.fn(async () => makeOkResult());

    const sync = new SuperAgentBindingSync({
      login: { podIri: POD_IRI, webId: WEB_ID },
      deviceId: DEVICE_ID,
      podFetch: noWsPodFetch(),
      report: vi.fn(),
      store,
      execute,
    });
    openSyncs.push(sync);

    await sync.syncOnce();
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(execute).not.toHaveBeenCalled();
    expect(updates).toEqual([]);
  });

  it('rejects cross-origin or outside-Pod roadmapUrl without calling execute or leaking secrets', async () => {
    const crossOrigin = makeBinding({
      sessionKey: 'hs_evil_origin',
      roadmapUrl: 'https://evil.example/ROADMAP.md?token=leak_me',
    });
    const siblingPod = makeBinding({
      sessionKey: 'hs_evil_sibling',
      roadmapUrl: 'https://id.example/alice/projects/p/ROADMAP.md',
    });
    const { store, updates } = makeStore([crossOrigin, siblingPod]);
    const execute = vi.fn(async () => makeOkResult());

    const sync = new SuperAgentBindingSync({
      login: { podIri: POD_IRI, webId: WEB_ID },
      deviceId: DEVICE_ID,
      podFetch: noWsPodFetch(),
      report: vi.fn(),
      store,
      execute,
    });
    openSyncs.push(sync);

    await sync.syncOnce();
    await vi.waitFor(() => expect(updates).toHaveLength(2));

    expect(execute).not.toHaveBeenCalled();
    for (const update of updates) {
      expect(update.patch.alignmentStatus).toBe(SuperAgentAlignmentStatus.FAILED);
      expect(update.patch.alignmentError).toContain('Invalid roadmapUrl');
      expect(update.patch.alignmentError).not.toContain('leak_me');
    }
  });

  it('guides project discovery via xpod list projects/ when roadmapUrl is absent', async () => {
    const binding = makeBinding({ sessionKey: 'hs_no_roadmap', roadmapUrl: null });
    const { store, updates } = makeStore([binding]);
    const execute = vi.fn(async (_entry: SuperAgentBindingEntry, _prompt: string) => makeOkResult());

    const sync = new SuperAgentBindingSync({
      login: { podIri: POD_IRI, webId: WEB_ID },
      deviceId: DEVICE_ID,
      podFetch: noWsPodFetch(),
      report: vi.fn(),
      store,
      execute,
    });
    openSyncs.push(sync);

    await sync.syncOnce();
    await vi.waitFor(() => expect(updates).toHaveLength(1));

    const prompt = execute.mock.calls[0]![1];
    expect(prompt).toContain('xpod list projects/');
    expect(prompt).not.toContain('projects/linx-pod/');
    expect(prompt).not.toContain('xpod obj');
    expect(prompt).toContain('xpod head <path> --json');
  });

  it('serializes per-sessionKey execution and awaits in-flight work during close()', async () => {
    const binding = makeBinding({ sessionKey: 'hs_slow' });
    const { store, updates } = makeStore([binding]);
    let resolveRun!: () => void;
    let started = false;
    const execute = vi.fn(async () => {
      started = true;
      await new Promise<void>((resolve) => {
        resolveRun = resolve;
      });
      return makeOkResult();
    });

    const sync = new SuperAgentBindingSync({
      login: { podIri: POD_IRI, webId: WEB_ID },
      deviceId: DEVICE_ID,
      podFetch: noWsPodFetch(),
      report: vi.fn(),
      store,
      execute,
      checkMs: 10,
    });
    sync.start();

    await vi.waitFor(() => expect(started).toBe(true));
    // Trigger a concurrent pass while the first execution is still active.
    await sync.syncOnce();
    expect(execute).toHaveBeenCalledTimes(1);

    let closed = false;
    const closePromise = sync.close().then(() => {
      closed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(closed).toBe(false);

    resolveRun();
    await closePromise;
    expect(closed).toBe(true);
    expect(updates).toHaveLength(1);
    expect(updates[0]!.patch.alignmentStatus).toBe(SuperAgentAlignmentStatus.ALIGNED);
  });
});
