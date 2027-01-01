import { describe, expect, it } from 'bun:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  ClaudeCodeContinuationAdapter,
  executeContinuation,
  isClaudeRemoteControlBridgeSource,
} from '../src/host-sessions/continue.js';
import { ClaudeCodeSessionScanner } from '../src/host-sessions/scanners/claude-code.js';

describe('Claude Code continuation verbose flag and remote-control bridge detection', () => {
  it('passes --verbose alongside --print and --output-format stream-json for resume, takeover, and fork', () => {
    const adapter = new ClaudeCodeContinuationAdapter();

    const resume = adapter.buildCommand({
      nativeSessionId: 'cc-normal-1',
      prompt: 'continue work',
      mode: 'resume',
    });
    expect(resume.args).toEqual([
      '--resume',
      'cc-normal-1',
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--',
      'continue work',
    ]);

    const takeover = adapter.buildCommand({
      nativeSessionId: 'cc-normal-1',
      prompt: 'take over work',
      mode: 'takeover',
    });
    expect(takeover.args).toEqual([
      '--resume',
      'cc-normal-1',
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--',
      'take over work',
    ]);

    const fork = adapter.buildCommand({
      nativeSessionId: 'cc-normal-1',
      prompt: 'fork work',
      mode: 'fork',
    });
    expect(fork.args).toEqual([
      '--resume',
      'cc-normal-1',
      '--fork-session',
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--',
      'fork work',
    ]);
  });

  it('detects Claude Remote Control bridge worktree paths and disables takeover while keeping fork/resume', async () => {
    const adapter = new ClaudeCodeContinuationAdapter();
    const normalPath = '/Users/example/.claude/projects/-Users-example-repo/f20f88eb-1234.jsonl';
    const bridgeUnderscore = '/Users/example/.claude/projects/bridge-cse_01KdWRN8abc/f20f88eb-1234.jsonl';
    const bridgeDash = '/Users/example/.claude/projects/-Users-example-bridge-cse-01KdWRN8abc/f20f88eb-1234.jsonl';
    const bridgeSubdirDash = '/Users/example/worktrees/bridge-cse-01KdWRN8abc/session.jsonl';

    expect(isClaudeRemoteControlBridgeSource(normalPath)).toBe(false);
    expect(isClaudeRemoteControlBridgeSource(undefined)).toBe(false);
    expect(isClaudeRemoteControlBridgeSource(bridgeUnderscore)).toBe(true);
    expect(isClaudeRemoteControlBridgeSource(bridgeSubdirDash)).toBe(true);
    expect(isClaudeRemoteControlBridgeSource(bridgeDash)).toBe(true);

    expect(adapter.resolveCapabilities({ sourcePath: normalPath })).toEqual({
      resumable: true,
      canTakeover: true,
      canFork: true,
      canQueueUntilIdle: true,
    });
    expect(adapter.resolveCapabilities({ sourcePath: bridgeUnderscore })).toEqual({
      resumable: true,
      canTakeover: false,
      canFork: true,
      canQueueUntilIdle: true,
    });
    expect(adapter.resolveCapabilities({ sourcePath: bridgeSubdirDash })).toEqual({
      resumable: true,
      canTakeover: false,
      canFork: true,
      canQueueUntilIdle: true,
    });

    const rejected = await executeContinuation({
      harnessId: 'claude-code',
      nativeSessionId: 'f20f88eb-1234',
      prompt: 'Try takeover',
      mode: 'takeover',
      sourcePath: bridgeUnderscore,
    });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) {
      expect(rejected.code).toBe('takeover_unsupported');
      expect(rejected.status).toBe(400);
      expect(rejected.message).toBe('该会话由 Claude Remote Control 远程托管，无法直接结束接管，请使用 FORK 模式基于当前上下文新开分支继续。');
    }
  });

  it('sets canTakeover=false during scan for Remote Control bridge sessions and true for normal sessions', async () => {
    const tempHome = await mkdtemp(path.join(os.tmpdir(), 'xpod-cc-bridge-scan-'));
    try {
      const normalFile = path.join(tempHome, '.claude', 'projects', '-Users-example-repo', 'normal-1.jsonl');
      const bridgeFile = path.join(tempHome, '.claude', 'projects', '-Users-example-bridge-cse-01KdWRN8', 'bridge-1.jsonl');
      const lines = (sessionId: string) => [
        JSON.stringify({
          type: 'user',
          uuid: `u-${sessionId}`,
          timestamp: '2026-12-30T10:00:00Z',
          sessionId,
          cwd: '/Users/example/repo',
          message: { role: 'user', content: 'hello' },
        }),
      ].join('\n') + '\n';

      await mkdir(path.dirname(normalFile), { recursive: true });
      await mkdir(path.dirname(bridgeFile), { recursive: true });
      await writeFile(normalFile, lines('normal-1'), 'utf8');
      await writeFile(bridgeFile, lines('bridge-1'), 'utf8');

      const scanner = new ClaudeCodeSessionScanner();
      const sessions = await scanner.scan({ homeDir: tempHome });
      const normal = sessions.find((s) => s.nativeSessionId === 'normal-1');
      const bridge = sessions.find((s) => s.nativeSessionId === 'bridge-1');

      expect(normal?.canTakeover).toBe(true);
      expect(normal?.canFork).toBe(true);
      expect(bridge?.canTakeover).toBe(false);
      expect(bridge?.canFork).toBe(true);
    } finally {
      await rm(tempHome, { recursive: true, force: true });
    }
  });
});
