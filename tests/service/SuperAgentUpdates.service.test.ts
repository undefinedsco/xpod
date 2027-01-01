import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SuperAgentUpdates, type LocalSessions } from '../../src/api/runs/SuperAgentUpdates';

const podIri = 'https://id.example/bob/';
const roadmapUrl = `${podIri}projects/p/ROADMAP.md`;
const first = { sessionKey: 'hs_1', harnessId: 'claude-code', nativeSessionId: 'aaaaaaaa-1111', deviceId: 'mini', roadmapUrl };
const second = { sessionKey: 'hs_2', harnessId: 'codex', nativeSessionId: 'bbbbbbbb-2222', deviceId: 'mini', roadmapUrl };
const elsewhere = { sessionKey: 'hs_3', harnessId: 'codex', nativeSessionId: 'cccccccc-3333', deviceId: 'macbook', roadmapUrl };

let root: string;
const open: SuperAgentUpdates[] = [];
beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), 'superagent-updates-')); });
afterEach(async () => {
  await Promise.all(open.splice(0).map(async updates => updates.close()));
  await rm(root, { recursive: true, force: true });
});

function machine(promoted = [ first, second, elsewhere ]) {
  const state = { text: '# Roadmap\n| old | `aaaaaaaa` |', busy: false, worked: {} as Record<string, number>, now: 10_000_000, reads: 0 };
  const told: Array<[ string, string ]> = [];
  const podReads: string[] = [];
  const sessions: LocalSessions = {
    workedAt: async ({ sessionKey }) => state.worked[sessionKey],
    tell: async ({ sessionKey }, prompt) => { told.push([ sessionKey, prompt ]); return !state.busy; },
  };
  const podFetch = async () => (async (input: URL | RequestInfo, init?: RequestInit) => {
    if (init?.method === 'POST') return new Response('', { status: 404 });
    podReads.push(String(input));
    state.reads += 1;
    return new Response(state.text);
  }) as typeof globalThis.fetch;
  const begin = async () => {
    const updates = new SuperAgentUpdates({
      login: { podIri, webId: `${podIri}profile/card#me` }, root, deviceId: 'mini',
      podFetch, report: vi.fn(), promoted: async () => promoted, sessions, now: () => state.now, checkMs: 5, settleMs: 5,
    });
    open.push(updates);
    updates.start();
    return updates;
  };
  /** Long enough for a change to be noticed, collected and told. */
  const settled = async () => { const { reads } = state; await vi.waitFor(() => expect(state.reads).toBeGreaterThan(reads + 5)); };
  return { state, told, podReads, begin, settled };
}

describe('changes of the roadmap', () => {
  it('reach only the session of this machine that a changed line names', async () => {
    const { state, told, begin, settled } = machine();
    await begin();
    await settled();
    expect(told).toEqual([]);
    state.text += '\n| review | `bbbbbbbb` fix this |\n| other | `cccccccc` |\n| nobody |';
    await settled();
    expect(told).toHaveLength(1);
    expect(told[0][0]).toBe('hs_2');
    expect(told[0][1]).toContain('| review | `bbbbbbbb` fix this |');
    expect(told[0][1]).not.toMatch(/old|cccccccc|nobody/);
  });

  it('do not come back to the session that made them', async () => {
    const { state, told, begin, settled } = machine();
    await begin();
    await settled();
    state.worked = { hs_1: state.now - 1_000 };
    state.text += '\n| mine | `aaaaaaaa` done |\n| yours | `bbbbbbbb` |';
    await settled();
    expect(told.map(([ session ]) => session)).toEqual([ 'hs_2' ]);
  });

  it('are kept together while a session was told a moment ago', async () => {
    const { state, told, begin, settled } = machine();
    await begin();
    await settled();
    state.text += '\n| one | `aaaaaaaa` |';
    await settled();
    state.text += '\n| two | `aaaaaaaa` |';
    await settled();
    state.text += '\n| three | `aaaaaaaa` |';
    await settled();
    expect(told).toHaveLength(1);
    state.now += 600_000;
    await settled();
    expect(told).toHaveLength(2);
    expect(told[1][1]).toMatch(/two[\s\S]*three/);
    expect(told[1][1]).not.toContain('| one |');
  });

  it('are told later to a session that was busy, also after a restart', async () => {
    const { state, told, begin, settled } = machine();
    const updates = await begin();
    await settled();
    state.busy = true;
    state.text += '\n| one | `aaaaaaaa` |';
    await settled();
    expect(told).toHaveLength(1);
    await updates.close();
    state.busy = false;
    state.now += 600_000;
    await begin();
    await settled();
    expect(told).toHaveLength(2);
    expect(told[1][1]).toContain('| one |');
    state.now += 600_000;
    await settled();
    expect(told).toHaveLength(2);
  });

  it('are noticed when they were made while the worker was off', async () => {
    const { state, told, begin, settled } = machine();
    const updates = await begin();
    await settled();
    await updates.close();
    state.text += '\n| one | `aaaaaaaa` |';
    await begin();
    await settled();
    expect(told.map(([ session ]) => session)).toEqual([ 'hs_1' ]);
  });

  it('are not read from outside the owner\'s Pod', async () => {
    const { podReads, begin } = machine([ { ...first, roadmapUrl: 'https://elsewhere.example/ROADMAP.md' } ]);
    await begin();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(podReads).toEqual([]);
  });
});
