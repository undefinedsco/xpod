import { describe, expect, it } from 'bun:test';
import {
  ClaudeCodeContinuationAdapter,
  executeContinuation,
  isClaudeRemoteControlBridgeSource,
} from '../src/host-sessions/continue.js';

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
      'continue work',
      '--output-format',
      'stream-json',
      '--verbose',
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
      'take over work',
      '--output-format',
      'stream-json',
      '--verbose',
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
      'fork work',
      '--output-format',
      'stream-json',
      '--verbose',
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
    });
    expect(adapter.resolveCapabilities({ sourcePath: bridgeUnderscore })).toEqual({
      resumable: true,
      canTakeover: false,
      canFork: true,
    });
    expect(adapter.resolveCapabilities({ sourcePath: bridgeSubdirDash })).toEqual({
      resumable: true,
      canTakeover: false,
      canFork: true,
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
});
