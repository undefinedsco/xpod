import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtemp, mkdir, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { CliAuthContext, StoredCredentials } from '@undefineds.co/xpod-client';
import {
  AntigravityContinuationAdapter,
  ClaudeCodeContinuationAdapter,
  CodexContinuationAdapter,
  buildHandoffPrompt,
  checkSessionActiveWrite,
  createDefaultContinuationRegistry,
  defaultAntigravityAppBrainRoots,
  defaultAntigravityCliBrainRoots,
  defaultPiSessionRoots,
  executeContinuation,
  findOwningProcesses,
  isPathInsideRoots,
  terminateOwningProcesses,
  validateNativeSessionId,
  type ContinueRunnerInput,
} from '../src/lib/host-sessions';
import {
  deriveHostId,
  deriveHostSessionThreadLocalId,
  executeSessionsContinue,
} from '../src/commands/sessions';

let tempHome = '';
let tempWork = '';

async function writeJsonl(
  filePath: string,
  records: Array<Record<string, unknown>>,
  mtimeMs?: number,
): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const content = records.map((entry) => JSON.stringify(entry)).join('\n') + '\n';
  await writeFile(filePath, content, 'utf8');
  if (mtimeMs !== undefined) {
    const dt = new Date(mtimeMs);
    await utimes(filePath, dt, dt);
  }
}

function fakeAuth(overrides: Partial<CliAuthContext> = {}): CliAuthContext {
  return {
    webId: 'https://pod.example/alice/profile/card#me',
    podRoot: 'https://pod.example/alice/',
    baseUrl: 'https://pod.example',
    accessToken: 'tok_test_continue',
    ...overrides,
  } as CliAuthContext;
}

function fakeCreds(url = 'https://issuer.example'): StoredCredentials {
  return { url } as StoredCredentials;
}

beforeEach(async () => {
  tempHome = await mkdtemp(path.join(os.tmpdir(), 'xpod-continue-home-'));
  tempWork = await mkdtemp(path.join(os.tmpdir(), 'xpod-continue-work-'));
});

afterEach(async () => {
  if (tempHome) await rm(tempHome, { recursive: true, force: true });
  if (tempWork) await rm(tempWork, { recursive: true, force: true });
});

describe('continuation safety & validation', () => {
  it('strictly validates nativeSessionId and blocks flag injection and traversal', () => {
    expect(validateNativeSessionId('cc_session-123.abc:1')).toBe('cc_session-123.abc:1');
    expect(() => validateNativeSessionId('')).toThrow();
    expect(() => validateNativeSessionId('--dangerously-skip-permissions')).toThrow();
    expect(() => validateNativeSessionId('-p')).toThrow();
    expect(() => validateNativeSessionId('../escape')).toThrow();
    expect(() => validateNativeSessionId('id; rm -rf /')).toThrow();
    expect(() => validateNativeSessionId('a'.repeat(129))).toThrow();
  });

  it('builds bounded redacted handoff prompts', () => {
    const prompt = buildHandoffPrompt('Next step', `Bearer super_secret_token_999 ${'z'.repeat(5000)}`, 200);
    expect(prompt).not.toContain('super_secret_token_999');
    expect(prompt).toContain('Bearer [REDACTED]');
    expect(prompt).toContain('… [truncated]');
    expect(prompt).toContain('Next step');
  });

  it('enforces allowed session root containment including symlinks', async () => {
    const piRoot = path.join(tempHome, '.pi', 'agent', 'sessions');
    const validFile = path.join(piRoot, 's1.jsonl');
    const outsideFile = path.join(tempWork, 'evil.jsonl');
    const linkFile = path.join(piRoot, 'link-evil.jsonl');

    await writeJsonl(validFile, [{ type: 'session', id: 'pi-1' }]);
    await writeJsonl(outsideFile, [{ type: 'session', id: 'evil' }]);
    await symlink(outsideFile, linkFile);

    expect(isPathInsideRoots(validFile, [piRoot])).toBe(true);
    expect(isPathInsideRoots(outsideFile, [piRoot])).toBe(false);
    expect(isPathInsideRoots(linkFile, [piRoot])).toBe(false);
  });
});

describe('all 5 built-in continuation adapters', () => {
  it('registers all 5 adapters and builds safe argv arrays (no shell strings)', async () => {
    const piRoot = path.join(tempHome, '.pi', 'agent', 'sessions');
    const piSession = path.join(piRoot, 'proj', 'pi-sess-1.jsonl');
    await writeJsonl(piSession, [{ type: 'session', id: 'pi-sess-1' }]);

    const agyCliRoot = path.join(tempHome, '.gemini', 'antigravity-cli', 'brain');
    const agyAppRoot = path.join(tempHome, '.gemini', 'antigravity', 'brain');
    const agyCliTranscript = path.join(agyCliRoot, 'brain-cli-1', '.system_generated', 'logs', 'transcript.jsonl');
    const agyAppTranscript = path.join(agyAppRoot, 'brain-app-1', '.system_generated', 'logs', 'transcript.jsonl');
    await writeJsonl(agyCliTranscript, [{ type: 'USER_INPUT', content: 'hi' }]);
    await writeJsonl(agyAppTranscript, [{ type: 'USER_INPUT', content: 'hi' }]);

    const registry = createDefaultContinuationRegistry({
      allowedSessionRoots: [piRoot],
      cliBrainRoots: [agyCliRoot],
      appBrainRoots: [agyAppRoot],
    });
    expect(registry.list().map((a) => a.harnessId)).toEqual([
      'claude-code',
      'codex',
      'antigravity',
      'opencode',
      'pi',
    ]);

    const injectedPrompt = 'Hello $(whoami); rm -rf /';

    // Claude Code: native resume + native fork
    const claude = registry.get('claude-code')!;
    expect(claude.supportsResume).toBe(true);
    expect(claude.supportsFork).toBe(true);
    const claudeResume = claude.buildCommand({
      nativeSessionId: 'cc-1',
      prompt: injectedPrompt,
      mode: 'resume',
    });
    expect(claudeResume.strategy).toBe('native-resume');
    expect(claudeResume.executable).toBe('claude');
    expect(claudeResume.args).toEqual(['--resume', 'cc-1', '-p', '--output-format', 'stream-json', '--verbose', '--', injectedPrompt]);

    const claudeFork = claude.buildCommand({
      nativeSessionId: 'cc-1',
      prompt: injectedPrompt,
      mode: 'fork',
    });
    expect(claudeFork.strategy).toBe('native-fork');
    expect(claudeFork.args).toEqual(['--resume', 'cc-1', '--fork-session', '-p', '--output-format', 'stream-json', '--verbose', '--', injectedPrompt]);

    // Codex: native resume, fork falls back to pod-handoff
    const codex = registry.get('codex')!;
    expect(codex.supportsResume).toBe(true);
    expect(codex.supportsFork).toBe(false);
    const codexResume = codex.buildCommand({
      nativeSessionId: 'cx-1',
      prompt: injectedPrompt,
      mode: 'resume',
    });
    expect(codexResume.strategy).toBe('native-resume');
    expect(codexResume.executable).toBe('codex');
    expect(codexResume.args).toEqual(['exec', 'resume', 'cx-1', '--json', '--skip-git-repo-check', '--', injectedPrompt]);

    const codexFork = codex.buildCommand({
      nativeSessionId: 'cx-1',
      prompt: 'Continue here',
      mode: 'fork',
      handoffContext: 'user: Previous turn with sk-ant-api03-1234567890abcdef',
    });
    expect(codexFork.strategy).toBe('pod-handoff');
    expect(codexFork.usedHandoff).toBe(true);
    expect(codexFork.args[0]).toBe('exec');
    expect(codexFork.args[1]).not.toContain('sk-ant-api03-1234567890abcdef');
    expect(codexFork.args[1]).toContain('[REDACTED]');
    expect(codexFork.args[2]).toBe('--json');

    // Pi: native resume requires verified sourcePath inside allowed root
    const pi = registry.get('pi')!;
    expect(pi.supportsResume).toBe(true);
    expect(pi.supportsFork).toBe(false);
    const piResume = pi.buildCommand({
      nativeSessionId: 'pi-sess-1',
      prompt: 'Follow up',
      mode: 'resume',
      sourcePath: piSession,
    });
    expect(piResume.strategy).toBe('native-resume');
    expect(piResume.args).toEqual(['--session', piSession, '-p', 'Follow up']);

    const outside = path.join(tempWork, 'outside.jsonl');
    await writeJsonl(outside, [{ type: 'session', id: 'outside' }]);
    expect(() => pi.buildCommand({
      nativeSessionId: 'outside',
      prompt: 'Follow up',
      mode: 'resume',
      sourcePath: outside,
    })).toThrow(/allowed/iu);

    const piFork = pi.buildCommand({
      nativeSessionId: 'pi-sess-1',
      prompt: 'Branch off',
      mode: 'fork',
      handoffContext: 'assistant: Prior answer',
    });
    expect(piFork.strategy).toBe('pod-handoff');
    expect(piFork.usedHandoff).toBe(true);

    // Antigravity: native resume for CLI sessions, pod-handoff for Desktop App sessions and fork
    const agy = registry.get('antigravity')!;
    expect(agy.supportsResume).toBe(true);
    expect(agy.supportsFork).toBe(false);
    expect(agy.executorId).toBe('agy-acp');

    const agyCliResume = agy.buildCommand({
      nativeSessionId: 'brain-cli-1',
      prompt: injectedPrompt,
      mode: 'resume',
      sourcePath: agyCliTranscript,
    });
    expect(agyCliResume.strategy).toBe('native-resume');
    expect(agyCliResume.executable).toBe('agy');
    expect(agyCliResume.args).toEqual(['--resume', 'brain-cli-1', `-p=${injectedPrompt}`, '--output-format', 'json']);
    expect(agyCliResume.usedHandoff).toBe(false);

    const agyNoSourceResume = agy.buildCommand({
      nativeSessionId: 'brain-cli-1',
      prompt: 'Continue CLI',
      mode: 'resume',
    });
    expect(agyNoSourceResume.strategy).toBe('native-resume');
    expect(agyNoSourceResume.args).toEqual(['--resume', 'brain-cli-1', '-p=Continue CLI', '--output-format', 'json']);

    const agyAppResume = agy.buildCommand({
      nativeSessionId: 'brain-app-1',
      prompt: 'Summarize',
      mode: 'resume',
      sourcePath: agyAppTranscript,
      handoffContext: 'user: Earlier context with Bearer tok_secret_app_1',
    });
    expect(agyAppResume.strategy).toBe('pod-handoff');
    expect(agyAppResume.executable).toBe('agy');
    expect(agyAppResume.args[0]).toBe('-p');
    expect(agyAppResume.args[1]).not.toContain('tok_secret_app_1');
    expect(agyAppResume.args[1]).toContain('Bearer [REDACTED]');
    expect(agyAppResume.args[2]).toBe('--output-format');
    expect(agyAppResume.args[3]).toBe('json');
    expect(agyAppResume.usedHandoff).toBe(true);
    expect(/Desktop App/iu.test(agyAppResume.note ?? '')).toBe(true);

    const agyFork = agy.buildCommand({
      nativeSessionId: 'brain-cli-1',
      prompt: 'Branch off',
      mode: 'fork',
      sourcePath: agyCliTranscript,
      handoffContext: 'user: Earlier CLI context',
    });
    expect(agyFork.strategy).toBe('pod-handoff');
    expect(agyFork.args[0]).toBe('-p');
    expect(agyFork.args[2]).toBe('--output-format');
    expect(agyFork.args[3]).toBe('json');
    expect(agyFork.usedHandoff).toBe(true);
    expect(/fork/iu.test(agyFork.note ?? '')).toBe(true);

    // OpenCode: handoff-only
    const opencode = registry.get('opencode')!;
    expect(opencode.supportsResume).toBe(false);
    expect(opencode.supportsFork).toBe(false);
    const ocSpec = opencode.buildCommand({
      nativeSessionId: 'oc-1',
      prompt: 'Continue',
      mode: 'resume',
      handoffContext: 'assistant: Earlier context',
    });
    expect(ocSpec.strategy).toBe('pod-handoff');
    expect(ocSpec.usedHandoff).toBe(true);
  });

  it('parses Claude stream-json and Codex --json outputs and redacts secrets', () => {
    const claude = new ClaudeCodeContinuationAdapter();
    const claudeStdout = [
      JSON.stringify({ type: 'system', subtype: 'init', session_id: 'cc-new-9', model: 'claude-sonnet-4-5' }),
      JSON.stringify({
        type: 'assistant',
        message: {
          model: 'claude-sonnet-4-5',
          content: [{ type: 'text', text: 'Draft reply with Bearer tok_secret_12345' }],
        },
      }),
      JSON.stringify({ type: 'result', session_id: 'cc-new-9', result: 'Final reply with ghp_1234567890abcdefghij123456' }),
    ].join('\n');
    const claudeParsed = claude.parseOutput(claudeStdout);
    expect(claudeParsed.newNativeSessionId).toBe('cc-new-9');
    expect(claudeParsed.model).toBe('claude-sonnet-4-5');
    expect(claudeParsed.replyText).toBe('Final reply with [REDACTED]');

    const codex = new CodexContinuationAdapter();
    const codexStdout = [
      JSON.stringify({ type: 'thread.started', thread_id: 'cx-thread-77', model: 'gpt-5' }),
      JSON.stringify({
        type: 'item.completed',
        item: { type: 'agent_message', text: 'Codex done. Key sk-proj-1234567890abcdef1234' },
      }),
    ].join('\n');
    const codexParsed = codex.parseOutput(codexStdout);
    expect(codexParsed.newNativeSessionId).toBe('cx-thread-77');
    expect(codexParsed.model).toBe('gpt-5');
    expect(codexParsed.replyText).toBe('Codex done. Key [REDACTED]');

    const agy = new AntigravityContinuationAdapter();
    const agyJsonParsed = agy.parseOutput(JSON.stringify({
      conversation_id: '05dd47bf-3701-4e4b-9eee-38502583ffd4',
      status: 'SUCCESS',
      response: 'OK with Bearer agy_secret_tok_999\n',
      model: 'gemini-2.5-pro',
      num_turns: 2,
    }));
    expect(agyJsonParsed.newNativeSessionId).toBe('05dd47bf-3701-4e4b-9eee-38502583ffd4');
    expect(agyJsonParsed.model).toBe('gemini-2.5-pro');
    expect(agyJsonParsed.replyText).toBe('OK with Bearer [REDACTED]');

    const agyNdjsonParsed = agy.parseOutput([
      JSON.stringify({ type: 'init', session_id: 'agy-nd-1', model: 'gemini-2.5-flash' }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Working...' }] } }),
      JSON.stringify({ type: 'result', conversation_id: 'agy-nd-1', result: 'Done key sk-proj-1234567890abcdef1234' }),
    ].join('\n'));
    expect(agyNdjsonParsed.newNativeSessionId).toBe('agy-nd-1');
    expect(agyNdjsonParsed.model).toBe('gemini-2.5-flash');
    expect(agyNdjsonParsed.replyText).toBe('Done key [REDACTED]');

    const agyPlainParsed = agy.parseOutput('Plain reply Bearer plain_secret_token_1');
    expect(agyPlainParsed.replyText).toBe('Plain reply Bearer [REDACTED]');
    expect(agyPlainParsed.newNativeSessionId).toBeUndefined();
  });
});

describe('active-write conflict guard & executeContinuation', () => {
  it('blocks resume when session file was recently modified and allows fork', async () => {
    const nowMs = Date.parse('2026-12-26T10:00:00.000Z');
    const sessionFile = path.join(tempHome, '.claude', 'projects', 'p', 'busy.jsonl');
    await writeJsonl(sessionFile, [{ type: 'user', sessionId: 'cc-busy' }], nowMs - 5_000);

    const check = await checkSessionActiveWrite(sessionFile, 30, nowMs);
    expect(check.busy).toBe(true);
    expect(check.ageSeconds).toBe(5);

    let spawned = false;
    const runner = async (_input: ContinueRunnerInput) => {
      spawned = true;
      return {
        exitCode: 0,
        stdout: JSON.stringify({ type: 'result', session_id: 'cc-fork-1', result: 'Forked reply' }),
        stderr: '',
        timedOut: false,
      };
    };

    const blocked = await executeContinuation({
      harnessId: 'claude-code',
      nativeSessionId: 'cc-busy',
      prompt: 'Resume please',
      mode: 'resume',
      sourcePath: sessionFile,
      activeWithinSeconds: 30,
      nowMs,
      runner,
      queueUntilIdle: { maxWaitMs: 0 },
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok && 'sessionStatus' in blocked) {
      expect(blocked.code).toBe('session_busy');
      expect(blocked.status).toBe(409);
      expect(blocked.sessionStatus).toBe('active');
      expect(blocked.suggestion).toBe('fork_or_wait');
      expect(blocked.capabilities).toEqual({ canTakeover: true, canFork: true, canContinueWhileActive: false, canQueueUntilIdle: true });
    } else {
      throw new Error('Expected session_busy conflict');
    }
    expect(spawned).toBe(false);

    const forked = await executeContinuation({
      harnessId: 'claude-code',
      nativeSessionId: 'cc-busy',
      prompt: 'Fork safely',
      mode: 'fork',
      sourcePath: sessionFile,
      activeWithinSeconds: 30,
      nowMs,
      runner,
    });
    expect(forked.ok).toBe(true);
    expect(spawned).toBe(true);
    if (forked.ok) {
      expect(forked.strategy).toBe('native-fork');
      expect(forked.newNativeSessionId).toBe('cc-fork-1');
      expect(forked.replyText).toBe('Forked reply');
    }
  });

  it('rejects non-existent cwd and flag-like session IDs', async () => {
    const missingCwd = await executeContinuation({
      harnessId: 'claude-code',
      nativeSessionId: 'cc-1',
      prompt: 'Hi',
      cwd: path.join(tempWork, 'does-not-exist'),
    });
    expect(missingCwd.ok).toBe(false);
    if (!missingCwd.ok) {
      expect(missingCwd.code).toBe('invalid_cwd');
    }

    const badId = await executeContinuation({
      harnessId: 'claude-code',
      nativeSessionId: '--exec',
      prompt: 'Hi',
    });
    expect(badId.ok).toBe(false);
    if (!badId.ok) {
      expect(badId.code).toBe('invalid_session_id');
    }
  });

  it('finds owning CLI processes safely excluding self, parent, xpod, and GUI helpers', async () => {
    const pids = await findOwningProcesses({
      executable: 'claude',
      nativeSessionId: 'cc-target-123',
      sourcePath: '/tmp/sessions/cc-target-123.jsonl',
      selfPid: 100,
      parentPid: 101,
      execCommand: async (file) => {
        if (file === 'lsof') {
          return { stdout: 'p200\np201\np100\n' };
        }
        return {
          stdout: [
            '100 claude --resume cc-target-123',
            '101 claude --resume cc-target-123',
            '200 claude --interactive',
            '201 /Applications/Claude.app/Contents/MacOS/Claude --type=renderer cc-target-123',
            '202 node /opt/xpod/bin/xpod worker cc-target-123',
            '203 node /usr/local/lib/node_modules/@anthropic-ai/claude/cli.js --resume cc-target-123',
            '204 codex exec resume cc-target-123',
            '205 /usr/local/bin/claude --resume other-session',
            '206 node /opt/app/server.js --prompt claude cc-target-123',
          ].join('\n'),
        };
      },
    });
    expect(pids).toEqual([200, 203]);
  });

  it('terminates owning processes with SIGTERM and falls back to SIGKILL when still alive', async () => {
    const events: string[] = [];
    let checksFor301 = 0;
    const result = await terminateOwningProcesses([300, 301], {
      sigtermWaitMs: 100,
      flushWaitMs: 10,
      sleep: async (ms) => { events.push(`sleep:${ms}`); },
      killProcess: (pid, signal) => {
        events.push(`kill:${pid}:${String(signal)}`);
        if (signal === 0 && pid === 300) {
          throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
        }
        if (signal === 0 && pid === 301) {
          checksFor301 += 1;
        }
      },
    });
    expect(result.terminatedPids).toEqual([300, 301]);
    expect(result.killedPids).toEqual([301]);
    expect(checksFor301).toBeGreaterThanOrEqual(2);
    expect(events).toContain('kill:300:SIGTERM');
    expect(events).toContain('kill:301:SIGTERM');
    expect(events).toContain('kill:301:SIGKILL');
    expect(events[events.length - 1]).toBe('sleep:10');

    const empty = await terminateOwningProcesses([], {
      killProcess: () => { throw new Error('Should not kill'); },
      sleep: async () => { throw new Error('Should not sleep'); },
    });
    expect(empty).toEqual({ terminatedPids: [], killedPids: [] });
  });

  it('executes takeover: kills owning process, proceeds when idle, and rejects non-takeoverable sources', async () => {
    const nowMs = Date.parse('2026-12-26T10:00:00.000Z');
    const sessionFile = path.join(tempHome, '.claude', 'projects', 'p', 'takeover.jsonl');
    await writeJsonl(sessionFile, [{ type: 'user', sessionId: 'cc-to-1' }], nowMs - 2_000);

    const signals: string[] = [];
    const seenArgs: string[][] = [];
    const takenOver = await executeContinuation({
      harnessId: 'claude-code',
      nativeSessionId: 'cc-to-1',
      prompt: 'Take over now',
      mode: 'takeover',
      sourcePath: sessionFile,
      activeWithinSeconds: 30,
      nowMs,
      takeover: {
        findProcesses: async () => [420],
        killProcess: (pid, sig) => {
          signals.push(`${pid}:${String(sig)}`);
          if (sig === 0) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
        },
        sleep: async () => undefined,
        flushWaitMs: 0,
      },
      runner: async (input) => {
        seenArgs.push(input.args);
        return {
          exitCode: 0,
          stdout: JSON.stringify({ type: 'result', session_id: 'cc-to-1', result: 'Resumed after takeover' }),
          stderr: '',
          timedOut: false,
        };
      },
    });
    expect(takenOver.ok).toBe(true);
    if (takenOver.ok) {
      expect(takenOver.mode).toBe('takeover');
      expect(takenOver.strategy).toBe('native-resume');
      expect(takenOver.replyText).toBe('Resumed after takeover');
    }
    expect(signals).toEqual(['420:SIGTERM', '420:0']);
    expect(seenArgs[0]).toEqual(['--resume', 'cc-to-1', '-p', '--output-format', 'stream-json', '--verbose', '--', 'Take over now']);

    // When no owning process is running inside the busy window, takeover proceeds straight to resume.
    let killCalled = false;
    const idleTakeover = await executeContinuation({
      harnessId: 'claude-code',
      nativeSessionId: 'cc-to-1',
      prompt: 'Idle takeover',
      mode: 'takeover',
      sourcePath: sessionFile,
      activeWithinSeconds: 30,
      nowMs,
      takeover: {
        findProcesses: async () => [],
        killProcess: () => { killCalled = true; },
      },
      runner: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ type: 'result', session_id: 'cc-to-1', result: 'Idle resume ok' }),
        stderr: '',
        timedOut: false,
      }),
    });
    expect(idleTakeover.ok).toBe(true);
    expect(killCalled).toBe(false);

    // Antigravity Desktop App vs CLI capabilities & takeover rejection.
    const agyCliRoot = path.join(tempHome, '.gemini', 'antigravity-cli', 'brain');
    const agyAppRoot = path.join(tempHome, '.gemini', 'antigravity', 'brain');
    const agyCliTranscript = path.join(agyCliRoot, 'cli-1', '.system_generated', 'logs', 'transcript.jsonl');
    const agyAppTranscript = path.join(agyAppRoot, 'app-1', '.system_generated', 'logs', 'transcript.jsonl');
    await writeJsonl(agyCliTranscript, [{ type: 'USER_INPUT', content: 'hi' }]);
    await writeJsonl(agyAppTranscript, [{ type: 'USER_INPUT', content: 'hi' }]);

    const registry = createDefaultContinuationRegistry({
      cliBrainRoots: [agyCliRoot],
      appBrainRoots: [agyAppRoot],
    });
    const agy = registry.get('antigravity')!;
    expect(agy.resolveCapabilities?.({ sourcePath: agyCliTranscript })).toEqual({
      resumable: true,
      canTakeover: true,
      canFork: true,
      canContinueWhileActive: true,
    });
    expect(agy.resolveCapabilities?.({ sourcePath: agyAppTranscript })).toEqual({
      resumable: false,
      canTakeover: false,
      canFork: true,
      canMigrate: true,
      canContinueWhileActive: false,
    });

    const appRejected = await executeContinuation({
      harnessId: 'antigravity',
      nativeSessionId: 'app-1',
      prompt: 'Cannot takeover desktop app',
      mode: 'takeover',
      sourcePath: agyAppTranscript,
      registry,
    });
    expect(appRejected.ok).toBe(false);
    if (!appRejected.ok) {
      expect(appRejected.code).toBe('takeover_unsupported');
      expect(appRejected.status).toBe(400);
    }
  });
});

describe('executeSessionsContinue CLI command', () => {
  it('supports prefix lookup, --dry-run redaction, and opt-in --sync to /api/host-sessions/:threadId/continue', async () => {
    const nowMs = Date.parse('2026-12-26T10:00:00.000Z');
    const sessionFile = path.join(tempHome, '.claude', 'projects', 'proj-1', 'cc-alpha-9876.jsonl');
    await writeJsonl(
      sessionFile,
      [
        {
          type: 'user',
          uuid: 'u1',
          timestamp: '2026-12-26T09:00:00Z',
          sessionId: 'cc-alpha-9876',
          cwd: tempWork,
          message: { role: 'user', content: 'Initial task' },
        },
        {
          type: 'assistant',
          uuid: 'a1',
          timestamp: '2026-12-26T09:01:00Z',
          sessionId: 'cc-alpha-9876',
          cwd: tempWork,
          message: { role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'Done!' }] },
        },
      ],
      nowMs - 120_000,
    );

    // Dry-run does not invoke runner and redacts prompt
    let runnerCalled = false;
    const dry = await executeSessionsContinue({
      homeDir: tempHome,
      sessionId: 'cc-alpha',
      prompt: 'Use Bearer my_secret_token_abc123',
      dryRun: true,
      nowMs,
      hostnameImpl: () => 'dev-mac',
      runner: async () => {
        runnerCalled = true;
        return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
      },
    });
    expect(runnerCalled).toBe(false);
    expect(dry.synced).toBe(false);
    expect(dry.continuation.dryRun).toBe(true);
    expect(dry.continuation.command.executable).toBe('claude');
    expect(dry.continuation.command.args.join(' ')).not.toContain('my_secret_token_abc123');
    expect(dry.continuation.activeCheck.busy).toBe(false);

    // Execute with --sync posts redacted turn to /api/host-sessions/:threadId/continue
    const capturedRequests: Array<{ url: string; method: string; body: any }> = [];
    const hostId = deriveHostId('dev-mac');
    const expectedThreadId = deriveHostSessionThreadLocalId(hostId, 'claude-code', 'cc-alpha-9876');

    const executed = await executeSessionsContinue({
      homeDir: tempHome,
      sessionId: 'cc-alpha',
      prompt: 'Follow-up prompt',
      sync: true,
      nowMs,
      hostnameImpl: () => 'dev-mac',
      loadCredentialsImpl: () => fakeCreds('https://issuer.example'),
      requireAuthContextImpl: async () => fakeAuth(),
      resolveGatewayClientImpl: async (opts) => ({
        podUrl: opts?.podUrl ?? 'https://pod.example/alice/',
        transportOrigin: opts?.url ?? 'https://pod.example',
        token: opts?.token ?? 'tok_test_continue',
      }) as any,
      fetchImpl: (async (url: RequestInfo | URL, init?: RequestInit) => {
        capturedRequests.push({
          url: String(url),
          method: init?.method ?? 'GET',
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        return new Response(JSON.stringify({ status: 'continued' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
      runner: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ type: 'result', session_id: 'cc-alpha-9876', result: 'All set with Bearer leak_token_999' }),
        stderr: '',
        timedOut: false,
      }),
    });

    expect(executed.synced).toBe(true);
    expect(executed.continuation.replyText).toBe('All set with Bearer [REDACTED]');
    expect(capturedRequests).toHaveLength(1);
    expect(capturedRequests[0]!.method).toBe('POST');
    expect(capturedRequests[0]!.url).toBe(`https://pod.example/api/host-sessions/${expectedThreadId}/continue`);
    expect(capturedRequests[0]!.body.replyText).toBe('All set with Bearer [REDACTED]');
    expect(capturedRequests[0]!.body.mode).toBe('resume');
    expect(capturedRequests[0]!.body.hostId).toBe(hostId);
  });

  it('uses defaultPiSessionRoots and default Antigravity brain root helpers under homeDir', () => {
    expect(defaultPiSessionRoots('/tmp/fake-home')).toEqual([path.join('/tmp/fake-home', '.pi', 'agent', 'sessions')]);
    expect(defaultAntigravityCliBrainRoots('/tmp/fake-home')).toEqual([path.join('/tmp/fake-home', '.gemini', 'antigravity-cli', 'brain')]);
    expect(defaultAntigravityAppBrainRoots('/tmp/fake-home')).toEqual([path.join('/tmp/fake-home', '.gemini', 'antigravity', 'brain')]);
  });

  it('chooses native-resume for Antigravity CLI sessions and pod-handoff for Desktop App sessions under homeDir', async () => {
    const nowMs = Date.parse('2026-12-26T10:00:00.000Z');
    const cliTranscript = path.join(tempHome, '.gemini', 'antigravity-cli', 'brain', 'agy-cli-100', '.system_generated', 'logs', 'transcript.jsonl');
    const appTranscript = path.join(tempHome, '.gemini', 'antigravity', 'brain', 'agy-app-200', '.system_generated', 'logs', 'transcript.jsonl');

    await writeJsonl(
      cliTranscript,
      [{ step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-12-26T09:00:00Z', content: '<USER_REQUEST>\nCLI prompt\n</USER_REQUEST>' }],
      nowMs - 120_000,
    );
    await writeJsonl(
      appTranscript,
      [{ step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-12-26T09:01:00Z', content: '<USER_REQUEST>\nApp prompt\n</USER_REQUEST>' }],
      nowMs - 120_000,
    );

    const cliDry = await executeSessionsContinue({
      homeDir: tempHome,
      sessionId: 'agy-cli-100',
      prompt: 'Follow up CLI',
      dryRun: true,
      nowMs,
      hostnameImpl: () => 'dev-mac',
    });
    expect(cliDry.continuation.strategy).toBe('native-resume');
    expect(cliDry.continuation.command.executable).toBe('agy');
    expect(cliDry.continuation.command.args[0]).toBe('--resume');
    expect(cliDry.continuation.command.args[1]).toBe('agy-cli-100');

    const appDry = await executeSessionsContinue({
      homeDir: tempHome,
      sessionId: 'agy-app-200',
      prompt: 'Follow up App',
      dryRun: true,
      nowMs,
      hostnameImpl: () => 'dev-mac',
    });
    expect(appDry.continuation.strategy).toBe('pod-handoff');
    expect(appDry.continuation.command.executable).toBe('agy');
    expect(appDry.continuation.command.args[0]).toBe('-p');
    expect(appDry.continuation.usedHandoff).toBe(true);
  });
});
