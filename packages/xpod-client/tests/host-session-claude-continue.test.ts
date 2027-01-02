import { describe, expect, it } from 'bun:test';
import { chmod, mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  ClaudeCodeContinuationAdapter,
  executeContinuation,
  findClaudeSessionRegistryOwners,
  isClaudeRemoteControlBridgeSource,
  type ContinueCommandRunner,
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

  it('detects Claude Remote Control bridge worktree paths and disables resume/takeover/queue while keeping fork', async () => {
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

    expect(adapter.supportsQueueUntilIdle).toBe(false);
    expect(adapter.requiresExternalOwnerCheckOnResume).toBe(true);
    expect(adapter.resolveCapabilities({ sourcePath: normalPath })).toEqual({
      resumable: true,
      canTakeover: true,
      canFork: true,
      canQueueUntilIdle: false,
    });
    expect(adapter.resolveCapabilities({ sourcePath: bridgeUnderscore })).toEqual({
      resumable: false,
      canTakeover: false,
      canFork: true,
      canQueueUntilIdle: false,
    });
    expect(adapter.resolveCapabilities({ sourcePath: bridgeSubdirDash })).toEqual({
      resumable: false,
      canTakeover: false,
      canFork: true,
      canQueueUntilIdle: false,
    });

    const rejectedTakeover = await executeContinuation({
      harnessId: 'claude-code',
      nativeSessionId: 'f20f88eb-1234',
      prompt: 'Try takeover',
      mode: 'takeover',
      sourcePath: bridgeUnderscore,
    });
    expect(rejectedTakeover.ok).toBe(false);
    if (!rejectedTakeover.ok) {
      expect(rejectedTakeover.code).toBe('takeover_unsupported');
      expect(rejectedTakeover.status).toBe(400);
      expect(rejectedTakeover.message).toBe('该会话由 Claude Remote Control 远程托管，无法直接结束接管，请使用 FORK 模式基于当前上下文新开分支继续。');
    }

    let runnerCalls = 0;
    const guardRunner: ContinueCommandRunner = async () => {
      runnerCalls += 1;
      return { exitCode: 0, stdout: '{"type":"result","result":"fork-ok","session_id":"forked-1"}', stderr: '', timedOut: false };
    };
    const rejectedResume = await executeContinuation({
      harnessId: 'claude-code',
      nativeSessionId: 'f20f88eb-1234',
      prompt: 'Try resume',
      mode: 'resume',
      sourcePath: bridgeUnderscore,
      runner: guardRunner,
    });
    expect(rejectedResume.ok).toBe(false);
    if (!rejectedResume.ok) {
      expect(rejectedResume.code).toBe('session_busy');
      expect(rejectedResume.status).toBe(409);
      expect(rejectedResume.message).toContain('Remote Control');
    }
    expect(runnerCalls).toBe(0);

    const allowedFork = await executeContinuation({
      harnessId: 'claude-code',
      nativeSessionId: 'f20f88eb-1234',
      prompt: 'Fork branch',
      mode: 'fork',
      sourcePath: bridgeUnderscore,
      runner: guardRunner,
    });
    expect(allowedFork.ok).toBe(true);
    expect(runnerCalls).toBe(1);
  });

  it('blocks resume/takeover for idle Remote Control and CLI sessions owned via sessions/<pid>.json', async () => {
    const tempHome = await mkdtemp(path.join(os.tmpdir(), 'xpod-cc-owner-reg-'));
    try {
      const configDir = path.join(tempHome, '.claude');
      const sessionsDir = path.join(configDir, 'sessions');
      const projectsDir = path.join(configDir, 'projects', '-Users-example-repo');
      await mkdir(sessionsDir, { recursive: true });
      await mkdir(projectsDir, { recursive: true });

      const rcFile = path.join(projectsDir, 'rc-normal-cwd.jsonl');
      const cliFile = path.join(projectsDir, 'cli-idle.jsonl');
      const deadFile = path.join(projectsDir, 'cli-dead.jsonl');
      const oldDate = new Date(Date.now() - 120_000);
      for (const f of [rcFile, cliFile, deadFile]) {
        await writeFile(f, '{"type":"user","message":{"role":"user","content":"hi"}}\n', 'utf8');
        await utimes(f, oldDate, oldDate);
      }

      await writeFile(path.join(sessionsDir, '91001.json'), JSON.stringify({
        pid: 91001,
        sessionId: 'rc-normal-cwd',
        cwd: '/Users/example/repo',
        bridgeSessionId: 'session_01KdWRNAU7MahDeCLzDRxCfo',
      }), 'utf8');
      await writeFile(path.join(sessionsDir, '91002.json'), JSON.stringify({
        pid: 91002,
        sessionId: 'cli-idle',
        cwd: '/Users/example/repo',
      }), 'utf8');
      await writeFile(path.join(sessionsDir, '91003.json'), JSON.stringify({
        pid: 91003,
        sessionId: 'cli-dead',
        cwd: '/Users/example/repo',
      }), 'utf8');

      const aliveSet = new Set([91001, 91002]);
      const isAlive = (pid: number) => aliveSet.has(pid);
      const findNoPs = async () => [];

      expect(findClaudeSessionRegistryOwners('rc-normal-cwd', { configDir, isAlive })).toEqual([
        { pid: 91001, ownerKind: 'remote-control', detail: 'session_01KdWRNAU7MahDeCLzDRxCfo' },
      ]);
      expect(findClaudeSessionRegistryOwners('cli-dead', { configDir, isAlive })).toEqual([]);

      let calls = 0;
      const runner: ContinueCommandRunner = async () => {
        calls += 1;
        return { exitCode: 0, stdout: '{"type":"result","result":"ok","session_id":"cli-dead"}', stderr: '', timedOut: false };
      };

      // Remote Control session with normal repo cwd (>60s idle): resume & takeover blocked, fork allowed
      const rcResume = await executeContinuation({
        harnessId: 'claude-code',
        nativeSessionId: 'rc-normal-cwd',
        prompt: 'hello',
        mode: 'resume',
        sourcePath: rcFile,
        runner,
        takeover: { configDir, isAlive, findProcesses: findNoPs },
      });
      expect(rcResume.ok).toBe(false);
      if (!rcResume.ok && rcResume.code === 'session_busy') {
        expect(rcResume.status).toBe(409);
        expect(rcResume.capabilities.canTakeover).toBe(false);
        expect(rcResume.capabilities.canFork).toBe(true);
        expect(rcResume.capabilities.canQueueUntilIdle).toBe(false);
        expect(rcResume.message).toContain('Remote Control');
        expect(rcResume.message).toContain('91001');
      }

      const rcTakeover = await executeContinuation({
        harnessId: 'claude-code',
        nativeSessionId: 'rc-normal-cwd',
        prompt: 'takeover',
        mode: 'takeover',
        sourcePath: rcFile,
        runner,
        takeover: { configDir, isAlive, findProcesses: findNoPs },
      });
      expect(rcTakeover.ok).toBe(false);
      if (!rcTakeover.ok) {
        expect(rcTakeover.code).toBe('takeover_unsupported');
        expect(rcTakeover.status).toBe(400);
      }
      expect(calls).toBe(0);

      const rcFork = await executeContinuation({
        harnessId: 'claude-code',
        nativeSessionId: 'rc-normal-cwd',
        prompt: 'fork it',
        mode: 'fork',
        sourcePath: rcFile,
        runner,
        takeover: { configDir, isAlive, findProcesses: findNoPs },
      });
      expect(rcFork.ok).toBe(true);
      expect(calls).toBe(1);

      // Interactive CLI session (>60s idle): resume blocked, fork allowed
      const cliResume = await executeContinuation({
        harnessId: 'claude-code',
        nativeSessionId: 'cli-idle',
        prompt: 'hello',
        mode: 'resume',
        sourcePath: cliFile,
        runner,
        takeover: { configDir, isAlive, findProcesses: findNoPs },
      });
      expect(cliResume.ok).toBe(false);
      if (!cliResume.ok && cliResume.code === 'session_busy') {
        expect(cliResume.status).toBe(409);
        expect(cliResume.capabilities.canTakeover).toBe(true);
        expect(cliResume.capabilities.canFork).toBe(true);
        expect(cliResume.message).toContain('91002');
      }
      expect(calls).toBe(1);

      // Dead PID in registry + no live process: resume succeeds
      const deadResume = await executeContinuation({
        harnessId: 'claude-code',
        nativeSessionId: 'cli-dead',
        prompt: 'continue',
        mode: 'resume',
        sourcePath: deadFile,
        runner,
        takeover: { configDir, isAlive, findProcesses: findNoPs },
      });
      expect(deadResume.ok).toBe(true);
      expect(calls).toBe(2);

      // Owner lookup error fails closed (409, runner not called)
      const psFail = await executeContinuation({
        harnessId: 'claude-code',
        nativeSessionId: 'cli-dead',
        prompt: 'continue',
        mode: 'resume',
        sourcePath: deadFile,
        runner,
        takeover: {
          configDir,
          isAlive,
          findProcesses: async () => { throw new Error('ps unavailable'); },
        },
      });
      expect(psFail.ok).toBe(false);
      if (!psFail.ok) {
        expect(psFail.code).toBe('session_busy');
        expect(psFail.status).toBe(409);
        expect(psFail.message).toContain('ps unavailable');
      }
      expect(calls).toBe(2);
    } finally {
      await rm(tempHome, { recursive: true, force: true });
    }
  });

  it('fails closed when sessions directory cannot be read', async () => {
    if (process.getuid?.() === 0) return;
    const tempHome = await mkdtemp(path.join(os.tmpdir(), 'xpod-cc-reg-eacces-'));
    const configDir = path.join(tempHome, '.claude');
    const sessionsDir = path.join(configDir, 'sessions');
    try {
      await mkdir(sessionsDir, { recursive: true });
      await chmod(sessionsDir, 0o000);
      let calls = 0;
      const result = await executeContinuation({
        harnessId: 'claude-code',
        nativeSessionId: 'any-session',
        prompt: 'hi',
        mode: 'resume',
        runner: async () => {
          calls += 1;
          return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false };
        },
        takeover: { configDir, findProcesses: async () => [] },
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe('session_busy');
        expect(result.status).toBe(409);
      }
      expect(calls).toBe(0);
    } finally {
      await chmod(sessionsDir, 0o700).catch(() => {});
      await rm(tempHome, { recursive: true, force: true });
    }
  });

  it('sets resumable=false and canTakeover=false during scan for Remote Control bridge and registry sessions', async () => {
    const tempHome = await mkdtemp(path.join(os.tmpdir(), 'xpod-cc-bridge-scan-'));
    try {
      const normalFile = path.join(tempHome, '.claude', 'projects', '-Users-example-repo', 'normal-1.jsonl');
      const bridgeFile = path.join(tempHome, '.claude', 'projects', '-Users-example-bridge-cse-01KdWRN8', 'bridge-1.jsonl');
      const registryRcFile = path.join(tempHome, '.claude', 'projects', '-Users-example-repo', 'rc-reg-1.jsonl');
      const sessionsDir = path.join(tempHome, '.claude', 'sessions');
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
      await mkdir(sessionsDir, { recursive: true });
      await writeFile(normalFile, lines('normal-1'), 'utf8');
      await writeFile(bridgeFile, lines('bridge-1'), 'utf8');
      await writeFile(registryRcFile, lines('rc-reg-1'), 'utf8');
      await writeFile(path.join(sessionsDir, `${process.pid}.json`), 'ignored', 'utf8');
      // Use a guaranteed-alive PID distinct from self/parent by spawning a no-op sleep child.
      const sleepProc = Bun.spawn(['sleep', '10']);
      try {
        await writeFile(path.join(sessionsDir, `${sleepProc.pid}.json`), JSON.stringify({
          pid: sleepProc.pid,
          sessionId: 'rc-reg-1',
          cwd: '/Users/example/repo',
          bridgeSessionId: 'session_01KdWRNTest',
        }), 'utf8');

        const scanner = new ClaudeCodeSessionScanner();
        const sessions = await scanner.scan({ homeDir: tempHome });
        const normal = sessions.find((s) => s.nativeSessionId === 'normal-1');
        const bridge = sessions.find((s) => s.nativeSessionId === 'bridge-1');
        const rcReg = sessions.find((s) => s.nativeSessionId === 'rc-reg-1');

        expect(normal?.resumable).toBe(true);
        expect(normal?.canTakeover).toBe(true);
        expect(normal?.canFork).toBe(true);
        expect(bridge?.resumable).toBe(false);
        expect(bridge?.canTakeover).toBe(false);
        expect(bridge?.canFork).toBe(true);
        expect(rcReg?.resumable).toBe(false);
        expect(rcReg?.canTakeover).toBe(false);
        expect(rcReg?.canFork).toBe(true);
      } finally {
        sleepProc.kill();
        await sleepProc.exited;
      }
    } finally {
      await rm(tempHome, { recursive: true, force: true });
    }
  });
});
