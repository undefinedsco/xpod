import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { afterAll, describe, expect, it, vi, type Mock } from 'vitest';
import type { AcpPermissionBridge } from '../../src/api/chatkit/runtime/AcpAgentRuntime';
import type { StoreContext } from '../../src/api/chatkit/store';
import type { AgentRuntimeEvent } from '../../src/api/runs/AgentRuntimeTypes';
import {
  AcpSessionHistoryReplay,
  type AcpSessionHistoryLimits,
  type AcpSessionHistoryReadResult,
} from '../../src/api/runs/AcpSessionHistoryReplay';
import type { AgentProcessPolicy } from '../../src/api/runs/AgentProcessSupervisor';
import {
  createReviewedAcpInstallation,
  reviewedClaudeAcpExecutor,
} from '../../src/api/runs/createReviewedAcpInstallation';
import type { LocalAcpInstallation } from '../../src/api/runs/InstalledAcpDevices';
import type { RunProjectionScope } from '../../src/api/runs/RunProjectionOutbox';
import { launchFixture } from '../helpers/fixtureAcpLaunch';

const testDataDir = path.join(process.cwd(), '.test-data/pi-acp-replay-display');
const historyFixture = path.join(process.cwd(), 'tests/fixtures/acp-history-agent.js');
const isPosix = process.platform !== 'win32';

const SECRETS = [
  'fixture-raw-input-secret',
  'fixture-raw-output-secret',
  'fixture-tool-content-secret',
  'fixture-secret-path',
  '/host/private',
  'checking the diff',
];

const scope: RunProjectionScope = {
  webId: 'https://id.example.test/owner#me',
  podIri: 'https://pod.example.test/owner/',
  deviceId: 'mini',
};

/** A reviewed Claude-shaped adapter that runs the history fixture in one mode. */
function historyExecutor(root: string, mode: string) {
  const adapter = path.join(root, 'claude-agent-acp');
  const cli = path.join(root, 'claude');
  const adapterBytes = `#!${process.execPath}\nprocess.argv.push(${JSON.stringify(mode)});\nrequire(${JSON.stringify(historyFixture)});\n`;
  fs.writeFileSync(adapter, adapterBytes, { mode: 0o755 });
  fs.writeFileSync(cli, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const pin = (executable: string) => ({
    executable, sha256: createHash('sha256').update(fs.readFileSync(executable)).digest('hex'),
  });
  return reviewedClaudeAcpExecutor({ adapter: pin(adapter), cli: pin(cli), version: 'acp-history-fixture 1.0.0' });
}

interface Harness {
  root: string;
  workspace: string;
  installed: LocalAcpInstallation;
  launch: Mock<[AgentProcessPolicy], ReturnType<typeof launchFixture>>;
  /** Native home of the last launched client; the agent keeps its own history there. */
  home(): string;
  turn(attemptId: string, permissionBridge?: AcpPermissionBridge): Promise<AgentRuntimeEvent[]>;
  read(attemptId: string, signal?: AbortSignal): Promise<AcpSessionHistoryReadResult>;
  close(): Promise<void>;
}

async function harness(mode: string, limits?: Partial<AcpSessionHistoryLimits>): Promise<Harness> {
  fs.mkdirSync(testDataDir, { recursive: true });
  const root = fs.mkdtempSync(path.join(testDataDir, 'reviewed-'));
  const workdir = path.join(root, 'approved-workspace');
  fs.mkdirSync(workdir);
  const reviewed = historyExecutor(root, mode);
  const workspace = new URL('work/', scope.podIri).href;
  const context = {
    auth: { type: 'solid', webId: scope.webId, authorizedPodUrl: scope.podIri },
  } as unknown as StoreContext;
  const launch = vi.fn((policy: AgentProcessPolicy) =>
    launchFixture({ ...policy, env: { HOME: policy.sessionDir } }));
  const installed = await createReviewedAcpInstallation({
    storageRoot: path.join(root, 'private'), executors: [reviewed],
    resolveWorkspace: async (request: { workspace: string }) => request.workspace === workspace ? { workdir } : undefined,
    resolveContext: async () => context,
    supervisor: { launch },
    sessionHistoryLimits: limits,
  });
  return {
    root, workspace, installed, launch,
    home: () => (launch.mock.calls.at(-1)![0] as AgentProcessPolicy).sessionDir,
    async turn(attemptId: string, permissionBridge?: AcpPermissionBridge) {
      const events: AgentRuntimeEvent[] = [];
      for await (const event of installed.registry.start({
        runId: attemptId, threadId: 'history-thread', prompt: 'native', conversation: [], context,
        config: { workspace, runner: { type: 'claude', protocol: 'acp' } },
        localExecution: { scope, requestId: attemptId, attemptId, permissionBridge },
      })) events.push(event);
      return events;
    },
    read: (attemptId: string, signal = new AbortController().signal) => installed.readSessionHistory!({
      scope, workspace, executor: 'claude', threadId: 'history-thread', runId: attemptId, attemptId, signal,
    }),
    async close() {
      await installed.close?.();
    },
  };
}

function lines(file: string): string[] {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
}

function methodCount(home: string, method: string): number {
  return lines(path.join(home, 'history-methods.log')).filter(line => line === method).length;
}

function loads(home: string): number {
  return lines(path.join(home, 'history-loads.log')).length;
}

describe('ACP display-only session history', () => {
  afterAll(() => {
    fs.rmSync(testDataDir, { recursive: true, force: true });
  });

  it('reduces only benign conversation text and tool labels from one replay', () => {
    const replay = new AcpSessionHistoryReplay('session-a');
    replay.accept('session/update', {
      sessionId: 'session-b',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'not mine' } },
    });
    replay.accept('session/request_permission', { sessionId: 'session-a' });
    for (const update of [
      { sessionUpdate: 'agent_thought_chunk', messageId: 'thought', content: { type: 'text', text: 'private reasoning' } },
      { sessionUpdate: 'plan', entries: [{ content: 'plan', status: 'pending' }] },
      { sessionUpdate: 'usage_update', used: 3, size: 10 },
      { sessionUpdate: 'current_mode_update', currentModeId: 'plan' },
    ]) {
      replay.accept('session/update', { sessionId: 'session-a', update });
    }
    replay.accept('session/update', {
      sessionId: 'session-a',
      update: { sessionUpdate: 'user_message_chunk', messageId: 'u', content: { type: 'text', text: 'hi' } },
    });
    replay.accept('session/update', {
      sessionId: 'session-a',
      update: { sessionUpdate: 'agent_message_chunk', messageId: 'a', content: { type: 'text', text: 'hello ' } },
    });
    replay.accept('session/update', {
      sessionId: 'session-a',
      update: { sessionUpdate: 'agent_message_chunk', messageId: 'a', content: { type: 'text', text: 'there' } },
    });
    expect(replay.snapshot()).toEqual({ status: 'collecting', items: [] });

    replay.accept('session/update', {
      sessionId: 'session-a',
      update: {
        sessionUpdate: 'tool_call', toolCallId: 'tool-1', title: 'Edit file', kind: 'edit', status: 'pending',
        rawInput: { secret: 'raw-input' }, rawOutput: 'raw-output',
        content: [{ type: 'text', text: 'tool-content' }], locations: [{ path: '/host/private/path' }],
      },
    });
    replay.accept('session/update', {
      sessionId: 'session-a',
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', status: 'completed' },
    });
    replay.complete();
    replay.accept('session/update', {
      sessionId: 'session-a',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'after seal' } },
    });

    const snapshot = replay.snapshot();
    expect(snapshot.status).toBe('complete');
    expect(snapshot.items).toEqual([
      { kind: 'user_text', text: 'hi' },
      { kind: 'agent_text', text: 'hello there' },
      { kind: 'tool', toolCallId: 'tool-1', title: 'Edit file', toolKind: 'edit', status: 'completed' },
    ]);
    expect(JSON.stringify(snapshot)).not.toContain('raw-input');
    expect(JSON.stringify(snapshot)).not.toContain('private reasoning');
  });

  it('keeps separate same-speaker messages and counts escaped chunks against the total byte budget', () => {
    const replay = new AcpSessionHistoryReplay('s', { limits: { maxBytes: 110 } });
    const chunk = (messageId: string, text: string) => replay.accept('session/update', {
      sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text } },
    });
    chunk('first', 'one');
    chunk('second', 'two');
    for (let i = 0; i < 20; i++) chunk('second', '\n\n');
    replay.complete();
    const { status, items } = replay.snapshot();
    expect(status).toBe('truncated');
    expect(items).toHaveLength(2);
    expect(items[0]).toEqual({ kind: 'agent_text', text: 'one' });
    expect(items[1]).toMatchObject({ kind: 'agent_text', text: expect.stringMatching(/^two\n/) });
    expect(items.reduce((total, item) => total + Buffer.byteLength(JSON.stringify(item)), 0)).toBeLessThanOrEqual(110);
  });

  it('bounds the in-memory snapshot and discards every partial item on failure', () => {
    const limited = new AcpSessionHistoryReplay('session-a', { limits: { maxItems: 2, maxBytes: 1024, maxTextBytes: 8 } });
    for (let index = 0; index < 5; index += 1) {
      limited.accept('session/update', {
        sessionId: 'session-a',
        update: {
          sessionUpdate: index % 2 === 0 ? 'user_message_chunk' : 'agent_message_chunk',
          content: { type: 'text', text: `message-${index}` },
        },
      });
    }
    limited.complete();
    const bounded = limited.snapshot();
    expect(bounded.status).toBe('truncated');
    expect(bounded.items).toHaveLength(2);
    for (const item of bounded.items) {
      expect(Buffer.byteLength((item as { text: string }).text)).toBeLessThanOrEqual(8);
    }

    const live = new AcpSessionHistoryReplay('session-a');
    live.accept('session/update', {
      sessionId: 'session-a',
      update: { sessionUpdate: 'agent_message_chunk', messageId: 'm', content: { type: 'text', text: 'history text' } },
    });
    live.sealForLiveTurn();
    // A live turn keeps only the message ids for late-copy filtering; it never
    // retains replayed text for the rest of the turn.
    expect(live.snapshot()).toEqual({ status: 'complete', items: [] });
    expect(live.isReplayedLiveUpdate({ messageId: 'm' })).toBe(true);
    expect(live.isReplayedLiveUpdate({ messageId: 'other' })).toBe(false);

    const failed = new AcpSessionHistoryReplay('session-a');
    failed.accept('session/update', {
      sessionId: 'session-a',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial' } },
    });
    failed.fail();
    expect(failed.snapshot()).toEqual({ status: 'failed', items: [] });
  });

  it.skipIf(!isPosix)('reads the bound native session on demand and returns display items only', async () => {
    const h = await harness('normal');
    try {
      expect(await h.turn('first')).toEqual([{ type: 'text', text: 'live:native' }]);
      const home = h.home();
      const result = await h.read('first');
      expect(result.status).toBe('complete');
      expect(result.items).toEqual([
        { kind: 'user_text', text: 'what changed?' },
        { kind: 'agent_text', text: 'I edited the file.' },
        { kind: 'tool', toolCallId: 'tool-history-1', title: 'Edit workspace file', toolKind: 'edit', status: 'completed' },
      ]);
      const serialized = JSON.stringify(result.items);
      for (const secret of SECRETS) expect(serialized).not.toContain(secret);
      // The native session id is server-side only and never reaches display data.
      expect(JSON.stringify(result)).not.toContain('history-session-1');
      expect(fs.readFileSync(path.join(home, 'native-session.json'), 'utf8')).toContain('history-session-1');
    } finally {
      await h.close();
      fs.rmSync(h.root, { recursive: true, force: true });
    }
  }, 25_000);

  it.skipIf(!isPosix)('asks the client for every read and cannot replay a deleted session from a cache', async () => {
    const h = await harness('normal');
    try {
      await h.turn('first');
      expect((await h.read('first')).status).toBe('complete');
      expect(loads(h.home())).toBe(1);

      // The native agent deletes its own durable session. Xpod keeps no copy, so
      // the next explicit read must consult the client again and fail.
      fs.rmSync(path.join(h.home(), 'native-session.json'), { force: true });
      expect(await h.read('first')).toMatchObject({ status: 'unavailable', items: [] });
      expect(loads(h.home())).toBe(2);
      const nativeHome = h.home();
      const beforeRead = h.launch.mock.calls.length;
      fs.rmSync(nativeHome, { recursive: true });
      expect(await h.read('first')).toMatchObject({ status: 'unavailable', items: [] });
      expect(fs.existsSync(nativeHome)).toBe(false);
      expect(h.launch.mock.calls.length).toBe(beforeRead);
    } finally {
      await h.close();
      fs.rmSync(h.root, { recursive: true, force: true });
    }
  }, 25_000);

  it.skipIf(!isPosix)('reports a resume-only agent as unsupported without pretending the history is empty', async () => {
    const h = await harness('resume-only');
    try {
      await h.turn('first');
      const result = await h.read('first');
      expect(result.status).toBe('unsupported');
      expect(result.items).toEqual([]);
      expect(result.reason).toContain('resume');
      // `session/resume` never replays, so no load was written.
      expect(loads(h.home())).toBe(0);
    } finally {
      await h.close();
      fs.rmSync(h.root, { recursive: true, force: true });
    }
  }, 25_000);

  it.skipIf(!isPosix)('returns missing for an unknown or replaced attempt and never launches the agent', async () => {
    const h = await harness('normal');
    try {
      await h.turn('first');
      const launched = h.launch.mock.calls.length;
      expect(await h.read('never-claimed')).toMatchObject({ status: 'missing', items: [] });
      expect(await h.read('')).toMatchObject({ status: 'missing', items: [] });
      expect(h.launch.mock.calls).toHaveLength(launched);

      await h.turn('second');
      // The first attempt is no longer the live binding; its history must never
      // be shown as the second attempt's conversation.
      expect(await h.read('first')).toMatchObject({ status: 'missing', items: [] });
      expect(h.launch.mock.calls).toHaveLength(launched + 1);
    } finally {
      await h.close();
      fs.rmSync(h.root, { recursive: true, force: true });
    }
  }, 25_000);

  it.skipIf(!isPosix)('never prompts, creates a session or grants a historical tool approval', async () => {
    const h = await harness('normal');
    const requestPermission = vi.fn(() => ({ outcome: 'cancelled' as const }));
    try {
      await h.turn('first', { requestPermission });
      const home = h.home();
      const loaded = loads(home);
      expect((await h.read('first')).status).toBe('complete');
      expect(loads(home)).toBe(loaded + 1);
      // The read's client wrote initialize + session/load only. The single
      // session/new and session/prompt belong to the earlier live turn.
      expect(methodCount(home, 'session/new')).toBe(1);
      expect(methodCount(home, 'session/prompt')).toBe(1);
      expect(requestPermission).not.toHaveBeenCalled();
    } finally {
      await h.close();
      fs.rmSync(h.root, { recursive: true, force: true });
    }
  }, 25_000);

  it.skipIf(!isPosix)('drops the partial replay and reports unavailable when the client cannot load', async () => {
    const h = await harness('fail-load');
    try {
      await h.turn('first');
      expect(await h.read('first')).toMatchObject({ status: 'unavailable', items: [] });
    } finally {
      await h.close();
      fs.rmSync(h.root, { recursive: true, force: true });
    }
  }, 25_000);

  it.skipIf(!isPosix)('drops the snapshot when the caller cancels the read', async () => {
    const h = await harness('normal');
    try {
      await h.turn('first');
      const launched = h.launch.mock.calls.length;
      const loaded = loads(h.home());
      const controller = new AbortController();
      controller.abort();
      expect(await h.read('first', controller.signal)).toMatchObject({ status: 'unavailable', items: [] });
      expect(h.launch.mock.calls).toHaveLength(launched);
      expect(loads(h.home())).toBe(loaded);
    } finally {
      await h.close();
      fs.rmSync(h.root, { recursive: true, force: true });
    }
  }, 25_000);

  it.skipIf(!isPosix)('keeps a late replay copy of an already displayed message off the live turn', async () => {
    const h = await harness('late-replay');
    try {
      expect(await h.turn('first')).toEqual([{ type: 'text', text: 'live:native' }]);
      // The second turn loads the native session: the agent replays the whole
      // conversation and then repeats `msg-history-agent` after the load result.
      // That repeat was already delivered as history, so the live turn must not
      // show it as a new assistant message.
      expect(await h.turn('second')).toEqual([{ type: 'text', text: 'live:native' }]);
      const result = await h.read('second');
      expect(result.status).toBe('complete');
      expect(result.items).toContainEqual({ kind: 'agent_text', text: 'I edited the file.' });
    } finally {
      await h.close();
      fs.rmSync(h.root, { recursive: true, force: true });
    }
  }, 25_000);

  it.skipIf(!isPosix)('discards a partial replay when the read is interrupted mid-load', async () => {
    const h = await harness('slow-replay');
    try {
      await h.turn('first');
      const controller = new AbortController();
      const reading = h.read('first', controller.signal);
      // The fixture has already sent one history update and is paused before
      // the rest of the replay, so the reducer holds partial display items when
      // the caller cancels.
      setTimeout(() => controller.abort(), 200);
      const result = await reading;
      // The read reached the client's load, so the partial history really was
      // in memory; the cancellation cleared it.
      expect(loads(h.home())).toBe(1);
      expect(methodCount(h.home(), 'session/load')).toBe(1);
      expect(result).toMatchObject({ status: 'unavailable', items: [] });
      expect(result.reason).toContain('cancelled');
    } finally {
      await h.close();
      fs.rmSync(h.root, { recursive: true, force: true });
    }
  }, 25_000);

  it.skipIf(!isPosix)('discards a completed replay when the attempt is replaced mid-read', async () => {
    const h = await harness('slow-replay');
    try {
      await h.turn('first');
      const reading = h.read('first');
      // While the first attempt's replay is still streaming, a new attempt
      // claims the conversation. Its history must not be returned for the old
      // attempt even though the agent answered successfully.
      await new Promise(resolve => setTimeout(resolve, 150));
      await h.turn('second');
      expect(await reading).toMatchObject({ status: 'unavailable', items: [] });
    } finally {
      await h.close();
      fs.rmSync(h.root, { recursive: true, force: true });
    }
  }, 25_000);

  it.skipIf(!isPosix)('marks a conversation longer than the display limit as truncated', async () => {
    const h = await harness('normal', { maxItems: 1 });
    try {
      await h.turn('first');
      const result = await h.read('first');
      expect(result.status).toBe('truncated');
      expect(result.items).toHaveLength(1);
    } finally {
      await h.close();
      fs.rmSync(h.root, { recursive: true, force: true });
    }
  }, 25_000);
});
