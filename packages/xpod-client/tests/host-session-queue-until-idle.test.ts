import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PerSessionContinuationQueue } from '../src/host-sessions/continue-queue';
import {
  ClaudeCodeContinuationAdapter,
  CodexContinuationAdapter,
  AntigravityContinuationAdapter,
  executeContinuation,
  HostHarnessContinuationRegistry,
  type ContinueCommandRunner,
  type HostHarnessSessionContinuationAdapter,
} from '../src/host-sessions/continue';

const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'xpod-queue-idle-test-'));
afterAll(() => rmSync(tmpDir, { recursive: true, force: true }));

function touch(filePath: string, atMs: number): void {
  const d = new Date(atMs);
  utimesSync(filePath, d, d);
}

function makeSession(name: string, mtimeMs: number): string {
  const filePath = path.join(tmpDir, name);
  writeFileSync(filePath, '{"type":"user"}\n', 'utf8');
  touch(filePath, mtimeMs);
  return filePath;
}

function fakeClock(startMs: number) {
  let t = startMs;
  const sleeps: number[] = [];
  return {
    now: () => t,
    advance: (ms: number) => { t += ms; },
    sleeps,
    sleep: async (ms: number) => { sleeps.push(ms); t += ms; },
  };
}

const okRunner = (calls: string[][]): ContinueCommandRunner => async (input) => {
  calls.push([input.executable, ...input.args]);
  return { exitCode: 0, stdout: JSON.stringify({ type: 'result', result: 'done', session_id: 'sid-1' }), stderr: '', timedOut: false };
};

function createQueueOptInRegistry(): HostHarnessContinuationRegistry {
  const optInAdapter: HostHarnessSessionContinuationAdapter = {
    harnessId: 'queue-test',
    supportsResume: true,
    supportsTakeover: true,
    supportsFork: true,
    supportsQueueUntilIdle: true,
    resolveCapabilities: () => ({ resumable: true, canTakeover: true, canFork: true, canQueueUntilIdle: true }),
    buildCommand: (input) => ({
      harnessId: 'queue-test',
      strategy: 'native-resume',
      executable: 'queue-test',
      args: ['--resume', input.nativeSessionId, '--', input.prompt],
      prompt: input.prompt,
      usedHandoff: false,
    }),
    parseOutput: (stdout) => ({ replyText: stdout }),
  };
  return new HostHarnessContinuationRegistry().register(optInAdapter);
}

describe('Claude single-owner capability disables queue-until-idle', () => {
  it('disables canQueueUntilIdle for Claude normal and bridge sessions; bridge also disables resumable and canTakeover', () => {
    const adapter = new ClaudeCodeContinuationAdapter();
    expect(adapter.supportsQueueUntilIdle).toBe(false);
    expect(adapter.requiresExternalOwnerCheckOnResume).toBe(true);
    expect(adapter.resolveCapabilities({ sourcePath: '/h/.claude/projects/-r/a.jsonl' })).toMatchObject({ resumable: true, canTakeover: true, canQueueUntilIdle: false });
    expect(adapter.resolveCapabilities({ sourcePath: '/h/.claude/projects/bridge-cse_01Kd/a.jsonl' })).toMatchObject({ resumable: false, canTakeover: false, canQueueUntilIdle: false });
  });

  it('puts the prompt after a -- separator so it cannot be parsed as a flag', () => {
    const spec = new ClaudeCodeContinuationAdapter().buildCommand({ nativeSessionId: 'abc', prompt: '--dangerously-skip-permissions', mode: 'resume' });
    expect(spec.args.slice(-2)).toEqual(['--', '--dangerously-skip-permissions']);
    expect(spec.args.indexOf('--')).toBeGreaterThan(spec.args.indexOf('-p'));
  });
});

describe('executeContinuation queue-until-idle (generic opt-in contract)', () => {
  it('waits while busy, then runs once idle (never kills anything)', async () => {
    const clock = fakeClock(Date.now());
    const sourcePath = makeSession('wait-idle.jsonl', clock.now() - 5_000);
    const calls: string[][] = [];
    let killed = 0;
    const result = await executeContinuation({
      harnessId: 'queue-test',
      nativeSessionId: 'wait-idle',
      prompt: 'hello from phone',
      sourcePath,
      activeWithinSeconds: 30,
      registry: createQueueOptInRegistry(),
      queue: new PerSessionContinuationQueue(),
      runner: okRunner(calls),
      takeover: { killProcess: () => { killed += 1; } },
      queueUntilIdle: { sleep: clock.sleep, now: clock.now, pollIntervalMs: 5_000 },
    });
    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(clock.sleeps.length).toBeGreaterThanOrEqual(5);
    expect(killed).toBe(0);
  });

  it('returns 409 session_busy with canQueueUntilIdle after max wait', async () => {
    const clock = fakeClock(Date.now());
    const sourcePath = makeSession('timeout.jsonl', clock.now());
    const calls: string[][] = [];
    // Session keeps being written: every poll refreshes mtime.
    const sleep = async (ms: number) => { clock.advance(ms); touch(sourcePath, clock.now()); };
    const result = await executeContinuation({
      harnessId: 'queue-test',
      nativeSessionId: 'timeout',
      prompt: 'never sent',
      sourcePath,
      activeWithinSeconds: 30,
      registry: createQueueOptInRegistry(),
      queue: new PerSessionContinuationQueue(),
      runner: okRunner(calls),
      queueUntilIdle: { sleep, now: clock.now, maxWaitMs: 20_000, pollIntervalMs: 5_000 },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(409);
      expect(result.code).toBe('session_busy');
      expect((result as { capabilities?: { canQueueUntilIdle?: boolean } }).capabilities?.canQueueUntilIdle).toBe(true);
      expect(result.message).toContain('queued for idle');
    }
    expect(calls).toHaveLength(0);
  });

  it('keeps waiting when the session becomes busy again before spawn', async () => {
    const clock = fakeClock(Date.now());
    const sourcePath = makeSession('rebusy.jsonl', clock.now() - 28_000);
    const calls: string[][] = [];
    let polls = 0;
    const sleep = async (ms: number) => {
      clock.advance(ms);
      polls += 1;
      // First poll would have become idle (>30s); a new turn starts instead.
      if (polls === 1) touch(sourcePath, clock.now());
    };
    const result = await executeContinuation({
      harnessId: 'queue-test',
      nativeSessionId: 'rebusy',
      prompt: 'hi',
      sourcePath,
      activeWithinSeconds: 30,
      registry: createQueueOptInRegistry(),
      queue: new PerSessionContinuationQueue(),
      runner: okRunner(calls),
      queueUntilIdle: { sleep, now: clock.now, pollIntervalMs: 10_000 },
    });
    expect(result.ok).toBe(true);
    expect(polls).toBeGreaterThanOrEqual(4); // 1 busy-again + >=30s of quiet
    expect(calls).toHaveLength(1);
  });

  it('serializes two concurrent calls for the same session', async () => {
    const clock = fakeClock(Date.now());
    const sourcePath = makeSession('serial.jsonl', clock.now() - 1_000);
    const events: string[] = [];
    let running = 0;
    let maxRunning = 0;
    const runner: ContinueCommandRunner = async (input) => {
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      events.push(`start:${input.args.at(-1)}`);
      await new Promise((r) => setTimeout(r, 10));
      events.push(`end:${input.args.at(-1)}`);
      running -= 1;
      return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false };
    };
    const queue = new PerSessionContinuationQueue();
    const base = {
      harnessId: 'queue-test',
      nativeSessionId: 'serial',
      sourcePath,
      activeWithinSeconds: 30,
      registry: createQueueOptInRegistry(),
      queue,
      runner,
      queueUntilIdle: { sleep: clock.sleep, now: clock.now, pollIntervalMs: 10_000 },
    };
    const [a, b] = await Promise.all([
      executeContinuation({ ...base, prompt: 'A' }),
      executeContinuation({ ...base, prompt: 'B' }),
    ]);
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    expect(maxRunning).toBe(1);
    expect(events).toEqual(['start:A', 'end:A', 'start:B', 'end:B']);
  });

  it('does not wait for adapters without canQueueUntilIdle (Codex without daemon, AGY app-only stay fail-closed)', async () => {
    const sourcePath = makeSession('codex-busy.jsonl', Date.now() - 1_000);
    const calls: string[][] = [];
    const result = await executeContinuation({
      harnessId: 'codex',
      nativeSessionId: 'codex-busy',
      prompt: 'x',
      sourcePath,
      activeWithinSeconds: 30,
      queue: new PerSessionContinuationQueue(),
      runner: okRunner(calls),
      registry: new HostHarnessContinuationRegistry().register(new CodexContinuationAdapter({ isAppServerRunning: () => false })),
      queueUntilIdle: { sleep: async () => { throw new Error('must not wait'); } },
    });
    // Codex without an app-server socket is 409 and never waited.
    expect(new CodexContinuationAdapter({ isAppServerRunning: () => false }).supportsQueueUntilIdle).toBeUndefined();
    expect(new AntigravityContinuationAdapter().supportsQueueUntilIdle).toBeUndefined();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe(409);
    expect(calls).toHaveLength(0);
  });
});
