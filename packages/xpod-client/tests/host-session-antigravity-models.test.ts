import { describe, expect, spyOn, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  AntigravityContinuationAdapter,
  ClaudeCodeContinuationAdapter,
  CodexContinuationAdapter,
  HostHarnessContinuationRegistry,
  executeContinuation,
  executeCreateSession,
  executeHostRpc,
  parseAgyModelsOutput,
  redactCommandArgsForDisplay,
  type ContinueRunnerInput,
  type HostHarnessModelOption,
} from '../src/index.js';

describe('AntigravityContinuationAdapter create/model/discoverModels', () => {
  test('supportsCreate is true and buildCreateCommand forwards validated model with redacted -p=', () => {
    const adapter = new AntigravityContinuationAdapter({
      listModels: async () => [],
    });
    expect(adapter.supportsCreate).toBe(true);

    const withModel = adapter.buildCreateCommand({
      prompt: 'Reply with exactly: ORCH_OK',
      cwd: '/tmp/work',
      model: 'gemini-pro-orchestrator-neon',
    });
    expect(withModel).toMatchObject({
      harnessId: 'antigravity',
      strategy: 'native-resume',
      executable: 'agy',
      args: ['--model', 'gemini-pro-orchestrator-neon', '-p=Reply with exactly: ORCH_OK', '--output-format', 'json'],
      usedHandoff: false,
    });

    const withoutModel = adapter.buildCreateCommand({
      prompt: '--dangerously-skip-permissions',
      cwd: '/tmp/work',
    });
    expect(withoutModel.args).toEqual(['-p=--dangerously-skip-permissions', '--output-format', 'json']);
    expect(redactCommandArgsForDisplay(withoutModel.args, withoutModel.prompt)).toEqual([
      '-p=<prompt-redacted>',
      '--output-format',
      'json',
    ]);

    expect(() => adapter.buildCreateCommand({
      prompt: 'hello',
      cwd: '/tmp/work',
      model: '--bad-flag',
    })).toThrow();
  });

  test('buildCommand forwards model on CLI resume/takeover and keeps Desktop App pod-handoff only', () => {
    const cliRoot = '/Users/alice/.gemini/antigravity-cli/brain';
    const appRoot = '/Users/alice/.gemini/antigravity/brain';
    const adapter = new AntigravityContinuationAdapter({
      cliBrainRoots: [cliRoot],
      appBrainRoots: [appRoot],
      listModels: async () => [],
    });

    const cliResume = adapter.buildCommand({
      nativeSessionId: 'conv-123',
      prompt: 'follow up',
      mode: 'resume',
      model: 'gemini-pro-orchestrator-neon',
      sourcePath: `${cliRoot}/conv-123/.system_generated/logs/transcript.jsonl`,
    });
    expect(cliResume).toMatchObject({
      strategy: 'native-resume',
      executable: 'agy',
      args: ['--resume', 'conv-123', '--model', 'gemini-pro-orchestrator-neon', '-p=follow up', '--output-format', 'json'],
      usedHandoff: false,
    });

    const appPath = `${appRoot}/app-456/.system_generated/logs/transcript.jsonl`;
    expect(adapter.resolveCapabilities({ sourcePath: appPath })).toMatchObject({
      resumable: false,
      canTakeover: false,
      canFork: true,
    });
    const appCmd = adapter.buildCommand({
      nativeSessionId: 'app-456',
      prompt: 'follow up app',
      mode: 'resume',
      model: 'gemini-pro-orchestrator-neon',
      sourcePath: appPath,
    });
    expect(appCmd.strategy).toBe('pod-handoff');
    expect(appCmd.usedHandoff).toBe(true);
    expect(appCmd.args).not.toContain('--resume');
  });

  test('parseAgyModelsOutput ignores header/invalid lines and deduplicates by id', () => {
    const raw = [
      'Fetching available models...',
      '',
      'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
      'gemini-4-neon-high\tGemini Neon (High)',
      '--injected-flag\tBad Model',
      'bad id with spaces\tInvalid',
      'gemini-pro-orchestrator-neon\tDuplicate Name',
      'no-tab-line',
    ].join('\n');

    expect(parseAgyModelsOutput(raw)).toEqual([
      { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
      { id: 'gemini-4-neon-high', name: 'Gemini Neon (High)' },
    ]);
  });

  test('discoverModels caches results for 60s and fails closed to [] on error', async () => {
    let nowMs = 1_700_000_000_000;
    const nowSpy = spyOn(Date, 'now').mockImplementation(() => nowMs);
    try {
      let calls = 0;
      const adapter = new AntigravityContinuationAdapter({
        listModels: async (): Promise<HostHarnessModelOption[]> => {
          calls += 1;
          return calls === 1
            ? [
              { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
              { id: '--bad', name: 'Bad' },
            ]
            : [{ id: 'gemini-4-neon-high', name: 'Gemini Neon (High)' }];
        },
      });

      const first = await adapter.discoverModels();
      const second = await adapter.discoverModels();
      expect(calls).toBe(1);
      expect(first).toEqual([{ id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' }]);
      expect(second).toEqual(first);

      nowMs += 60_001;
      const third = await adapter.discoverModels();
      expect(calls).toBe(2);
      expect(third).toEqual([{ id: 'gemini-4-neon-high', name: 'Gemini Neon (High)' }]);

      const failingAdapter = new AntigravityContinuationAdapter({
        listModels: async () => {
          throw new Error('agy not found');
        },
      });
      expect(await failingAdapter.discoverModels()).toEqual([]);
    } finally {
      nowSpy.mockRestore();
    }
  });
});

describe('Claude/Codex model forwarding and executeContinuation/executeCreateSession', () => {
  test('Claude and Codex forward validated model on resume (not on codex queue)', async () => {
    const claude = new ClaudeCodeContinuationAdapter();
    expect(claude.buildCommand({
      nativeSessionId: 'cc-1',
      prompt: 'hi',
      mode: 'resume',
      model: 'claude-sonnet-4-5',
    }).args).toEqual(['--resume', 'cc-1', '-p', '--output-format', 'stream-json', '--verbose', '--model', 'claude-sonnet-4-5', '--', 'hi']);

    const codex = new CodexContinuationAdapter();
    expect(codex.buildCommand({
      nativeSessionId: 'cx-1',
      prompt: 'hi',
      mode: 'resume',
      model: 'gpt-5',
      sessionActive: false,
    }).args).toEqual(['exec', 'resume', 'cx-1', '--json', '--skip-git-repo-check', '--model', 'gpt-5', '--', 'hi']);

    const queued = codex.buildCommand({
      nativeSessionId: 'cx-1',
      prompt: 'hi',
      mode: 'resume',
      model: 'gpt-5',
      sessionActive: true,
    });
    expect(queued.strategy).toBe('native-queue');
    expect(queued.args).toEqual(['queue', '--thread', 'cx-1', '--message=hi']);
    expect(queued.args).not.toContain('--model');

    const registry = new HostHarnessContinuationRegistry().register(new AntigravityContinuationAdapter({
      cliBrainRoots: ['/Users/alice/.gemini/antigravity-cli/brain'],
      appBrainRoots: ['/Users/alice/.gemini/antigravity/brain'],
      listModels: async () => [],
    }));
    const calls: ContinueRunnerInput[] = [];
    const execRes = await executeContinuation({
      harnessId: 'antigravity',
      nativeSessionId: 'conv-abc',
      prompt: 'turn 2',
      model: 'gemini-pro-orchestrator-neon',
      registry,
      runner: async (input) => {
        calls.push(input);
        return {
          exitCode: 0,
          timedOut: false,
          stderr: '',
          stdout: JSON.stringify({ conversation_id: 'conv-abc', response: 'ORCH_T2' }),
        };
      },
    });
    expect(execRes.ok).toBe(true);
    expect(calls[0]?.args).toEqual([
      '--resume',
      'conv-abc',
      '--model',
      'gemini-pro-orchestrator-neon',
      '-p=turn 2',
      '--output-format',
      'json',
    ]);
  });

  test('executeCreateSession falls back to defaultCwd when cwd is omitted/blank and rejects invalid explicit cwd', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'xpod-agy-default-cwd-'));
    try {
      const registry = new HostHarnessContinuationRegistry().register(new AntigravityContinuationAdapter({
        listModels: async () => [],
      }));
      const calls: ContinueRunnerInput[] = [];
      const runner = async (input: ContinueRunnerInput) => {
        calls.push(input);
        return {
          exitCode: 0,
          timedOut: false,
          stderr: '',
          stdout: JSON.stringify({ conversation_id: 'conv-new-1', response: 'ORCH_OK' }),
        };
      };

      const omitted = await executeCreateSession({
        harnessId: 'antigravity',
        prompt: 'hello',
        defaultCwd: dir,
        model: 'gemini-pro-orchestrator-neon',
        registry,
        runner,
      });
      expect(omitted.ok).toBe(true);
      if (omitted.ok) {
        expect(omitted.cwd).toBe(dir);
        expect(omitted.newNativeSessionId).toBe('conv-new-1');
      }

      const blank = await executeCreateSession({
        harnessId: 'antigravity',
        prompt: 'hello',
        cwd: '   ',
        defaultCwd: dir,
        registry,
        runner,
      });
      expect(blank.ok).toBe(true);
      expect(calls).toHaveLength(2);
      expect(calls[0]?.cwd).toBe(dir);
      expect(calls[1]?.cwd).toBe(dir);

      for (const badCwd of ['relative/path', `${dir}\n`, path.join(dir, 'missing')]) {
        const res = await executeCreateSession({
          harnessId: 'antigravity',
          prompt: 'hello',
          cwd: badCwd,
          defaultCwd: dir,
          registry,
          runner,
        });
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.code).toBe('invalid_request');
          expect(res.status).toBe(400);
        }
      }
      expect(calls).toHaveLength(2);

      // RPC start without cwd uses options.cwd fallback; RPC continue forwards model.
      const rpcStart = await executeHostRpc('start', {
        harnessId: 'antigravity',
        prompt: 'rpc start',
        model: 'gemini-pro-orchestrator-neon',
      }, {
        cwd: dir,
        continuationRegistry: registry,
        runner,
      });
      expect(rpcStart.ok).toBe(true);
      expect(calls[2]?.cwd).toBe(dir);

      const rpcContinue = await executeHostRpc('continue', {
        harnessId: 'antigravity',
        nativeSessionId: 'conv-new-1',
        prompt: 'rpc cont',
        model: 'gemini-pro-orchestrator-neon',
      }, {
        continuationRegistry: registry,
        runner,
      });
      expect(rpcContinue.ok).toBe(true);
      expect(calls[3]?.args).toContain('--model');
      expect(calls[3]?.args).toContain('gemini-pro-orchestrator-neon');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
