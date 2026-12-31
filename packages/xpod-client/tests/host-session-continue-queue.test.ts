import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PerSessionContinuationQueue } from '../src/host-sessions/continue-queue';
import {
  CodexContinuationAdapter,
  HostHarnessContinuationRegistry,
  executeContinuation,
  findOwningProcesses,
  redactCommandArgsForDisplay,
  type HostHarnessSessionContinuationAdapter,
} from '../src/host-sessions/continue';
import { executeHostRpc } from '../src/host-sessions/rpc-executor';

const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'xpod-b1-queue-test-'));

afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

function writeSessionFile(name: string, ageSeconds: number): string {
  const filePath = path.join(tmpDir, name);
  writeFileSync(filePath, '{"type":"session"}\n', 'utf8');
  const mtime = new Date(Date.now() - ageSeconds * 1_000);
  utimesSync(filePath, mtime, mtime);
  return filePath;
}

describe('PerSessionContinuationQueue', () => {
  it('strictly serializes tasks with the same sessionKey and cleans up idle entries', async () => {
    const queue = new PerSessionContinuationQueue();
    const events: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });

    const p1 = queue.enqueue('codex:s1', async () => {
      events.push('1:start');
      await firstGate;
      events.push('1:end');
      return 'one';
    });
    const p2 = queue.enqueue('codex:s1', async () => {
      events.push('2:start');
      events.push('2:end');
      return 'two';
    });

    await Promise.resolve();
    expect(events).toEqual(['1:start']);
    expect(queue.activeSessionCount).toBe(1);

    releaseFirst();
    expect(await Promise.all([p1, p2])).toEqual(['one', 'two']);
    expect(events).toEqual(['1:start', '1:end', '2:start', '2:end']);
    expect(queue.activeSessionCount).toBe(0);
  });

  it('runs different sessionKeys in parallel', async () => {
    const queue = new PerSessionContinuationQueue();
    let active = 0;
    let maxActive = 0;
    let releaseBoth!: () => void;
    const gate = new Promise<void>((resolve) => { releaseBoth = resolve; });

    const task = async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await gate;
      active -= 1;
    };

    const p1 = queue.enqueue('codex:a', task);
    const p2 = queue.enqueue('codex:b', task);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(maxActive).toBe(2);
    expect(queue.activeSessionCount).toBe(2);

    releaseBoth();
    await Promise.all([p1, p2]);
    expect(queue.activeSessionCount).toBe(0);
  });

  it('recovers cleanly after a rejected task and deletes the map entry after drain', async () => {
    const queue = new PerSessionContinuationQueue();
    const p1 = queue.enqueue('codex:err', async () => {
      throw new Error('boom');
    });
    const p2 = queue.enqueue('codex:err', async () => 'recovered');

    await expect(p1).rejects.toThrow('boom');
    expect(await p2).toBe('recovered');
    expect(queue.activeSessionCount).toBe(0);
  });
});

describe('redactCommandArgsForDisplay', () => {
  it('redacts inline --message= and -p= prompts without leaking raw prompt text', () => {
    expect(redactCommandArgsForDisplay(['queue', '--thread', 't1', '--message=-flag-test'], '-flag-test'))
      .toEqual(['queue', '--thread', 't1', '--message=<prompt-redacted>']);
    expect(redactCommandArgsForDisplay(['-p=super-secret-prompt', '--output-format', 'json'], 'super-secret-prompt'))
      .toEqual(['-p=<prompt-redacted>', '--output-format', 'json']);
  });
});

describe('CodexContinuationAdapter native queue continuation', () => {
  const threadId = '01a2cc35-cce2-79d0-b1ea-f8eae262fe1c';
  const msgId = '01a2cc36-05e6-7ba3-b294-61e016c1d7e0';

  it('uses codex queue with --message=<prompt> and redacts display args when daemon is running', async () => {
    const sourcePath = writeSessionFile('codex-active.jsonl', 2);
    const registry = new HostHarnessContinuationRegistry().register(
      new CodexContinuationAdapter({ isAppServerRunning: () => true }),
    );
    const seenArgs: string[][] = [];

    const result = await executeContinuation({
      harnessId: 'codex',
      nativeSessionId: threadId,
      prompt: '-flag-test',
      mode: 'resume',
      sourcePath,
      activeWithinSeconds: 60,
      registry,
      runner: async (input) => {
        expect(input.executable).toBe('codex');
        seenArgs.push(input.args);
        return {
          exitCode: 0,
          stdout: `Queued message ${msgId} for thread ${threadId}.\n`,
          stderr: '',
          timedOut: false,
        };
      },
    });

    expect(seenArgs).toEqual([['queue', '--thread', threadId, '--message=-flag-test']]);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(result.strategy).toBe('native-queue');
    expect(result.queued).toBe(true);
    expect(result.queuedMessageId).toBe(msgId);
    expect(result.newNativeSessionId).toBe(threadId);
    expect(result.replyText).toBe('');
    expect(result.command.args).toEqual(['queue', '--thread', threadId, '--message=<prompt-redacted>']);
  });

  it('returns 409 session_busy with canContinueWhileActive=false when daemon is down and file is active', async () => {
    const sourcePath = writeSessionFile('codex-busy.jsonl', 1);
    const registry = new HostHarnessContinuationRegistry().register(
      new CodexContinuationAdapter({ isAppServerRunning: () => false }),
    );
    let ran = false;

    const result = await executeContinuation({
      harnessId: 'codex',
      nativeSessionId: threadId,
      prompt: 'hello',
      mode: 'resume',
      sourcePath,
      activeWithinSeconds: 60,
      registry,
      runner: async () => {
        ran = true;
        throw new Error('must not run');
      },
    });

    expect(ran).toBe(false);
    expect(result.ok).toBe(false);
    if (result.ok || result.code !== 'session_busy') throw new Error('Expected session_busy');
    expect(result.status).toBe(409);
    expect(result.capabilities.canContinueWhileActive).toBe(false);
  });

  it('falls back to flag-injection-safe codex exec resume when session is idle and daemon is down', async () => {
    const sourcePath = writeSessionFile('codex-idle.jsonl', 300);
    const registry = new HostHarnessContinuationRegistry().register(
      new CodexContinuationAdapter({ isAppServerRunning: () => false }),
    );
    const seenArgs: string[][] = [];

    const result = await executeContinuation({
      harnessId: 'codex',
      nativeSessionId: threadId,
      prompt: '-not-a-flag',
      mode: 'resume',
      sourcePath,
      activeWithinSeconds: 30,
      registry,
      runner: async (input) => {
        seenArgs.push(input.args);
        return {
          exitCode: 0,
          stdout: [
            JSON.stringify({ type: 'thread.started', thread_id: threadId }),
            JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'idle ok' } }),
          ].join('\n'),
          stderr: '',
          timedOut: false,
        };
      },
    });

    expect(seenArgs).toEqual([['exec', 'resume', threadId, '--json', '--', '-not-a-flag']]);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(result.strategy).toBe('native-resume');
    expect(result.queued).toBeUndefined();
    expect(result.replyText).toBe('idle ok');
  });

  it('rejects codex queue confirmation when returned thread ID does not match', async () => {
    const sourcePath = writeSessionFile('codex-mismatch.jsonl', 1);
    const registry = new HostHarnessContinuationRegistry().register(
      new CodexContinuationAdapter({ isAppServerRunning: () => true }),
    );

    const result = await executeContinuation({
      harnessId: 'codex',
      nativeSessionId: threadId,
      prompt: 'hello',
      mode: 'resume',
      sourcePath,
      activeWithinSeconds: 60,
      registry,
      runner: async () => ({
        exitCode: 0,
        stdout: `Queued message ${msgId} for thread wrong-thread-id.\n`,
        stderr: '',
        timedOut: false,
      }),
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('Expected identity rejection');
    expect(result.code).toBe('session_identity_unconfirmed');
  });

  it('does not treat a quoted queue receipt inside codex exec resume JSONL as queued and still enforces thread.started identity', async () => {
    const sourcePath = writeSessionFile('codex-quoted-receipt.jsonl', 300);
    const registry = new HostHarnessContinuationRegistry().register(
      new CodexContinuationAdapter({ isAppServerRunning: () => false }),
    );
    const quotedText = 'Queued message 01a2-msg for thread 01a2-tid.';

    // Matching thread.started parses as normal replyText with queued undefined
    const okResult = await executeContinuation({
      harnessId: 'codex',
      nativeSessionId: threadId,
      prompt: 'quote it',
      mode: 'resume',
      sourcePath,
      activeWithinSeconds: 30,
      registry,
      runner: async () => ({
        exitCode: 0,
        stdout: [
          JSON.stringify({ type: 'thread.started', thread_id: threadId }),
          JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: quotedText } }),
        ].join('\n'),
        stderr: '',
        timedOut: false,
      }),
    });
    expect(okResult.ok).toBe(true);
    if (!okResult.ok) throw new Error(okResult.message);
    expect(okResult.strategy).toBe('native-resume');
    expect(okResult.queued).toBeUndefined();
    expect(okResult.queuedMessageId).toBeUndefined();
    expect(okResult.replyText).toBe(quotedText);

    // Mismatched thread.started MUST still reject with session_identity_unconfirmed
    const mismatchResult = await executeContinuation({
      harnessId: 'codex',
      nativeSessionId: threadId,
      prompt: 'quote it',
      mode: 'resume',
      sourcePath,
      activeWithinSeconds: 30,
      registry,
      runner: async () => ({
        exitCode: 0,
        stdout: [
          JSON.stringify({ type: 'thread.started', thread_id: 'wrong-thread-id' }),
          JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: quotedText } }),
        ].join('\n'),
        stderr: '',
        timedOut: false,
      }),
    });
    expect(mismatchResult.ok).toBe(false);
    if (mismatchResult.ok) throw new Error('Expected session_identity_unconfirmed');
    expect(mismatchResult.code).toBe('session_identity_unconfirmed');
  });

  it('does not match extra prose or warnings around a queued receipt line', () => {
    const adapter = new CodexContinuationAdapter({ isAppServerRunning: () => true });
    const noisy = `WARNING: something happened\nQueued message ${msgId} for thread ${threadId}.\nDone.`;
    const parsed = adapter.parseOutput(noisy);
    expect(parsed.queued).toBeUndefined();
    expect(parsed.queuedMessageId).toBeUndefined();
    expect(parsed.nativeSessionIdentityConfirmed).toBeUndefined();
    expect(parsed.replyText).toBe(noisy);
  });

  it('ignores parsed.queued and rejects spoofed queue receipt identity when strategy is not native-queue', async () => {
    const sourcePath = writeSessionFile('codex-nonqueue-strategy.jsonl', 300);
    const codexRegistry = new HostHarnessContinuationRegistry().register(
      new CodexContinuationAdapter({ isAppServerRunning: () => false }),
    );
    // Idle codex exec resume emitting a bare queue receipt string must NOT confirm identity or mark queued.
    const codexResult = await executeContinuation({
      harnessId: 'codex',
      nativeSessionId: threadId,
      prompt: 'hello',
      mode: 'resume',
      sourcePath,
      activeWithinSeconds: 30,
      registry: codexRegistry,
      runner: async () => ({
        exitCode: 0,
        stdout: `Queued message ${msgId} for thread ${threadId}.\n`,
        stderr: '',
        timedOut: false,
      }),
    });
    expect(codexResult.ok).toBe(false);
    if (codexResult.ok) throw new Error('Expected session_identity_unconfirmed');
    expect(codexResult.code).toBe('session_identity_unconfirmed');

    // Non-queue strategy without preservesNativeSessionIdentityOnResume must also strip queued/queuedMessageId.
    const customRegistry = new HostHarnessContinuationRegistry().register({
      harnessId: 'custom-nonqueue',
      supportsResume: true,
      supportsTakeover: false,
      supportsFork: false,
      buildCommand: (input) => ({
        harnessId: 'custom-nonqueue',
        strategy: 'native-resume',
        executable: 'custom',
        args: ['resume', input.nativeSessionId, input.prompt],
        prompt: input.prompt,
        usedHandoff: false,
      }),
      parseOutput: () => ({ replyText: 'ok', queued: true, queuedMessageId: 'should-strip' }),
    });
    const customResult = await executeContinuation({
      harnessId: 'custom-nonqueue',
      nativeSessionId: 'cust-1',
      prompt: 'hi',
      mode: 'resume',
      registry: customRegistry,
      runner: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    });
    expect(customResult.ok).toBe(true);
    if (!customResult.ok) throw new Error(customResult.message);
    expect(customResult.strategy).toBe('native-resume');
    expect(customResult.queued).toBeUndefined();
    expect(customResult.queuedMessageId).toBeUndefined();
  });

  it('forwards queued fields through executeHostRpc', async () => {
    const sourcePath = writeSessionFile('codex-rpc.jsonl', 1);
    const registry = new HostHarnessContinuationRegistry().register(
      new CodexContinuationAdapter({ isAppServerRunning: () => true }),
    );

    const rpcResult = await executeHostRpc(
      'continue',
      { harnessId: 'codex', nativeSessionId: threadId, prompt: 'rpc queue', mode: 'resume', sourcePath, activeWithinSeconds: 60 },
      {
        continuationRegistry: registry,
        runner: async () => ({
          exitCode: 0,
          stdout: `Queued message ${msgId} for thread ${threadId}.\n`,
          stderr: '',
          timedOut: false,
        }),
      },
    );

    expect(rpcResult.ok).toBe(true);
    if (!rpcResult.ok) throw new Error(rpcResult.error.message);
    expect(rpcResult.result).toEqual({
      replyText: '',
      newNativeSessionId: threadId,
      queued: true,
      queuedMessageId: msgId,
    });
  });

  it('supports executableAliases and requiresExternalOwnerCheckWhenActive generically', async () => {
    const pids = await findOwningProcesses({
      executable: 'agy',
      executableAliases: ['agy.real'],
      nativeSessionId: 'conv-alias-1',
      selfPid: 99999,
      parentPid: 99998,
      execCommand: async (file) => {
        if (file === 'ps') {
          return { stdout: '4321 /opt/agy/agy.real --resume conv-alias-1 -p hi\n' };
        }
        return { stdout: '' };
      },
    });
    expect(pids).toEqual([4321]);

    const sourcePath = writeSessionFile('serialized-active.jsonl', 1);
    const adapter: HostHarnessSessionContinuationAdapter = {
      harnessId: 'mock-serialized',
      supportsResume: true,
      supportsTakeover: true,
      supportsFork: true,
      supportsConcurrentContinue: true,
      requiresExternalOwnerCheckWhenActive: true,
      executableAliases: ['agy.real'],
      resolveCapabilities: () => ({ resumable: true, canTakeover: true, canFork: true, canContinueWhileActive: true }),
      buildCommand: (input) => ({
        harnessId: 'mock-serialized',
        strategy: input.sessionActive ? 'serialized-resume' : 'native-resume',
        executable: 'agy',
        args: ['--resume', input.nativeSessionId, '-p', input.prompt],
        prompt: input.prompt,
        usedHandoff: false,
      }),
      parseOutput: (stdout) => ({ replyText: stdout.trim() }),
    };
    const registry = new HostHarnessContinuationRegistry().register(adapter);

    const busy = await executeContinuation({
      harnessId: 'mock-serialized',
      nativeSessionId: 'conv-alias-1',
      prompt: 'hi',
      mode: 'resume',
      sourcePath,
      activeWithinSeconds: 60,
      registry,
      takeover: {
        findProcesses: async (input) => {
          expect(input.executableAliases).toEqual(['agy.real']);
          return [4321];
        },
      },
      runner: async () => {
        throw new Error('must not execute when external owner is alive');
      },
    });
    expect(busy.ok).toBe(false);
    if (busy.ok || busy.code !== 'session_busy') throw new Error('Expected session_busy');
    expect(busy.capabilities.canContinueWhileActive).toBe(false);

    const allowed = await executeContinuation({
      harnessId: 'mock-serialized',
      nativeSessionId: 'conv-alias-1',
      prompt: 'hi',
      mode: 'resume',
      sourcePath,
      activeWithinSeconds: 60,
      registry,
      takeover: { findProcesses: async () => [] },
      runner: async () => ({ exitCode: 0, stdout: 'serialized ok', stderr: '', timedOut: false }),
    });
    expect(allowed.ok).toBe(true);
    if (!allowed.ok) throw new Error(allowed.message);
    expect(allowed.strategy).toBe('serialized-resume');
    expect(allowed.replyText).toBe('serialized ok');
  });
});
