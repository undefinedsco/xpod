import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  buildActivityLabel,
  classifyActivityKind,
  ClaudeCodeSessionScanner,
  CodexContinuationAdapter,
  CodexSessionScanner,
  executeContinuation,
  executeHostRpc,
  executeReadMessagesJob,
  HostHarnessContinuationRegistry,
  HostHarnessScannerRegistry,
  MAX_ACTIVITY_DETAIL_CHARS,
  MAX_ACTIVITY_LABEL_CHARS,
  MAX_MESSAGE_ACTIVITIES,
  PiSessionScanner,
  runHostSessionContinueWorkerLoop,
  sanitizeMessageActivities,
  summarizeActivitiesForPreview,
} from '../src/host-sessions/index.js';

const tempDirs: string[] = [];

function createTempHome(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'xpod-activities-test-'));
  tempDirs.push(dir);
  return dir;
}

function writeJsonl(filePath: string, records: unknown[], ageSeconds = 300): string {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${records.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
  const t = new Date(Date.now() - ageSeconds * 1000);
  utimesSync(filePath, t, t);
  return filePath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('activity-utils', () => {
  test('classifyActivityKind maps known tool names and falls back to tool', () => {
    expect(classifyActivityKind('Bash')).toBe('command');
    expect(classifyActivityKind('exec_command')).toBe('command');
    expect(classifyActivityKind('shell')).toBe('command');
    expect(classifyActivityKind('run_command')).toBe('command');
    expect(classifyActivityKind('Read')).toBe('read');
    expect(classifyActivityKind('read_file')).toBe('read');
    expect(classifyActivityKind('view_file')).toBe('read');
    expect(classifyActivityKind('Edit')).toBe('edit');
    expect(classifyActivityKind('Write')).toBe('edit');
    expect(classifyActivityKind('MultiEdit')).toBe('edit');
    expect(classifyActivityKind('apply_patch')).toBe('edit');
    expect(classifyActivityKind('write_file')).toBe('edit');
    expect(classifyActivityKind('edit_file')).toBe('edit');
    expect(classifyActivityKind('Grep')).toBe('search');
    expect(classifyActivityKind('Glob')).toBe('search');
    expect(classifyActivityKind('search')).toBe('search');
    expect(classifyActivityKind('WebSearch')).toBe('search');
    expect(classifyActivityKind('WebFetch')).toBe('search');
    expect(classifyActivityKind('Agent')).toBe('subagent');
    expect(classifyActivityKind('Task')).toBe('subagent');
    expect(classifyActivityKind('invoke_subagent')).toBe('subagent');
    expect(classifyActivityKind('CustomUnknownTool')).toBe('tool');
  });

  test('buildActivityLabel emits concise redacted single-line labels without dumping contents', () => {
    const readLabel = buildActivityLabel('Read', { file_path: '/Users/alice/repo/src/index.ts' });
    expect(readLabel).toBe('Read index.ts');

    const cmdLabel = buildActivityLabel('Bash', { command: 'curl -H "Authorization: Bearer super_secret_tok_999" https://api.example.com\nsecond line' });
    expect(cmdLabel).toContain('Bearer [REDACTED]');
    expect(cmdLabel).not.toContain('super_secret_tok_999');
    expect(cmdLabel).not.toContain('\n');

    const patchLabel = buildActivityLabel('apply_patch', '*** Begin Patch\n*** Update File: packages/foo/bar.ts\n@@\n+huge content');
    expect(patchLabel).toBe('apply_patch bar.ts');

    const writeLabel = buildActivityLabel('Write', { file_path: '/tmp/secret.txt', content: 'A'.repeat(5000) });
    expect(writeLabel).toBe('Write secret.txt');
    expect(writeLabel.length).toBeLessThanOrEqual(MAX_ACTIVITY_LABEL_CHARS);

    const searchLabel = buildActivityLabel('Grep', { pattern: 'sanitizeMessageActivities' });
    expect(searchLabel).toBe('Grep sanitizeMessageActivities');

    const subagentLabel = buildActivityLabel('invoke_subagent', { Role: 'Code Reviewer' });
    expect(subagentLabel).toBe('invoke_subagent: Code Reviewer');
  });

  test('sanitizeMessageActivities enforces bounds, redaction, and strips control chars', () => {
    const raw = Array.from({ length: MAX_MESSAGE_ACTIVITIES + 10 }, (_, idx) => ({
      id: `act-${idx}\u0000\u0007`,
      kind: idx === 0 ? 'invalid_kind' : 'command',
      toolName: 'Bash\u001b',
      label: `echo sk-proj-1234567890abcdef1234 ${'x'.repeat(250)}`,
      detail: `Bearer token_secret_value_123456 ${'d'.repeat(400)}\u0000`,
      status: idx === 0 ? 'unknown_status' : 'completed',
    }));

    const sanitized = sanitizeMessageActivities(raw);
    expect(sanitized).toBeDefined();
    expect(sanitized!.length).toBe(MAX_MESSAGE_ACTIVITIES);
    expect(sanitized![0]!.id).toBe('act-0');
    expect(sanitized![0]!.kind).toBe('command');
    expect(sanitized![0]!.status).toBeUndefined();
    expect(sanitized![0]!.label.length).toBeLessThanOrEqual(MAX_ACTIVITY_LABEL_CHARS);
    expect(sanitized![0]!.label).not.toContain('sk-proj-1234567890abcdef1234');
    expect(sanitized![0]!.label).toContain('[REDACTED]');
    expect(sanitized![0]!.detail!.length).toBeLessThanOrEqual(MAX_ACTIVITY_DETAIL_CHARS);
    expect(sanitized![0]!.detail!).not.toContain('token_secret_value_123456');
    expect(sanitized![0]!.detail!).toContain('Bearer [REDACTED]');
    expect(sanitized![0]!.detail!).not.toMatch(/[\u0000-\u001f\u007f]/u);

    expect(sanitizeMessageActivities([])).toBeUndefined();
    expect(sanitizeMessageActivities(undefined)).toBeUndefined();
  });

  test('summarizeActivitiesForPreview summarizes one or multiple activities', () => {
    expect(summarizeActivitiesForPreview([{ id: '1', kind: 'read', toolName: 'Read', label: 'Read app.ts' }])).toBe('Read app.ts');
    expect(summarizeActivitiesForPreview([
      { id: '1', kind: 'read', toolName: 'Read', label: 'Read app.ts' },
      { id: '2', kind: 'command', toolName: 'Bash', label: 'bun test' },
    ])).toBe('Read app.ts (+1 more)');
  });
});

describe('scanners tool activity extraction', () => {
  test('ClaudeCodeSessionScanner preserves consecutive tool-only turns, pairs tool_result, and redacts secrets', async () => {
    const homeDir = createTempHome();
    const sessionId = 'cc-tools-1';
    writeJsonl(path.join(homeDir, '.claude', 'projects', 'demo', `${sessionId}.jsonl`), [
      {
        type: 'user',
        uuid: 'u1',
        sessionId,
        cwd: '/tmp/demo',
        timestamp: '2026-04-01T00:00:00.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'Run checks' }] },
      },
      {
        type: 'assistant',
        uuid: 'a1',
        sessionId,
        timestamp: '2026-04-01T00:00:01.000Z',
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          content: [
            { type: 'tool_use', id: 'tu-read', name: 'Read', input: { file_path: '/tmp/demo/src/app.ts' } },
          ],
        },
      },
      {
        type: 'user',
        uuid: 'u2',
        sessionId,
        timestamp: '2026-04-01T00:00:02.000Z',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tu-read', content: 'const secret = "sk-proj-1234567890abcdef1234";', is_error: false },
          ],
        },
      },
      {
        type: 'assistant',
        uuid: 'a2',
        sessionId,
        timestamp: '2026-04-01T00:00:03.000Z',
        message: {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'tu-bash', name: 'Bash', input: { command: 'bun test --token sk-proj-9999999999abcdef9999' } },
          ],
        },
      },
      {
        type: 'user',
        uuid: 'u3',
        sessionId,
        timestamp: '2026-04-01T00:00:04.000Z',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tu-bash', content: 'FAIL src/app.test.ts\nCommand exited with code 1 with Bearer abcdefghijklmnop', is_error: true },
          ],
        },
      },
    ]);

    const scanner = new ClaudeCodeSessionScanner();
    const [summary] = await scanner.scan({ homeDir, withMessages: true, maxMessages: 20 });
    expect(summary).toBeDefined();
    expect(summary!.messages!.map((m) => m.key)).toEqual(['u1', 'a1', 'a2']);
    expect(summary!.messages![1]!.content).toBe('');
    expect(summary!.messages![1]!.activities).toEqual([
      { id: 'tu-read', kind: 'read', toolName: 'Read', label: 'Read app.ts', status: 'completed' },
    ]);
    expect(summary!.messages![2]!.content).toBe('');
    expect(summary!.messages![2]!.activities).toHaveLength(1);
    const bashAct = summary!.messages![2]!.activities![0]!;
    expect(bashAct.kind).toBe('command');
    expect(bashAct.status).toBe('failed');
    expect(bashAct.label).toContain('[REDACTED]');
    expect(bashAct.label).not.toContain('sk-proj-9999999999abcdef9999');
    expect(bashAct.detail).toContain('Command exited with code 1');
    expect(bashAct.detail).toContain('Bearer [REDACTED]');
    expect(bashAct.detail).not.toContain('abcdefghijklmnop');
    // Prefers non-empty text message for preview when one exists.
    expect(summary!.lastMessagePreview).toBe('Run checks');
  });

  test('CodexSessionScanner pairs function_call / custom_tool_call with outputs and preserves tool-only turns', async () => {
    const homeDir = createTempHome();
    const sessionId = 'cx-tools-1';
    writeJsonl(path.join(homeDir, '.codex', 'sessions', '2026', '04', '01', `rollout-${sessionId}.jsonl`), [
      { type: 'session_meta', timestamp: '2026-04-01T00:00:00.000Z', payload: { id: sessionId, cwd: '/tmp/demo' } },
      {
        type: 'response_item',
        timestamp: '2026-04-01T00:00:01.000Z',
        payload: { type: 'message', id: 'm1', role: 'user', content: [{ type: 'input_text', text: 'Inspect files' }] },
      },
      {
        type: 'response_item',
        timestamp: '2026-04-01T00:00:02.000Z',
        payload: {
          type: 'function_call',
          id: 'fc-1',
          call_id: 'call-1',
          name: 'exec_command',
          arguments: JSON.stringify({ cmd: 'bun run build' }),
        },
      },
      {
        type: 'response_item',
        timestamp: '2026-04-01T00:00:03.000Z',
        payload: {
          type: 'function_call_output',
          call_id: 'call-1',
          output: 'Build ok\n12 tests passed',
        },
      },
      {
        type: 'response_item',
        timestamp: '2026-04-01T00:00:04.000Z',
        payload: {
          type: 'custom_tool_call',
          id: 'ctc-1',
          call_id: 'call-2',
          name: 'apply_patch',
          input: '*** Begin Patch\n*** Update File: src/server.ts\n@@\n+ok',
        },
      },
      {
        type: 'response_item',
        timestamp: '2026-04-01T00:00:05.000Z',
        payload: {
          type: 'custom_tool_call_output',
          call_id: 'call-2',
          output: 'Command exited with code 2: patch conflict',
        },
      },
    ]);

    const scanner = new CodexSessionScanner();
    const [summary] = await scanner.scan({ homeDir, withMessages: true });
    expect(summary).toBeDefined();
    expect(summary!.messages!.map((m) => m.key)).toEqual(['m1', 'fc-1', 'ctc-1']);
    expect(summary!.messages![1]!.activities).toEqual([
      {
        id: 'call-1',
        kind: 'command',
        toolName: 'exec_command',
        label: 'bun run build',
        detail: '12 tests passed',
        status: 'completed',
      },
    ]);
    expect(summary!.messages![2]!.activities).toEqual([
      {
        id: 'call-2',
        kind: 'edit',
        toolName: 'apply_patch',
        label: 'apply_patch server.ts',
        detail: 'Command exited with code 2: patch conflict',
        status: 'failed',
      },
    ]);
  });

  test('PiSessionScanner extracts toolCall / tool_use blocks and pairs toolResult', async () => {
    const homeDir = createTempHome();
    const sessionId = 'pi-tools-1';
    writeJsonl(path.join(homeDir, '.pi', 'agent', 'sessions', `${sessionId}.jsonl`), [
      { type: 'session', id: sessionId, cwd: '/tmp/demo', timestamp: '2026-04-01T00:00:00.000Z' },
      {
        type: 'message',
        id: 'p1',
        timestamp: '2026-04-01T00:00:01.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'Check config' }] },
      },
      {
        type: 'message',
        id: 'p2',
        timestamp: '2026-04-01T00:00:02.000Z',
        message: {
          role: 'assistant',
          content: [
            { type: 'toolCall', id: 'tc-1', name: 'read_file', arguments: { path: '/tmp/demo/config.json' } },
            { type: 'tool_use', id: 'tu-2', name: 'shell', input: { command: 'ls -la' } },
          ],
        },
      },
      {
        type: 'message',
        id: 'p3',
        timestamp: '2026-04-01T00:00:03.000Z',
        message: { role: 'toolResult', toolCallId: 'tc-1', isError: false, content: [{ type: 'text', text: '{}' }] },
      },
      {
        type: 'message',
        id: 'p4',
        timestamp: '2026-04-01T00:00:04.000Z',
        message: { role: 'toolResult', toolCallId: 'tu-2', isError: true, content: 'permission denied' },
      },
    ]);

    const scanner = new PiSessionScanner();
    const [summary] = await scanner.scan({ homeDir, withMessages: true });
    expect(summary).toBeDefined();
    expect(summary!.messages!.map((m) => m.key)).toEqual(['p1', 'p2']);
    expect(summary!.messages![1]!.activities).toEqual([
      { id: 'tc-1', kind: 'read', toolName: 'read_file', label: 'read_file config.json', status: 'completed' },
      { id: 'tu-2', kind: 'command', toolName: 'shell', label: 'ls -la', detail: 'permission denied', status: 'failed' },
    ]);
  });

  test('CodexSessionScanner keeps event-only sessions that also contain response_item tool calls', async () => {
    const homeDir = createTempHome();
    const sessionId = 'cx-event-only-1';
    writeJsonl(path.join(homeDir, '.codex', 'sessions', '2026', '04', '02', `rollout-${sessionId}.jsonl`), [
      { type: 'session_meta', timestamp: '2026-04-02T00:00:00.000Z', payload: { id: sessionId, cwd: '/tmp/demo' } },
      {
        type: 'event_msg',
        timestamp: '2026-04-02T00:00:01.000Z',
        payload: { type: 'user_message', id: 'ev-u1', message: 'Check status' },
      },
      {
        type: 'response_item',
        timestamp: '2026-04-02T00:00:02.000Z',
        payload: {
          type: 'function_call',
          id: 'fc-ev-1',
          call_id: 'call-ev-1',
          name: 'exec_command',
          arguments: JSON.stringify({ cmd: 'git status' }),
        },
      },
      {
        type: 'event_msg',
        timestamp: '2026-04-02T00:00:03.000Z',
        payload: { type: 'agent_message', id: 'ev-a1', message: 'Clean working tree.' },
      },
    ]);

    const scanner = new CodexSessionScanner();
    const [summary] = await scanner.scan({ homeDir, withMessages: true });
    expect(summary).toBeDefined();
    expect(summary!.messages!.map((m) => m.key)).toEqual(['ev-u1', 'ev-a1']);
    expect(summary!.messages![1]!.content).toBe('Clean working tree.');
  });

  test('ClaudeCodeSessionScanner honors explicit is_error=false on Read outputs mentioning exit codes and ignores duplicate tool_use keys', async () => {
    const homeDir = createTempHome();
    const sessionId = 'cc-read-false-err';
    writeJsonl(path.join(homeDir, '.claude', 'projects', 'demo', `${sessionId}.jsonl`), [
      {
        type: 'user',
        uuid: 'u1',
        sessionId,
        cwd: '/tmp/demo',
        timestamp: '2026-04-02T00:00:00.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'Read fixture' }] },
      },
      {
        type: 'assistant',
        uuid: 'a-dup',
        sessionId,
        timestamp: '2026-04-02T00:00:01.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'tu-read-1', name: 'Read', input: { file_path: '/tmp/demo/fixture.ts' } }],
        },
      },
      {
        type: 'assistant',
        uuid: 'a-dup',
        sessionId,
        timestamp: '2026-04-02T00:00:01.500Z',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'tu-read-1', name: 'Read', input: { file_path: '/tmp/demo/overwrite.ts' } }],
        },
      },
      {
        type: 'user',
        uuid: 'u2',
        sessionId,
        timestamp: '2026-04-02T00:00:02.000Z',
        message: {
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: 'tu-read-1',
            is_error: false,
            content: 'expect(msg).toContain("Command exited with code 1");\n// normal test assertion',
          }],
        },
      },
    ]);

    const scanner = new ClaudeCodeSessionScanner();
    const [summary] = await scanner.scan({ homeDir, withMessages: true });
    expect(summary).toBeDefined();
    expect(summary!.messages!.map((m) => m.key)).toEqual(['u1', 'a-dup']);
    expect(summary!.messages![1]!.activities).toEqual([{
      id: 'tu-read-1',
      kind: 'read',
      toolName: 'Read',
      label: 'Read fixture.ts',
      status: 'completed',
    }]);
  });
});

describe('wire propagation and worker cwd parity', () => {
  test('executeReadMessagesJob and executeHostRpc forward sanitized activities through pagination', async () => {
    const registry = new HostHarnessScannerRegistry().register({
      id: 'mock',
      displayName: 'Mock',
      resumable: true,
      scan: async () => [{
        harnessId: 'mock',
        harnessName: 'Mock',
        nativeSessionId: 's-1',
        title: 'Demo',
        sourcePath: '/tmp/mock.jsonl',
        status: 'completed',
        resumable: true,
        createdAt: '2026-04-01T00:00:00.000Z',
        updatedAt: '2026-04-01T00:00:01.000Z',
        messageCount: 2,
        messages: [
          { key: 'm1', role: 'user', content: 'hi', createdAt: '2026-04-01T00:00:00.000Z' },
          {
            key: 'm2',
            role: 'assistant',
            content: '',
            createdAt: '2026-04-01T00:00:01.000Z',
            activities: [{
              id: 'a1',
              kind: 'command',
              toolName: 'Bash',
              label: 'curl Bearer super_secret_token_999',
              status: 'completed',
            }],
          },
        ],
      }],
    });

    const page = await executeReadMessagesJob(
      { harnessId: 'mock', nativeSessionId: 's-1', afterCursor: 'm1', limit: 10 },
      { scannerRegistry: registry },
    );
    expect(page.messages).toEqual([{
      key: 'm2',
      role: 'assistant',
      content: '',
      createdAt: '2026-04-01T00:00:01.000Z',
      activities: [{
        id: 'a1',
        kind: 'command',
        toolName: 'Bash',
        label: 'curl Bearer [REDACTED]',
        status: 'completed',
      }],
    }]);

    const rpc = await executeHostRpc('read_messages', { harnessId: 'mock', nativeSessionId: 's-1' }, { scannerRegistry: registry });
    expect(rpc.ok).toBe(true);
    if (!rpc.ok || !('messages' in rpc.result)) throw new Error('Expected messages');
    expect(rpc.result.messages[0]!.activities).toBeUndefined();
    expect(rpc.result.messages[1]!.activities![0]!.label).toBe('curl Bearer [REDACTED]');
  });

  test('worker.ts returns cwd on op === start outcome', async () => {
    const cwdDir = createTempHome();
    let postedBody: Record<string, unknown> | undefined;
    const continuationRegistry = new HostHarnessContinuationRegistry().register({
      harnessId: 'mock-create',
      displayName: 'Mock Create',
      supportsResume: true,
      supportsTakeover: false,
      supportsFork: false,
      supportsCreate: true,
      buildCommand: (input) => ({
        harnessId: 'mock-create',
        strategy: 'native-resume',
        executable: 'mock',
        args: [input.prompt],
        prompt: input.prompt,
        usedHandoff: false,
      }),
      buildCreateCommand: (input) => ({
        harnessId: 'mock-create',
        strategy: 'native-resume',
        executable: 'mock',
        args: [input.prompt],
        prompt: input.prompt,
        usedHandoff: false,
      }),
      parseOutput: () => ({ replyText: 'created', newNativeSessionId: 'new-1' }),
    });

    const stats = await runHostSessionContinueWorkerLoop({
      gatewayUrl: 'http://127.0.0.1:3000',
      deviceId: 'dev-1',
      auth: { type: 'node', nodeToken: 'tok' },
      once: true,
      enableWebRtc: false,
      continuationRegistry,
      runner: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
      fetchImpl: async (url, init) => {
        const target = String(url);
        if (target.includes('/jobs/next')) {
          return new Response(JSON.stringify({
            job: {
              jobId: 'job-start-1',
              op: 'start',
              claimToken: 'claim-1',
              ownerWebId: 'https://example.org/me#id',
              podUrl: 'https://example.org/',
              targetDeviceId: 'dev-1',
              activeWithinSeconds: 30,
              request: {
                threadId: 'hs_1',
                threadIri: 'host-session://dev-1/mock-create/hs_1',
                chatIri: 'host-session://dev-1/mock-create',
                harnessId: 'mock-create',
                harnessName: 'Mock Create',
                nativeSessionId: 'hs_1',
                deviceId: 'dev-1',
                hostId: 'dev-1',
                cwd: cwdDir,
                prompt: 'hello',
              },
            },
          }), { status: 200 });
        }
        postedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });

    expect(stats.completed).toBe(1);
    const outcome = postedBody?.outcome as Record<string, unknown> | undefined;
    expect(outcome?.ok).toBe(true);
    expect(outcome?.cwd).toBe(path.resolve(cwdDir));
    expect(outcome?.newNativeSessionId).toBe('new-1');
  });
});

describe('CodexContinuationAdapter 0.180 and non-git fixes', () => {
  test('caches queue --resume probe once and includes --resume when supported', async () => {
    const homeDir = createTempHome();
    const sourcePath = writeJsonl(path.join(homeDir, 'active.jsonl'), [{ type: 'session_meta' }], 1);
    const threadId = '01a2cc35-cce2-79d0-b1ea-f8eae262fe1c';
    const msgId = '01a2cc36-05e6-7ba3-b294-61e016c1d7e0';
    let probeCalls = 0;

    const adapter = new CodexContinuationAdapter({
      isAppServerRunning: () => true,
      supportsQueueResume: async () => {
        probeCalls += 1;
        return true;
      },
    });
    const registry = new HostHarnessContinuationRegistry().register(adapter);
    const seenArgs: string[][] = [];

    for (let i = 0; i < 2; i += 1) {
      const result = await executeContinuation({
        harnessId: 'codex',
        nativeSessionId: threadId,
        prompt: `turn-${i}`,
        mode: 'resume',
        sourcePath,
        activeWithinSeconds: 60,
        registry,
        runner: async (input) => {
          seenArgs.push(input.args);
          return { exitCode: 0, stdout: `Queued message ${msgId} for thread ${threadId}.\n`, stderr: '', timedOut: false };
        },
      });
      expect(result.ok).toBe(true);
    }

    expect(probeCalls).toBe(1);
    expect(seenArgs).toEqual([
      ['queue', '--thread', threadId, '--resume', '--message=turn-0'],
      ['queue', '--thread', threadId, '--resume', '--message=turn-1'],
    ]);
  });

  test('fails closed to omitting --resume when queue help probe throws', async () => {
    const homeDir = createTempHome();
    const sourcePath = writeJsonl(path.join(homeDir, 'active.jsonl'), [{ type: 'session_meta' }], 1);
    const threadId = '01a2cc35-cce2-79d0-b1ea-f8eae262fe1c';
    const msgId = '01a2cc36-05e6-7ba3-b294-61e016c1d7e0';
    let probeCalls = 0;

    const adapter = new CodexContinuationAdapter({
      isAppServerRunning: () => true,
      supportsQueueResume: async () => {
        probeCalls += 1;
        throw new Error('codex binary missing');
      },
    });
    const registry = new HostHarnessContinuationRegistry().register(adapter);
    const seenArgs: string[][] = [];

    const result = await executeContinuation({
      harnessId: 'codex',
      nativeSessionId: threadId,
      prompt: 'hi',
      mode: 'resume',
      sourcePath,
      activeWithinSeconds: 60,
      registry,
      runner: async (input) => {
        seenArgs.push(input.args);
        return { exitCode: 0, stdout: `Queued message ${msgId} for thread ${threadId}.\n`, stderr: '', timedOut: false };
      },
    });
    await adapter.probeRuntimeCapabilities();

    expect(result.ok).toBe(true);
    expect(probeCalls).toBe(1);
    expect(seenArgs).toEqual([['queue', '--thread', threadId, '--message=hi']]);
  });
});
