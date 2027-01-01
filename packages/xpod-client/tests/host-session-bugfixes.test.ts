import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildAugmentedCliEnv,
  ClaudeCodeSessionScanner,
  CodexContinuationAdapter,
  executeContinuation,
  HostHarnessContinuationRegistry,
} from '../src/host-sessions/index.js';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('host-session mobile handoff bug fixes', () => {
  it('augments minimal daemon PATH with standard CLI bin directories without duplicating existing entries', () => {
    const fakeHome = '/Users/example';
    const env = buildAugmentedCliEnv(
      { PATH: '/usr/bin:/bin:/Users/example/.local/bin' },
      fakeHome,
    );
    const parts = (env.PATH ?? '').split(path.delimiter);
    expect(parts.filter((p) => p === path.join(fakeHome, '.local/bin'))).toHaveLength(1);
    expect(parts).toContain(path.join(fakeHome, '.bun/bin'));
    expect(parts).toContain(path.join(fakeHome, '.npm-global/bin'));
    expect(parts).toContain('/opt/homebrew/bin');
    expect(parts).toContain('/usr/local/bin');
    expect(parts.slice(0, 2)).toEqual(['/usr/bin', '/bin']);
  });

  it('strips <task-notification> and <system-reminder> XML wrappers from Claude Code user messages', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xpod-claude-xml-'));
    tempDirs.push(root);
    const projectDir = path.join(root, '.claude', 'projects', 'demo');
    await import('node:fs/promises').then((fs) => fs.mkdir(projectDir, { recursive: true }));
    const filePath = path.join(projectDir, 'sess-xml-1.jsonl');
    const lines = [
      JSON.stringify({
        type: 'user',
        uuid: 'u1',
        sessionId: 'sess-xml-1',
        timestamp: '2027-01-01T01:00:00.000Z',
        cwd: '/Users/example/repo',
        message: { role: 'user', content: 'Hello real prompt' },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'u2',
        sessionId: 'sess-xml-1',
        timestamp: '2027-01-01T01:00:05.000Z',
        message: {
          role: 'user',
          content: '<task-notification>\n<task-id>t1</task-id>\n<status>completed</status>\n</task-notification>',
        },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'u3',
        sessionId: 'sess-xml-1',
        timestamp: '2027-01-01T01:00:06.000Z',
        message: {
          role: 'user',
          content: '</task-notification>',
        },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'u4',
        sessionId: 'sess-xml-1',
        timestamp: '2027-01-01T01:00:07.000Z',
        message: {
          role: 'user',
          content: '<system-reminder>internal note</system-reminder>\nKeep this text',
        },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'a1',
        sessionId: 'sess-xml-1',
        timestamp: '2027-01-01T01:00:08.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
      }),
    ];
    await writeFile(filePath, `${lines.join('\n')}\n`, 'utf8');

    const scanner = new ClaudeCodeSessionScanner();
    const sessions = await scanner.scan({ homeDir: root, withMessages: true, maxMessages: 20 });
    expect(sessions).toHaveLength(1);
    const userMessages = (sessions[0]!.messages ?? []).filter((m) => m.role === 'user');
    expect(userMessages.map((m) => m.content)).toEqual([
      'Hello real prompt',
      'Keep this text',
    ]);
  });

  it('strips Codex [features] deprecation warning banners before parsing queued ack or plain-text reply', () => {
    const adapter = new CodexContinuationAdapter();
    const warning = [
      'Warning: [features].multi_agent is deprecated. It still controls the V1 fallback.',
      '[agents].enabled = false disables subagent tools even when the model selects a subagent version, unless [features].multi_agent_v2 is enabled.',
    ].join('\n');

    const queued = adapter.parseOutput(`${warning}\n\nQueued message msg_123 for thread 01a27d70-8a63-7ca1-ad5e-5d73af831658.`);
    expect(queued.queued).toBe(true);
    expect(queued.queuedMessageId).toBe('msg_123');
    expect(queued.newNativeSessionId).toBe('01a27d70-8a63-7ca1-ad5e-5d73af831658');
    expect(queued.replyText).toBe('');

    const warningOnly = adapter.parseOutput(`${warning}\n`);
    expect(warningOnly.replyText).toBe('');

    const plainReply = adapter.parseOutput(`${warning}\n\nAGY is not running.`);
    expect(plainReply.replyText).toBe('AGY is not running.');
  });

  it('falls back from native-resume to native-queue when an idle-looking session hits a thread-store conflict', async () => {
    const adapter = new CodexContinuationAdapter({
      isAppServerRunning: () => true,
      supportsQueueResume: () => true,
    });
    const registry = new HostHarnessContinuationRegistry();
    registry.register(adapter);

    const calls: string[][] = [];
    const result = await executeContinuation({
      registry,
      harnessId: 'codex',
      nativeSessionId: '01a27d70-8a63-7ca1-ad5e-5d73af831658',
      prompt: 'Align with Pod',
      mode: 'resume',
      runner: async (input) => {
        calls.push(input.args);
        if (calls.length === 1) {
          return {
            exitCode: 1,
            stdout: '',
            stderr: 'ERROR codex_core::session::session: failed to initialize thread persistence: thread-store conflict',
            timedOut: false,
            truncated: false,
          };
        }
        return {
          exitCode: 0,
          stdout: 'Queued message msg_q1 for thread 01a27d70-8a63-7ca1-ad5e-5d73af831658.',
          stderr: '',
          timedOut: false,
          truncated: false,
        };
      },
    });

    expect(calls).toHaveLength(2);
    expect(calls[0]?.slice(0, 2)).toEqual(['exec', 'resume']);
    expect(calls[1]?.[0]).toBe('queue');
    expect(calls[1]).toContain('--resume');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.strategy).toBe('native-queue');
      expect(result.queued).toBe(true);
      expect(result.queuedMessageId).toBe('msg_q1');
    }
  });

  it('preserves the original native-resume error and command when the queue fallback throws', async () => {
    const adapter = new CodexContinuationAdapter({
      isAppServerRunning: () => true,
      supportsQueueResume: () => true,
    });
    const registry = new HostHarnessContinuationRegistry();
    registry.register(adapter);

    let attempt = 0;
    const result = await executeContinuation({
      registry,
      harnessId: 'codex',
      nativeSessionId: '01a27d70-8a63-7ca1-ad5e-5d73af831658',
      prompt: 'Align with Pod',
      mode: 'resume',
      runner: async () => {
        attempt += 1;
        if (attempt === 1) {
          return {
            exitCode: 1,
            stdout: '',
            stderr: 'thread-store conflict on original thread',
            timedOut: false,
            truncated: false,
          };
        }
        throw new Error('fallback spawn boom');
      },
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('execution_failed');
      expect(result.message).toContain('thread-store conflict on original thread');
      expect(result.command?.args.slice(0, 2)).toEqual(['exec', 'resume']);
    }
  });
});
