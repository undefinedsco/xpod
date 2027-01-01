import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { chmod, mkdtemp, mkdir, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { CliAuthContext, StoredCredentials } from '@undefineds.co/xpod-client';
import {
  createDefaultHostHarnessRegistry,
  HostHarnessScannerRegistry,
  redactSecrets,
  sanitizeText,
  type HostHarnessSessionSummary,
} from '../src/lib/host-sessions';
import {
  executeSessionsList,
  executeSessionsScan,
  executeSessionsSync,
  executeSessionsSyncWatch,
  resolveHostDeviceId,
  sessionFingerprint,
} from '../src/commands/sessions';

let tempHome = '';

async function writeJsonl(filePath: string, records: Array<Record<string, unknown> | string>, mtimeMs?: number): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const content = records
    .map((entry) => (typeof entry === 'string' ? entry : JSON.stringify(entry)))
    .join('\n') + '\n';
  await writeFile(filePath, content, 'utf8');
  if (mtimeMs !== undefined) {
    const dt = new Date(mtimeMs);
    await utimes(filePath, dt, dt);
  }
}

async function writeJson(filePath: string, value: unknown, mtimeMs?: number): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify(value), 'utf8');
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
    accessToken: 'tok_test_value',
    ...overrides,
  } as CliAuthContext;
}

function fakeCreds(url = 'https://issuer.example'): StoredCredentials {
  return { url } as StoredCredentials;
}

beforeEach(async () => {
  tempHome = await mkdtemp(path.join(os.tmpdir(), 'xpod-host-sessions-test-'));
});

afterEach(async () => {
  if (tempHome) {
    await rm(tempHome, { recursive: true, force: true });
  }
});

describe('host harness secret redaction & truncation', () => {
  it.each([
    ['PGPASSWORD=hunter2hunter2 psql', 'hunter2'],
    ['+DB_PASSWORD="s3cret pass"', 's3cret'],
    ['password: hunter2', 'hunter2'],
    ['{"clientSecret":"abc123def"}', 'abc123def'],
    ['AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG', 'wJalr'],
    ['aws AKIAIOSFODNN7EXAMPLE', 'AKIAIOSFODNN7EXAMPLE'],
    ['cookie eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl', 'eyJzdWIi'],
    ['Authorization: Basic dXNlcjpwYXNz', 'dXNlcjpwYXNz'],
    ['postgres://app:hunter2@db/x', 'hunter2'],
    ['curl -u me:hunter2 https://x.test', 'hunter2'],
    ['deploy --token hunter2', 'hunter2'],
    ['-----BEGIN PRIVATE KEY-----\nMIICut', 'MIICut'],
  ])('redacts %s', (text, secret) => {
    const redacted = redactSecrets(text);
    expect(redacted).not.toContain(secret);
    expect(redacted).toContain('[REDACTED');
    expect(redactSecrets(redacted)).toBe(redacted);
  });

  it('keeps what only looks like one', () => {
    for (const text of ['max_tokens: 2000', 'token: string;', 'echo $GITHUB_TOKEN', 'TOKEN=$CI_TOKEN', 'npm install jsdom', 'Basic setup of the tokenizer']) {
      expect(redactSecrets(text)).toBe(text);
    }
  });

  it('stays fast on one long line', () => {
    const started = performance.now();
    redactSecrets('a'.repeat(200_000) + ' ' + 'token'.repeat(40_000));
    expect(performance.now() - started < 1_000).toBe(true);
  });

  it('redacts bearer tokens, api keys, github tokens, slack tokens, PEM blocks, and query secrets', () => {
    const pem = [
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIEowIBAAKCAQEAtestsecret',
      '-----END RSA PRIVATE KEY-----',
    ].join('\n');
    const sample = [
      'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc.def',
      'OpenAI sk-proj-1234567890abcdef1234567890',
      'GitHub ghp_1234567890abcdefghij123456',
      'GitHubPAT github_pat_1234567890abcdefghij_1234',
      'Google AIzaSyD1234567890abcdefghij12345',
      'Slack xoxb-1234567890-abcdefghij',
      'Link https://example.com/cb?token=secretTok&password=myPass&secret=s3cr3t&ok=1',
      pem,
    ].join('\n');

    const redacted = redactSecrets(sample);
    expect(redacted).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9');
    expect(redacted).not.toContain('sk-proj-1234567890abcdef1234567890');
    expect(redacted).not.toContain('ghp_1234567890abcdefghij123456');
    expect(redacted).not.toContain('github_pat_1234567890abcdefghij_1234');
    expect(redacted).not.toContain('AIzaSyD1234567890abcdefghij12345');
    expect(redacted).not.toContain('xoxb-1234567890-abcdefghij');
    expect(redacted).not.toContain('secretTok');
    expect(redacted).not.toContain('myPass');
    expect(redacted).not.toContain('s3cr3t');
    expect(redacted).not.toContain('MIIEowIBAAKCAQEAtestsecret');
    expect(redacted).toContain('Bearer [REDACTED]');
    expect(redacted).toContain('token=[REDACTED]');
    expect(redacted).toContain('password=[REDACTED]');
    expect(redacted).toContain('secret=[REDACTED]');
    expect(redacted).toContain('ok=1');
    expect(redacted).toContain('[REDACTED_PRIVATE_KEY]');
  });

  it('truncates long messages at default 4000 chars', () => {
    const longText = 'a'.repeat(5_000);
    const sanitized = sanitizeText(longText);
    expect(sanitized.length).toBe(4_000);
    expect(sanitized.endsWith('… [truncated]')).toBe(true);
  });
});

describe('default host harness scanner registry', () => {
  it('registers all 5 built-in scanners and gracefully returns [] when dirs are missing', async () => {
    const registry = createDefaultHostHarnessRegistry();
    expect(registry.list().map((s) => s.id)).toEqual([
      'claude-code',
      'codex',
      'antigravity',
      'opencode',
      'pi',
    ]);
    const sessions = await registry.scan({ homeDir: tempHome });
    expect(sessions).toEqual([]);
  });

  it('scans Claude Code logs, skips noise and malformed lines, and redacts secrets', async () => {
    await writeJsonl(
      path.join(tempHome, '.claude', 'projects', 'proj-a', 'session-1.jsonl'),
      [
        '{not-valid-json',
        { type: 'queue-operation', timestamp: '2026-12-26T01:00:00Z', sessionId: 'cc-1', content: 'noise' },
        { type: 'attachment', timestamp: '2026-12-26T01:00:01Z', sessionId: 'cc-1' },
        { type: 'last-prompt', sessionId: 'cc-1', lastPrompt: 'noise' },
        { type: 'atis-latch', sessionId: 'cc-1', atis: true },
        {
          type: 'user',
          uuid: 'u1',
          isMeta: true,
          timestamp: '2026-12-26T01:00:02Z',
          sessionId: 'cc-1',
          cwd: '/work/repo-a',
          message: { role: 'user', content: 'meta noise' },
        },
        {
          type: 'user',
          uuid: 'u2',
          isSidechain: true,
          timestamp: '2026-12-26T01:00:03Z',
          sessionId: 'cc-1',
          cwd: '/work/repo-a',
          message: { role: 'user', content: 'sidechain noise' },
        },
        {
          type: 'user',
          uuid: 'u3',
          timestamp: '2026-12-26T01:01:00Z',
          sessionId: 'cc-1',
          cwd: '/work/repo-a',
          gitBranch: 'feat/sync',
          message: { role: 'user', content: 'Fix auth using sk-ant-api03-1234567890abcdef' },
        },
        {
          type: 'assistant',
          uuid: 'a1',
          timestamp: '2026-12-26T01:01:10Z',
          sessionId: 'cc-1',
          cwd: '/work/repo-a',
          gitBranch: 'feat/sync',
          message: {
            role: 'assistant',
            model: 'claude-sonnet-4-5',
            content: [
              { type: 'thinking', thinking: 'internal thoughts' },
              { type: 'text', text: 'Done updating auth handler.' },
            ],
          },
        },
      ],
      Date.parse('2026-12-26T01:01:10Z'),
    );

    const sessions = await createDefaultHostHarnessRegistry().scan({
      homeDir: tempHome,
      harnessIds: ['claude-code'],
      withMessages: true,
    });

    expect(sessions).toHaveLength(1);
    const s = sessions[0]!;
    expect(s.harnessId).toBe('claude-code');
    expect(s.nativeSessionId).toBe('cc-1');
    expect(s.cwd).toBe('/work/repo-a');
    expect(s.gitBranch).toBe('feat/sync');
    expect(s.model).toBe('claude-sonnet-4-5');
    expect(s.messageCount).toBe(2);
    expect(s.messages?.[0]?.content).toBe('Fix auth using [REDACTED]');
    expect(s.messages?.[1]?.content).toBe('Done updating auth handler.');
  });

  it('scans Codex rollout logs without duplicating event_msg mirrors', async () => {
    await writeJsonl(
      path.join(tempHome, '.codex', 'sessions', '2026', '12', '26', 'rollout-2026-12-26T02-00-00.jsonl'),
      [
        {
          type: 'session_meta',
          timestamp: '2026-12-26T02:00:00Z',
          payload: { id: 'codex-1', cwd: '/work/repo-b', model: 'gpt-5', git: { branch: 'staging' } },
        },
        {
          type: 'event_msg',
          timestamp: '2026-12-26T02:00:01Z',
          payload: { type: 'user_message', message: 'Refactor CLI' },
        },
        {
          type: 'response_item',
          timestamp: '2026-12-26T02:00:01Z',
          payload: {
            type: 'message',
            id: 'rm-1',
            role: 'user',
            content: [
              { type: 'input_text', text: '<environment_context>hidden</environment_context>' },
              { type: 'input_text', text: 'Refactor CLI' },
            ],
          },
        },
        {
          type: 'response_item',
          timestamp: '2026-12-26T02:00:05Z',
          payload: {
            type: 'message',
            id: 'rm-2',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'CLI refactored cleanly.' }],
          },
        },
      ],
      Date.parse('2026-12-26T02:00:05Z'),
    );

    const sessions = await createDefaultHostHarnessRegistry().scan({
      homeDir: tempHome,
      harnessIds: ['codex'],
      withMessages: true,
    });
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.nativeSessionId).toBe('codex-1');
    expect(sessions[0]?.cwd).toBe('/work/repo-b');
    expect(sessions[0]?.gitBranch).toBe('staging');
    expect(sessions[0]?.model).toBe('gpt-5');
    expect(sessions[0]?.messageCount).toBe(2);
    expect(sessions[0]?.messages?.[0]?.content).toBe('Refactor CLI');
  });

  it('loads Codex native titles from session_index.jsonl (latest non-empty wins) and falls back when missing', async () => {
    await writeJsonl(
      path.join(tempHome, '.codex', 'session_index.jsonl'),
      [
        '{corrupt-json',
        { id: 'codex-titled', thread_name: 'Old Codex Title', updated_at: '2026-12-26T02:00:00Z' },
        { id: 'codex-titled', thread_name: '  Latest Codex Title  ', updated_at: '2026-12-26T02:05:00Z' },
        { id: 'codex-titled', thread_name: '   ', updated_at: '2026-12-26T02:06:00Z' },
      ],
    );
    await writeJsonl(
      path.join(tempHome, '.codex', 'sessions', '2026', '12', '26', 'rollout-titled.jsonl'),
      [
        { type: 'session_meta', timestamp: '2026-12-26T02:00:00Z', payload: { id: 'codex-titled', cwd: '/work/repo' } },
        { type: 'response_item', timestamp: '2026-12-26T02:00:01Z', payload: { type: 'message', id: 'm1', role: 'user', content: [{ type: 'input_text', text: 'raw user prompt' }] } },
      ],
      Date.parse('2026-12-26T02:05:00Z'),
    );
    await writeJsonl(
      path.join(tempHome, '.codex', 'sessions', '2026', '12', '26', 'rollout-untitled.jsonl'),
      [
        { type: 'session_meta', timestamp: '2026-12-26T02:00:00Z', payload: { id: 'codex-untitled', cwd: '/work/repo' } },
        { type: 'response_item', timestamp: '2026-12-26T02:00:01Z', payload: { type: 'message', id: 'm2', role: 'user', content: [{ type: 'input_text', text: 'fallback user prompt' }] } },
      ],
      Date.parse('2026-12-26T02:04:00Z'),
    );

    const sessions = await createDefaultHostHarnessRegistry().scan({
      homeDir: tempHome,
      harnessIds: ['codex'],
    });
    expect(sessions.map((s) => ({ id: s.nativeSessionId, title: s.title }))).toEqual([
      { id: 'codex-titled', title: 'Latest Codex Title' },
      { id: 'codex-untitled', title: 'fallback user prompt' },
    ]);
  });

  it('filters Markdown AGENTS.md instructions on both Codex response_item and event_msg paths', async () => {
    await writeJsonl(
      path.join(tempHome, '.codex', 'sessions', '2026', '12', '29', 'rollout-agents-resp.jsonl'),
      [
        { type: 'session_meta', timestamp: '2026-12-29T01:00:00Z', payload: { id: 'codex-agents-resp', cwd: '/work/repo-r' } },
        { type: 'response_item', timestamp: '2026-12-29T01:00:01Z', payload: { type: 'message', id: 'm1', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for /work/repo-r\n\nFollow rules.' }] } },
        { type: 'response_item', timestamp: '2026-12-29T01:00:02Z', payload: { type: 'message', id: 'm2', role: 'user', content: [{ type: 'input_text', text: 'Real response_item prompt' }] } },
      ],
      Date.parse('2026-12-29T01:00:02Z'),
    );
    await writeJsonl(
      path.join(tempHome, '.codex', 'sessions', '2026', '12', '29', 'rollout-agents-evt.jsonl'),
      [
        { type: 'session_meta', timestamp: '2026-12-29T01:00:00Z', payload: { id: 'codex-agents-evt', cwd: '/work/repo-e' } },
        { type: 'event_msg', timestamp: '2026-12-29T01:00:01Z', payload: { type: 'user_message', id: 'e1', message: '# AGENTS.md instructions for /work/repo-e\n\nFollow rules.' } },
        { type: 'event_msg', timestamp: '2026-12-29T01:00:02Z', payload: { type: 'user_message', id: 'e2', message: 'Real event_msg prompt' } },
      ],
      Date.parse('2026-12-29T01:00:01Z'),
    );

    const sessions = await createDefaultHostHarnessRegistry().scan({
      homeDir: tempHome,
      harnessIds: ['codex'],
      withMessages: true,
    });
    expect(sessions.map((s) => ({
      id: s.nativeSessionId,
      title: s.title,
      firstMessage: s.messages?.[0]?.content,
    }))).toEqual([
      { id: 'codex-agents-resp', title: 'Real response_item prompt', firstMessage: 'Real response_item prompt' },
      { id: 'codex-agents-evt', title: 'Real event_msg prompt', firstMessage: 'Real event_msg prompt' },
    ]);
  });

  it('skips continuation boilerplate messages when deriving fallback session titles', async () => {
    await writeJsonl(
      path.join(tempHome, '.claude', 'projects', 'proj-boiler', 'cont-next.jsonl'),
      [
        { type: 'user', uuid: 'u1', timestamp: '2026-12-29T01:00:00Z', sessionId: 'cc-cont-next', cwd: '/work/demo-app', message: { role: 'user', content: 'This session is being continued from a previous conversation that ran out of context.' } },
        { type: 'user', uuid: 'u2', timestamp: '2026-12-29T01:00:01Z', sessionId: 'cc-cont-next', cwd: '/work/demo-app', message: { role: 'user', content: 'Actual follow-up task' } },
      ],
      Date.parse('2026-12-29T01:00:02Z'),
    );
    await writeJsonl(
      path.join(tempHome, '.claude', 'projects', 'proj-boiler', 'cont-only.jsonl'),
      [
        { type: 'user', uuid: 'u3', timestamp: '2026-12-29T01:00:00Z', sessionId: 'cc-cont-only', cwd: '/work/demo-app', message: { role: 'user', content: 'Continuing from synced Pod session context (redacted):\n...' } },
      ],
      Date.parse('2026-12-29T01:00:01Z'),
    );

    const sessions = await createDefaultHostHarnessRegistry().scan({
      homeDir: tempHome,
      harnessIds: ['claude-code'],
      withMessages: true,
    });
    expect(sessions.map((s) => ({
      id: s.nativeSessionId,
      title: s.title,
      count: s.messageCount,
    }))).toEqual([
      { id: 'cc-cont-next', title: 'Actual follow-up task', count: 2 },
      { id: 'cc-cont-only', title: 'Claude Code: demo-app', count: 1 },
    ]);
  });

  it('captures Claude Code custom-title (preferred) and summary (fallback) without adding them to messages', async () => {
    await writeJsonl(
      path.join(tempHome, '.claude', 'projects', 'proj-titles', 'custom.jsonl'),
      [
        { type: 'summary', summary: 'Summary Title', sessionId: 'cc-custom' },
        { type: 'user', uuid: 'u1', timestamp: '2026-12-26T01:00:00Z', sessionId: 'cc-custom', message: { role: 'user', content: 'raw prompt custom' } },
        { type: 'custom-title', customTitle: 'First Custom', sessionId: 'cc-custom' },
        { type: 'custom-title', customTitle: '  Winning Custom Title  ', sessionId: 'cc-custom' },
        { type: 'custom-title', customTitle: '   ', sessionId: 'cc-custom' },
        { type: 'assistant', uuid: 'a1', timestamp: '2026-12-26T01:00:05Z', sessionId: 'cc-custom', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } },
      ],
      Date.parse('2026-12-26T01:00:05Z'),
    );
    await writeJsonl(
      path.join(tempHome, '.claude', 'projects', 'proj-titles', 'summary.jsonl'),
      [
        { type: 'summary', summary: 'First Summary', sessionId: 'cc-summary' },
        { type: 'summary', summary: '  Latest Summary Title  ', sessionId: 'cc-summary' },
        { type: 'user', uuid: 'u2', timestamp: '2026-12-26T01:00:00Z', sessionId: 'cc-summary', message: { role: 'user', content: 'raw prompt summary' } },
      ],
      Date.parse('2026-12-26T01:00:04Z'),
    );

    const sessions = await createDefaultHostHarnessRegistry().scan({
      homeDir: tempHome,
      harnessIds: ['claude-code'],
      withMessages: true,
    });
    expect(sessions.map((s) => ({ id: s.nativeSessionId, title: s.title, count: s.messageCount }))).toEqual([
      { id: 'cc-custom', title: 'Winning Custom Title', count: 2 },
      { id: 'cc-summary', title: 'Latest Summary Title', count: 1 },
    ]);
  });

  it('loads Antigravity native titles from conversation_summaries.db and fails open when DB is missing or corrupt', async () => {
    const appDir = path.join(tempHome, '.gemini', 'antigravity');
    const cliDir = path.join(tempHome, '.gemini', 'antigravity-cli');
    await mkdir(appDir, { recursive: true });
    await mkdir(cliDir, { recursive: true });

    await writeJsonl(
      path.join(appDir, 'brain', 'agy-db-app', '.system_generated', 'logs', 'transcript.jsonl'),
      [
        { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-12-26T03:00:00Z', content: '<USER_REQUEST>\nraw app prompt\n</USER_REQUEST>' },
      ],
      Date.parse('2026-12-26T03:00:03Z'),
    );
    await writeJsonl(
      path.join(cliDir, 'brain', 'agy-db-cli', '.system_generated', 'logs', 'transcript.jsonl'),
      [
        { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-12-26T03:00:00Z', content: '<USER_REQUEST>\nraw cli prompt\n</USER_REQUEST>' },
      ],
      Date.parse('2026-12-26T03:00:02Z'),
    );
    await writeJsonl(
      path.join(appDir, 'brain', 'agy-db-blank', '.system_generated', 'logs', 'transcript.jsonl'),
      [
        { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-12-26T03:00:00Z', content: '<USER_REQUEST>\nfallback blank title\n</USER_REQUEST>' },
      ],
      Date.parse('2026-12-26T03:00:01Z'),
    );

    const { DatabaseSync } = await import('node:sqlite');
    const appDb = new DatabaseSync(path.join(appDir, 'conversation_summaries.db'));
    try {
      appDb.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT)');
      const insert = appDb.prepare('INSERT INTO conversation_summaries (conversation_id, title) VALUES (?, ?)');
      insert.run('agy-db-app', '  App DB Title  ');
      insert.run('agy-db-blank', '   ');
      insert.run('agy-db-cli', 'App Shadow Title');
    } finally {
      appDb.close();
    }

    const cliDb = new DatabaseSync(path.join(cliDir, 'conversation_summaries.db'));
    try {
      cliDb.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT)');
      cliDb.prepare('INSERT INTO conversation_summaries (conversation_id, title) VALUES (?, ?)').run('agy-db-cli', 'CLI DB Title');
    } finally {
      cliDb.close();
    }

    const sessions = await createDefaultHostHarnessRegistry().scan({
      homeDir: tempHome,
      harnessIds: ['antigravity'],
    });
    expect(sessions.map((s) => ({ id: s.nativeSessionId, title: s.title }))).toEqual([
      { id: 'agy-db-app', title: 'App DB Title' },
      { id: 'agy-db-cli', title: 'CLI DB Title' },
      { id: 'agy-db-blank', title: 'fallback blank title' },
    ]);

    // Corrupt DB must fail open to derived transcript titles.
    await writeFile(path.join(appDir, 'conversation_summaries.db'), 'not-a-sqlite-db', 'utf8');
    await rm(path.join(cliDir, 'conversation_summaries.db'), { force: true });
    const fallbackSessions = await createDefaultHostHarnessRegistry().scan({
      homeDir: tempHome,
      harnessIds: ['antigravity'],
    });
    expect(fallbackSessions.map((s) => ({ id: s.nativeSessionId, title: s.title }))).toEqual([
      { id: 'agy-db-app', title: 'raw app prompt' },
      { id: 'agy-db-cli', title: 'raw cli prompt' },
      { id: 'agy-db-blank', title: 'fallback blank title' },
    ]);
  });

  it('scans Antigravity transcripts, derives id from brain dir, and skips SYSTEM_MESSAGE', async () => {
    await writeJsonl(
      path.join(tempHome, '.gemini', 'antigravity', 'brain', 'brain-abc-123', '.system_generated', 'logs', 'transcript.jsonl'),
      [
        { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', created_at: '2026-12-26T03:00:00Z', content: 'system noise' },
        { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-12-26T03:00:05Z', content: 'prefix\n<USER_REQUEST>\nSummarize repo\n</USER_REQUEST>' },
        { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-2.5-pro', created_at: '2026-12-26T03:00:06Z', tool_calls: [{ name: 'read_file' }] },
        { step_index: 3, source: 'MODEL', type: 'GENERIC', created_at: '2026-12-26T03:00:07Z', content: 'tool output noise' },
        { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-2.5-pro', created_at: '2026-12-26T03:00:10Z', content: 'Here is the repository summary.' },
      ],
      Date.parse('2026-12-26T03:00:10Z'),
    );

    const sessions = await createDefaultHostHarnessRegistry().scan({
      homeDir: tempHome,
      harnessIds: ['antigravity'],
      withMessages: true,
    });
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.nativeSessionId).toBe('brain-abc-123');
    expect(sessions[0]?.model).toBe('gemini-2.5-pro');
    expect(sessions[0]?.messageCount).toBe(2);
    expect(sessions[0]?.messages?.[0]?.content).toBe('Summarize repo');
    expect(sessions[0]?.messages?.[1]?.content).toBe('Here is the repository summary.');
  });

  it('scans both Antigravity CLI and Desktop App brain roots, dedupes CLI-first, and sorts by mtimeMs', async () => {
    const cliRoot = path.join(tempHome, '.gemini', 'antigravity-cli', 'brain');
    const appRoot = path.join(tempHome, '.gemini', 'antigravity', 'brain');
    const cliOnlyPath = path.join(cliRoot, 'agy-cli-only', '.system_generated', 'logs', 'transcript.jsonl');
    const dupCliPath = path.join(cliRoot, 'agy-shared-id', '.system_generated', 'logs', 'transcript.jsonl');
    const dupAppPath = path.join(appRoot, 'agy-shared-id', '.system_generated', 'logs', 'transcript.jsonl');
    const appNewestPath = path.join(appRoot, 'agy-app-newest', '.system_generated', 'logs', 'transcript.jsonl');

    await writeJsonl(
      cliOnlyPath,
      [
        { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-12-26T04:00:00Z', content: '<USER_REQUEST>\nCLI only task\n</USER_REQUEST>' },
      ],
      Date.parse('2026-12-26T04:00:00Z'),
    );
    await writeJsonl(
      dupCliPath,
      [
        { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-12-26T04:01:00Z', content: '<USER_REQUEST>\nFrom CLI root\n</USER_REQUEST>' },
      ],
      Date.parse('2026-12-26T04:01:00Z'),
    );
    await writeJsonl(
      dupAppPath,
      [
        { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-12-26T04:05:00Z', content: '<USER_REQUEST>\nFrom App root\n</USER_REQUEST>' },
      ],
      Date.parse('2026-12-26T04:05:00Z'),
    );
    await writeJsonl(
      appNewestPath,
      [
        { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-12-26T04:10:00Z', content: '<USER_REQUEST>\nNewest App task\n</USER_REQUEST>' },
      ],
      Date.parse('2026-12-26T04:10:00Z'),
    );

    const sessions = await createDefaultHostHarnessRegistry().scan({
      homeDir: tempHome,
      harnessIds: ['antigravity'],
      withMessages: true,
    });

    expect(sessions.map((s) => s.nativeSessionId)).toEqual([
      'agy-app-newest',
      'agy-shared-id',
      'agy-cli-only',
    ]);
    expect(sessions[0]?.sourcePath).toBe(appNewestPath);
    expect(sessions[0]?.resumable).toBe(false);
    expect(sessions[0]?.canTakeover).toBe(false);
    expect(sessions[0]?.canFork).toBe(true);
    expect(sessions[1]?.sourcePath).toBe(dupCliPath);
    expect(sessions[1]?.resumable).toBe(true);
    expect(sessions[1]?.canTakeover).toBe(true);
    expect(sessions[1]?.canFork).toBe(true);
    expect(sessions[1]?.messages?.[0]?.content).toBe('From CLI root');
    expect(sessions[2]?.sourcePath).toBe(cliOnlyPath);
    expect(sessions[2]?.resumable).toBe(true);
    expect(sessions[2]?.canTakeover).toBe(true);
    expect(sessions[2]?.canFork).toBe(true);

    const limited = await createDefaultHostHarnessRegistry().scan({
      homeDir: tempHome,
      harnessIds: ['antigravity'],
      limit: 2,
    });
    expect(limited.map((s) => s.nativeSessionId)).toEqual([
      'agy-app-newest',
      'agy-shared-id',
    ]);
  });

  it('scans OpenCode session and message JSON files', async () => {
    const ocRoot = path.join(tempHome, '.local', 'share', 'opencode', 'storage');
    await writeJson(
      path.join(ocRoot, 'session', 'proj-1', 'oc-1.json'),
      {
        id: 'oc-1',
        title: 'OpenCode debug session',
        directory: '/work/repo-oc',
        model: 'claude-opus-4',
        time: { created: 1798254000000, updated: 1798254060000 },
      },
      1798254060000,
    );
    await writeJson(path.join(ocRoot, 'message', 'oc-1', 'm1.json'), {
      id: 'm1',
      role: 'user',
      parts: [{ type: 'text', text: 'Check tests' }],
      time: { created: 1798254000000 },
    }, 1798254000000);
    await writeJson(path.join(ocRoot, 'message', 'oc-1', 'm2.json'), {
      id: 'm2',
      role: 'assistant',
      content: 'All tests pass.',
      time: { created: 1798254060000 },
    }, 1798254060000);

    const sessions = await createDefaultHostHarnessRegistry().scan({
      homeDir: tempHome,
      harnessIds: ['opencode'],
      withMessages: true,
    });
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.nativeSessionId).toBe('oc-1');
    expect(sessions[0]?.title).toBe('OpenCode debug session');
    expect(sessions[0]?.cwd).toBe('/work/repo-oc');
    expect(sessions[0]?.messageCount).toBe(2);
  });

  it('scans Pi JSONL sessions', async () => {
    await writeJsonl(
      path.join(tempHome, '.pi', 'agent', 'sessions', 'work', 'pi-1.jsonl'),
      [
        { type: 'session', id: 'pi-1', cwd: '/work/repo-pi', model: 'pi-model-x', timestamp: '2026-12-26T04:00:00Z' },
        { type: 'message', id: 'pm1', timestamp: '2026-12-26T04:00:05Z', message: { role: 'user', content: [{ type: 'text', text: 'Hello Pi' }] } },
        { type: 'message', id: 'pm2', timestamp: '2026-12-26T04:00:08Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Hi from Pi!' }] } },
      ],
      Date.parse('2026-12-26T04:00:08Z'),
    );

    const sessions = await createDefaultHostHarnessRegistry().scan({
      homeDir: tempHome,
      harnessIds: ['pi'],
      withMessages: true,
    });
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.nativeSessionId).toBe('pi-1');
    expect(sessions[0]?.cwd).toBe('/work/repo-pi');
    expect(sessions[0]?.model).toBe('pi-model-x');
    expect(sessions[0]?.messageCount).toBe(2);
  });

  it('supports --cwd, --harness, and --limit filters', async () => {
    await writeJsonl(
      path.join(tempHome, '.claude', 'projects', 'p1', 's1.jsonl'),
      [{ type: 'user', uuid: '1', sessionId: 's1', cwd: '/repo/alpha', timestamp: '2026-12-26T01:00:00Z', message: { content: 'a' } }],
      Date.parse('2026-12-26T01:00:00Z'),
    );
    await writeJsonl(
      path.join(tempHome, '.claude', 'projects', 'p2', 's2.jsonl'),
      [{ type: 'user', uuid: '2', sessionId: 's2', cwd: '/repo/beta', timestamp: '2026-12-26T02:00:00Z', message: { content: 'b' } }],
      Date.parse('2026-12-26T02:00:00Z'),
    );
    await writeJsonl(
      path.join(tempHome, '.pi', 'agent', 'sessions', 's3.jsonl'),
      [
        { type: 'session', id: 's3', cwd: '/repo/alpha/sub', timestamp: '2026-12-26T03:00:00Z' },
        { type: 'message', id: 'm1', timestamp: '2026-12-26T03:00:01Z', message: { role: 'user', content: 'c' } },
      ],
      Date.parse('2026-12-26T03:00:01Z'),
    );

    const cwdFiltered = await executeSessionsScan({ homeDir: tempHome, cwd: '/repo/alpha' });
    expect(cwdFiltered.sessions.map((s) => s.nativeSessionId)).toEqual(['s3', 's1']);

    const harnessFiltered = await executeSessionsScan({ homeDir: tempHome, harness: 'claude-code' });
    expect(harnessFiltered.sessions.map((s) => s.nativeSessionId)).toEqual(['s2', 's1']);

    const limitFiltered = await executeSessionsScan({ homeDir: tempHome, limit: 1 });
    expect(limitFiltered.sessions.map((s) => s.nativeSessionId)).toEqual(['s3']);
  });

  it('skips Antigravity subagent transcripts even when >discoveryCap newer subagent dirs exist', async () => {
    const appRoot = path.join(tempHome, '.gemini', 'antigravity', 'brain');
    const baseMs = Date.parse('2026-12-28T07:00:00Z');

    // Real user conversation is older than 60 newer subagent worker transcripts
    // (exceeds resolveDiscoveryCap({ limit: 5 }) === 40).
    await writeJsonl(
      path.join(appRoot, 'real-user-conv', '.system_generated', 'logs', 'transcript.jsonl'),
      [
        { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-12-28T06:00:00Z', content: '<USER_REQUEST>\nHelp me ship this fix\n</USER_REQUEST>' },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-28T06:00:05Z', content: 'Sure, let us inspect the repo.' },
      ],
      baseMs - 60 * 60_000,
    );

    // 60 newer internal subagent transcripts (including literal mentions of USER_INPUT/USER_EXPLICIT in content).
    for (let i = 0; i < 60; i += 1) {
      await writeJsonl(
        path.join(appRoot, `subagent-${i}`, '.system_generated', 'logs', 'transcript.jsonl'),
        [
          { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', created_at: '2026-12-28T07:00:00Z', content: 'Worker task: check USER_INPUT and USER_EXPLICIT records' },
          { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-28T07:00:05Z', content: `Worker ${i} done.` },
        ],
        baseMs + i * 1_000,
      );
    }

    // Also skip PLANNER_RESPONSE-only and empty USER_REQUEST transcripts.
    await writeJsonl(
      path.join(appRoot, 'planner-only', '.system_generated', 'logs', 'transcript.jsonl'),
      [
        { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-28T07:10:00Z', content: 'No user prompt here.' },
      ],
      baseMs + 90_000,
    );
    await writeJsonl(
      path.join(appRoot, 'empty-user-tag', '.system_generated', 'logs', 'transcript.jsonl'),
      [
        { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-12-28T07:11:00Z', content: '<USER_REQUEST></USER_REQUEST>' },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-28T07:11:05Z', content: 'Still empty.' },
      ],
      baseMs + 91_000,
    );

    const sessions = await createDefaultHostHarnessRegistry().scan({
      homeDir: tempHome,
      harnessIds: ['antigravity'],
      limit: 5,
      withMessages: true,
    });
    expect(sessions.map((s) => s.nativeSessionId)).toEqual(['real-user-conv']);
    expect(sessions[0]?.messages?.[0]?.content).toBe('Help me ship this fix');
  });

  it('preserves Antigravity sessions with SYSTEM_MESSAGE at step 0 followed by USER_INPUT across >64KB boundary', async () => {
    const appRoot = path.join(tempHome, '.gemini', 'antigravity', 'brain');
    const baseMs = Date.parse('2026-12-28T07:00:00Z');

    // Case (a): small file starting with SYSTEM_MESSAGE followed by USER_INPUT.
    await writeJsonl(
      path.join(appRoot, 'sys-then-user-small', '.system_generated', 'logs', 'transcript.jsonl'),
      [
        { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', created_at: '2026-12-28T07:00:00Z', content: 'System notice' },
        { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-12-28T07:00:01Z', content: '<USER_REQUEST>\nSmall prompt\n</USER_REQUEST>' },
        { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-28T07:00:02Z', content: 'Reply' },
      ],
      baseMs + 3_000,
    );

    // Case (b1): USER_INPUT starts strictly after byte 65,536.
    await writeJsonl(
      path.join(appRoot, 'sys-then-user-after-64k', '.system_generated', 'logs', 'transcript.jsonl'),
      [
        { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', created_at: '2026-12-28T07:00:00Z', content: 'System notice' },
        { step_index: 1, source: 'MODEL', type: 'GENERIC', created_at: '2026-12-28T07:00:01Z', content: 'x'.repeat(66_000) },
        { step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-12-28T07:00:02Z', content: '<USER_REQUEST>\nPrompt after 64KB\n</USER_REQUEST>' },
      ],
      baseMs + 2_000,
    );

    // Case (b2): USER_INPUT line straddles byte 65,536.
    const prefixLines = [
      JSON.stringify({ step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', created_at: '2026-12-28T07:00:00Z', content: 'System notice' }),
    ];
    const paddingNeeded = 65_480 - Buffer.byteLength(`${prefixLines[0]}\n`, 'utf8');
    prefixLines.push(JSON.stringify({ step_index: 1, source: 'MODEL', type: 'GENERIC', created_at: '2026-12-28T07:00:01Z', content: 'p'.repeat(Math.max(0, paddingNeeded - 100)) }));
    const userLine = JSON.stringify({ step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-12-28T07:00:02Z', content: `<USER_REQUEST>\n${'s'.repeat(120)} straddle prompt\n</USER_REQUEST>` });
    const prefixBytes = Buffer.byteLength(`${prefixLines.join('\n')}\n`, 'utf8');
    const userLineEnd = prefixBytes + Buffer.byteLength(`${userLine}\n`, 'utf8');
    expect(prefixBytes < 65_536).toBe(true);
    expect(userLineEnd > 65_536).toBe(true);
    await writeJsonl(
      path.join(appRoot, 'sys-then-user-straddle-64k', '.system_generated', 'logs', 'transcript.jsonl'),
      [...prefixLines, userLine],
      baseMs + 1_000,
    );

    const sessions = await createDefaultHostHarnessRegistry().scan({
      homeDir: tempHome,
      harnessIds: ['antigravity'],
      withMessages: true,
    });
    expect(sessions.map((s) => s.nativeSessionId)).toEqual([
      'sys-then-user-small',
      'sys-then-user-after-64k',
      'sys-then-user-straddle-64k',
    ]);
    expect(sessions[0]?.messages?.[0]?.content).toBe('Small prompt');
    expect(sessions[1]?.messages?.[0]?.content).toBe('Prompt after 64KB');
    expect(sessions[2]?.messages?.[0]?.content).toContain('straddle prompt');
  });

  it('preserves long OpenCode sessions when the newest-40 window is all assistant messages', async () => {
    const ocRoot = path.join(tempHome, '.local', 'share', 'opencode', 'storage');
    const baseMs = Date.parse('2026-12-28T05:00:00Z');
    await writeJson(
      path.join(ocRoot, 'session', 'proj-1', 'oc-long.json'),
      { id: 'oc-long', title: 'Long agentic run', time: { created: baseMs, updated: baseMs + 41_000 } },
      baseMs + 41_000,
    );
    // Oldest message is the user prompt; 40 newer messages are assistant replies.
    await writeJson(
      path.join(ocRoot, 'message', 'oc-long', 'm-00.json'),
      { id: 'm-00', role: 'user', content: 'Run full migration', time: { created: baseMs } },
      baseMs,
    );
    for (let i = 1; i <= 40; i += 1) {
      await writeJson(
        path.join(ocRoot, 'message', 'oc-long', `m-${String(i).padStart(2, '0')}.json`),
        { id: `m-${i}`, role: 'assistant', content: `Step ${i} complete`, time: { created: baseMs + i * 1_000 } },
        baseMs + i * 1_000,
      );
    }

    const sessions = await createDefaultHostHarnessRegistry().scan({
      homeDir: tempHome,
      harnessIds: ['opencode'],
      withMessages: true,
    });
    expect(sessions.map((s) => s.nativeSessionId)).toEqual(['oc-long']);
  });

  it('skips Claude Code agent-* files, sidechain-only files, and assistant-only logs across sibling scanners', async () => {
    const baseMs = Date.parse('2026-12-28T06:00:00Z');

    // Claude Code: agent-* subagent file should be ignored.
    await writeJsonl(
      path.join(tempHome, '.claude', 'projects', 'proj-a', 'agent-sub1.jsonl'),
      [
        { type: 'user', uuid: 'au1', sessionId: 'agent-sub1', timestamp: '2026-12-28T06:00:00Z', message: { role: 'user', content: 'subagent prompt' } },
        { type: 'assistant', uuid: 'aa1', sessionId: 'agent-sub1', timestamp: '2026-12-28T06:00:01Z', message: { role: 'assistant', content: 'subagent reply' } },
      ],
      baseMs + 5_000,
    );
    // Claude Code: sidechain-only user + main assistant should be skipped (0 real user messages).
    await writeJsonl(
      path.join(tempHome, '.claude', 'projects', 'proj-a', 'sidechain-only.jsonl'),
      [
        { type: 'user', uuid: 'su1', isSidechain: true, sessionId: 'sidechain-only', timestamp: '2026-12-28T06:00:00Z', message: { role: 'user', content: 'sidechain prompt' } },
        { type: 'assistant', uuid: 'sa1', sessionId: 'sidechain-only', timestamp: '2026-12-28T06:00:01Z', message: { role: 'assistant', content: 'orphan reply' } },
      ],
      baseMs + 4_000,
    );
    // Claude Code: real user session should be kept.
    await writeJsonl(
      path.join(tempHome, '.claude', 'projects', 'proj-a', 'real-cc.jsonl'),
      [
        { type: 'user', uuid: 'ru1', sessionId: 'real-cc', timestamp: '2026-12-28T06:00:00Z', message: { role: 'user', content: 'real question' } },
        { type: 'assistant', uuid: 'ra1', sessionId: 'real-cc', timestamp: '2026-12-28T06:00:01Z', message: { role: 'assistant', content: 'real answer' } },
      ],
      baseMs,
    );

    // Codex: assistant-only rollout should be skipped.
    await writeJsonl(
      path.join(tempHome, '.codex', 'sessions', '2026', '12', '28', 'rollout-assistant-only.jsonl'),
      [
        { type: 'session_meta', timestamp: '2026-12-28T06:00:00Z', payload: { id: 'codex-asst-only' } },
        { type: 'response_item', timestamp: '2026-12-28T06:00:01Z', payload: { type: 'message', id: 'm1', role: 'assistant', content: [{ type: 'output_text', text: 'orphan' }] } },
      ],
      baseMs,
    );

    // OpenCode: empty and assistant-only sessions should be skipped.
    const ocRoot = path.join(tempHome, '.local', 'share', 'opencode', 'storage');
    await writeJson(path.join(ocRoot, 'session', 'proj-1', 'oc-empty.json'), { id: 'oc-empty', time: { created: baseMs } }, baseMs);
    await writeJson(path.join(ocRoot, 'session', 'proj-1', 'oc-asst.json'), { id: 'oc-asst', time: { created: baseMs } }, baseMs);
    await writeJson(path.join(ocRoot, 'message', 'oc-asst', 'm1.json'), { id: 'm1', role: 'assistant', content: 'orphan', time: { created: baseMs } }, baseMs);

    // Pi: assistant-only session should be skipped.
    await writeJsonl(
      path.join(tempHome, '.pi', 'agent', 'sessions', 'work', 'pi-asst-only.jsonl'),
      [
        { type: 'session', id: 'pi-asst-only', timestamp: '2026-12-28T06:00:00Z' },
        { type: 'message', id: 'pm1', timestamp: '2026-12-28T06:00:01Z', message: { role: 'assistant', content: [{ type: 'text', text: 'orphan' }] } },
      ],
      baseMs,
    );

    const registry = createDefaultHostHarnessRegistry();
    expect((await registry.scan({ homeDir: tempHome, harnessIds: ['claude-code'] })).map((s) => s.nativeSessionId)).toEqual(['real-cc']);
    expect(await registry.scan({ homeDir: tempHome, harnessIds: ['codex'] })).toEqual([]);
    expect(await registry.scan({ homeDir: tempHome, harnessIds: ['opencode'] })).toEqual([]);
    expect(await registry.scan({ homeDir: tempHome, harnessIds: ['pi'] })).toEqual([]);
  });
});

describe('sessions sync & list CLI contracts', () => {
  it('supports --dry-run without making network requests', async () => {
    await writeJsonl(
      path.join(tempHome, '.claude', 'projects', 'p1', 's1.jsonl'),
      [{ type: 'user', uuid: '1', sessionId: 's1', timestamp: '2026-12-26T01:00:00Z', message: { content: 'hi' } }],
      Date.parse('2026-12-26T01:00:00Z'),
    );
    let called = false;
    const result = await executeSessionsSync({
      homeDir: tempHome,
      dryRun: true,
      fetchImpl: async () => { called = true; return new Response('{}'); },
      hostnameImpl: () => 'dev-mac',
    });
    expect(called).toBe(false);
    expect(result.dryRun).toBe(true);
    expect(result.scanned).toBe(1);
    expect(result.uploaded).toBe(0);
    expect(result.sessions[0]?.messages?.length).toBe(1);
  });

  it('POSTs redacted batch using stored issuer auth and X-Xpod-Pod-Url, and skips unchanged in --watch', async () => {
    const filePath = path.join(tempHome, '.claude', 'projects', 'p1', 's1.jsonl');
    await writeJsonl(
      filePath,
      [{ type: 'user', uuid: '1', sessionId: 's1', timestamp: '2026-12-26T01:00:00Z', message: { content: 'token Bearer abcdef123456' } }],
      Date.parse('2026-12-26T01:00:00Z'),
    );

    const requests: Array<{ url: string; method: string; headers: Headers; body: string }> = [];
    const issuersChecked: Array<string | undefined> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      requests.push({
        url: String(input),
        method: init?.method ?? 'GET',
        headers,
        body: init?.body ? String(init.body) : '',
      });
      return new Response(JSON.stringify({ syncedCount: 1 }), { status: 200 });
    };

    const cycles = await executeSessionsSyncWatch({
      homeDir: tempHome,
      url: 'https://gateway-override.example',
      podUrl: 'https://pod.example/alice/',
      hostName: 'Test Mac',
      hostnameImpl: () => 'test-mac',
      env: {},
      loadCredentialsImpl: () => fakeCreds('https://stored-issuer.example'),
      requireAuthContextImpl: async (opts) => {
        issuersChecked.push(opts?.url);
        return fakeAuth({ baseUrl: 'https://stored-issuer.example' });
      },
      fetchImpl: mockFetch,
      sleepImpl: async () => undefined,
      maxIterations: 2,
    });

    expect(issuersChecked).toEqual(['https://stored-issuer.example']);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe('https://gateway-override.example/api/host-sessions/sync');
    expect(requests[0]?.method).toBe('POST');
    expect(requests[0]?.headers.get('authorization')).toBe('Bearer tok_test_value');
    expect(requests[0]?.headers.get('x-xpod-pod-url')).toBe('https://pod.example/alice/');
    expect(requests[0]?.body).not.toContain('abcdef123456');
    expect(requests[0]?.body).toContain('Bearer [REDACTED]');

    expect(cycles[0]?.uploaded).toBe(1);
    expect(cycles[1]?.uploaded).toBe(0);
    expect(cycles[1]?.skippedUnchanged).toBe(1);

    // Fingerprint changes when messageCount, updatedAt, or title changes
    const fp1 = sessionFingerprint({ nativeSessionId: 's1', updatedAt: '2026-12-26T01:00:00Z', messageCount: 1, title: 'Old' });
    const fp2 = sessionFingerprint({ nativeSessionId: 's1', updatedAt: '2026-12-26T01:00:05Z', messageCount: 2, title: 'Old' });
    const fp3 = sessionFingerprint({ nativeSessionId: 's1', updatedAt: '2026-12-26T01:00:00Z', messageCount: 1, title: 'New' });
    expect(fp1).not.toBe(fp2);
    expect(fp1).not.toBe(fp3);
  });

  it('queries GET /api/host-sessions with filter params', async () => {
    let seenUrl = '';
    let seenPod = '';
    const result = await executeSessionsList({
      harness: 'codex',
      host: 'host_123',
      limit: 5,
      env: {},
      loadCredentialsImpl: () => fakeCreds('https://stored-issuer.example'),
      requireAuthContextImpl: async () => fakeAuth(),
      fetchImpl: async (input, init) => {
        seenUrl = String(input);
        seenPod = new Headers(init?.headers).get('x-xpod-pod-url') ?? '';
        return new Response(JSON.stringify({ sessions: [{ harnessId: 'codex', nativeSessionId: 'c1' }] }), { status: 200 });
      },
    });
    expect(seenUrl).toBe('https://pod.example/api/host-sessions?harness=codex&host=host_123&limit=5');
    expect(seenPod).toBe('https://pod.example/alice/');
    expect(result.sessions).toHaveLength(1);
  });

  it('supports --metadata-only sync (omits messages) and exposes resumable/executorId/deviceId', async () => {
    await writeJsonl(
      path.join(tempHome, '.claude', 'projects', 'p1', 's-meta.jsonl'),
      [{ type: 'user', uuid: '1', sessionId: 's-meta', cwd: '/repo/x', gitBranch: 'staging', timestamp: '2026-12-26T01:00:00Z', message: { content: 'Meta only check' } }],
      Date.parse('2026-12-26T01:00:00Z'),
    );
    await mkdir(path.join(tempHome, '.xpod'), { recursive: true });
    await writeFile(path.join(tempHome, '.xpod', 'device.json'), JSON.stringify({ deviceId: 'dev_from_config' }), 'utf8');

    expect(resolveHostDeviceId({ hostId: 'host_fallback', homeDir: tempHome, env: {} })).toBe('dev_from_config');
    expect(resolveHostDeviceId({ explicitDeviceId: 'dev_override', hostId: 'host_fallback', homeDir: tempHome, env: {} })).toBe('dev_override');

    // When device.json/identity.json are absent, resolve the persisted worker deviceId from ~/.xpod/worker/native-acp-review.json.
    const workerHome = await mkdtemp(path.join(os.tmpdir(), 'xpod-worker-device-test-'));
    try {
      expect(resolveHostDeviceId({ hostId: 'host_fallback', homeDir: workerHome, env: {} })).toBe('host_fallback');
      await mkdir(path.join(workerHome, '.xpod', 'worker'), { recursive: true, mode: 0o700 });
      await writeFile(
        path.join(workerHome, '.xpod', 'worker', 'native-acp-review.json'),
        JSON.stringify({ schemaVersion: 1, deviceId: 'worker-11111111-2222-3333-4444-555555555555', executors: [], scopes: [] }),
        { encoding: 'utf8', mode: 0o600 },
      );
      expect(resolveHostDeviceId({ hostId: 'host_fallback', homeDir: workerHome, env: {} })).toBe('worker-11111111-2222-3333-4444-555555555555');
      expect(resolveHostDeviceId({ hostId: 'host_fallback', homeDir: workerHome, env: { XPOD_DEVICE_ID: 'env_override' } })).toBe('env_override');
    } finally {
      await rm(workerHome, { recursive: true, force: true });
    }

    let postedBody: any;
    const result = await executeSessionsSync({
      homeDir: tempHome,
      metadataOnly: true,
      hostName: 'Work Mac',
      hostnameImpl: () => 'work-mac',
      env: {},
      loadCredentialsImpl: () => fakeCreds('https://stored-issuer.example'),
      requireAuthContextImpl: async () => fakeAuth(),
      fetchImpl: async (_input, init) => {
        postedBody = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({ syncedCount: 1 }), { status: 200 });
      },
    });

    expect(result.deviceId).toBe('dev_from_config');
    expect(postedBody.deviceId).toBe('dev_from_config');
    expect(postedBody.sessions[0].messages).toBeUndefined();
    expect(postedBody.sessions[0].messageCount).toBe(1);
    expect(postedBody.sessions[0].resumable).toBe(true);
    expect(postedBody.sessions[0].executorId).toBe('claude-acp');
    expect(postedBody.sessions[0].cwd).toBe('/repo/x');
    expect(postedBody.sessions[0].gitBranch).toBe('staging');
  });

  it('chunks one-shot executeSessionsSync uploads and commits fingerprints per succeeded chunk', async () => {
    const sessions: HostHarnessSessionSummary[] = Array.from({ length: 12 }, (_, idx) => ({
      harnessId: 'codex',
      harnessName: 'Codex',
      nativeSessionId: `one-shot-${idx + 1}`,
      title: `Session ${idx + 1}`,
      sourcePath: `/tmp/one-shot-${idx + 1}.jsonl`,
      status: 'completed',
      resumable: true,
      createdAt: '2026-12-26T01:00:00.000Z',
      updatedAt: new Date(Date.parse('2026-12-26T01:00:00.000Z') + idx * 1000).toISOString(),
      messageCount: 1,
    }));
    const registry = new HostHarnessScannerRegistry().register({
      id: 'codex',
      displayName: 'Codex',
      resumable: true,
      scan: async () => sessions,
    });

    const chunkSizes: number[] = [];
    const fingerprints = new Map<string, string>();
    let call = 0;

    await expect(executeSessionsSync({
      homeDir: tempHome,
      registry,
      fingerprints,
      env: {},
      loadCredentialsImpl: () => fakeCreds('https://stored-issuer.example'),
      requireAuthContextImpl: async () => fakeAuth(),
      fetchImpl: async (_input, init) => {
        call += 1;
        const body = JSON.parse(String(init?.body));
        chunkSizes.push(body.sessions.length);
        if (call === 3) {
          return new Response(JSON.stringify({ error: 'Gateway timeout' }), { status: 504 });
        }
        return new Response(JSON.stringify({ syncedCount: body.sessions.length }), { status: 200 });
      },
    })).rejects.toThrow('504');

    expect(chunkSizes).toEqual([5, 5, 2]);
    // Chunks #1 and #2 stay committed; chunk #3 remains pending
    expect(fingerprints.size).toBe(10);

    const retrySizes: number[] = [];
    const retryResult = await executeSessionsSync({
      homeDir: tempHome,
      registry,
      fingerprints,
      env: {},
      loadCredentialsImpl: () => fakeCreds('https://stored-issuer.example'),
      requireAuthContextImpl: async () => fakeAuth(),
      fetchImpl: async (_input, init) => {
        const body = JSON.parse(String(init?.body));
        retrySizes.push(body.sessions.length);
        return new Response(JSON.stringify({ syncedCount: body.sessions.length }), { status: 200 });
      },
    });

    expect(retrySizes).toEqual([2]);
    expect(retryResult.skippedUnchanged).toBe(10);
    expect(retryResult.uploaded).toBe(2);
    expect(retryResult.batches).toBe(1);
    expect(fingerprints.size).toBe(12);
  });
});

describe('harness-balanced multi-scanner selection', () => {
  it('round-robins across non-empty harnesses under a tight limit and sorts final selection newest-first', async () => {
    const makeBatch = (harnessId: 'antigravity' | 'claude-code' | 'codex', count: number, baseMs: number) =>
      Array.from({ length: count }, (_, idx): HostHarnessSessionSummary => ({
        harnessId,
        harnessName: harnessId,
        nativeSessionId: `${harnessId}-${idx + 1}`,
        title: `${harnessId} ${idx + 1}`,
        sourcePath: `/tmp/${harnessId}-${idx + 1}.jsonl`,
        status: 'completed',
        resumable: true,
        createdAt: new Date(baseMs - idx * 60_000).toISOString(),
        updatedAt: new Date(baseMs - idx * 60_000).toISOString(),
        messageCount: 1,
      }));

    // Antigravity has 20 strictly newer sessions; Claude Code & Codex are older.
    const registry = new HostHarnessScannerRegistry()
      .register({
        id: 'claude-code',
        displayName: 'Claude Code',
        resumable: true,
        scan: async () => makeBatch('claude-code', 3, Date.parse('2026-12-20T12:00:00Z')),
      })
      .register({
        id: 'codex',
        displayName: 'Codex',
        resumable: true,
        scan: async () => makeBatch('codex', 4, Date.parse('2026-12-21T12:00:00Z')),
      })
      .register({
        id: 'antigravity',
        displayName: 'Antigravity',
        resumable: true,
        scan: async () => makeBatch('antigravity', 20, Date.parse('2026-12-28T12:00:00Z')),
      });

    const selected = await registry.scan({ limit: 9 });
    expect(selected).toHaveLength(9);
    const counts = selected.reduce<Record<string, number>>((acc, s) => {
      acc[s.harnessId] = (acc[s.harnessId] ?? 0) + 1;
      return acc;
    }, {});
    expect(counts).toEqual({
      antigravity: 3,
      'claude-code': 3,
      codex: 3,
    });
    // Final output is sorted newest-first across selected sessions.
    for (let i = 1; i < selected.length; i += 1) {
      expect(Date.parse(selected[i - 1]!.updatedAt)).toBeGreaterThanOrEqual(Date.parse(selected[i]!.updatedAt));
    }

    // Single harness behaves identically to newest-first slice.
    const single = await registry.scan({ harnessIds: ['antigravity'], limit: 4 });
    expect(single.map((s) => s.nativeSessionId)).toEqual([
      'antigravity-1',
      'antigravity-2',
      'antigravity-3',
      'antigravity-4',
    ]);
  });
});


describe('host device identity discovery', () => {
  const resolve = (env: Record<string, string | undefined> = {}, explicitDeviceId?: string) =>
    resolveHostDeviceId({ hostId: 'host_fallback', homeDir: tempHome, env, explicitDeviceId });
  const review = async (deviceId = 'worker-fixture') => {
    const root = path.join(tempHome, '.xpod', 'worker');
    await mkdir(root, { recursive: true, mode: 0o700 });
    await writeFile(path.join(root, 'native-acp-review.json'), JSON.stringify({
      schemaVersion: 1, deviceId, executors: [], scopes: [],
    }), { mode: 0o600 });
    return root;
  };
  const deviceFile = async (root: string, id: string) => {
    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, '.device-id'), id);
  };

  it('finds the default runner and honors XPOD_NODE_ID before its persisted id', async () => {
    await deviceFile(path.join(tempHome, '.xpod', 'runner'), 'runner-fixture');
    expect(resolve()).toBe('runner-fixture');
    expect(resolve({ XPOD_NODE_ID: 'node-env-fixture' })).toBe('node-env-fixture');
  });

  it('selects only the explicit runner data root, without borrowing another runtime identity', async () => {
    await review();
    await writeJson(path.join(tempHome, '.xpod', 'device.json'), { deviceId: 'legacy-fixture' });
    const dataDir = path.join(tempHome, 'custom-runner');
    await deviceFile(dataDir, 'custom-runner-fixture');
    expect(resolve({ XPOD_RUNNER_DATA_DIR: dataDir })).toBe('custom-runner-fixture');
    expect(() => resolve({ XPOD_RUNNER_DATA_DIR: path.join(tempHome, 'missing-runner') })).toThrow();
  });

  it('uses only the selected provider setup nodeId ahead of the runner id', async () => {
    const dataDir = path.join(tempHome, '.xpod', 'runner');
    await deviceFile(dataDir, 'persisted-fixture');
    await writeJson(path.join(dataDir, '.xpod-cloud-registration.json'), {
      local: { nodeId: 'local-fixture' }, other: { nodeId: 'other-fixture' },
    });
    expect(resolve()).toBe('local-fixture');
    expect(resolve({ XPOD_PROVIDER_ID: 'other' })).toBe('other-fixture');
    const setup = path.join(tempHome, 'custom-setup.json');
    await writeJson(setup, { selected: { nodeId: 'custom-fixture' } });
    expect(resolve({ XPOD_LOCAL_SETUP_PATH: setup, XPOD_PROVIDER_ID: 'selected' })).toBe('custom-fixture');
  });

  it('matches worker review precedence over its own fallback id', async () => {
    const root = await review();
    await deviceFile(root, 'worker-old-fallback');
    expect(resolve()).toBe('worker-fixture');
    await rm(path.join(root, 'native-acp-review.json'));
    expect(resolve()).toBe('worker-old-fallback');
  });

  for (const filename of ['device.json', 'identity.json']) {
    it(`reports ambiguous ${filename} and worker identities instead of silently retargeting`, async () => {
      await review();
      await writeJson(path.join(tempHome, '.xpod', filename), { deviceId: 'legacy-fixture' });
      expect(() => resolve()).toThrow(/ambiguous/i);
      expect(resolve({}, 'explicit-fixture')).toBe('explicit-fixture');
      expect(resolve({ XPOD_DEVICE_ID: 'env-fixture' })).toBe('env-fixture');
    });
  }

  it('rejects competing default runtimes but accepts matching candidate identities', async () => {
    await review();
    await deviceFile(path.join(tempHome, '.xpod', 'runner'), 'runner-fixture');
    expect(() => resolve()).toThrow(/ambiguous/i);
    await deviceFile(path.join(tempHome, '.xpod', 'runner'), 'worker-fixture');
    await writeJson(path.join(tempHome, '.xpod', 'device.json'), { nodeId: 'worker-fixture' });
    expect(resolve()).toBe('worker-fixture');
  });

  for (const content of ['{', '{}', '{"schemaVersion":1,"nodeId":"wrong-field","scopes":[],"executors":[]}', '{"schemaVersion":2,"deviceId":"wrong-version","scopes":[],"executors":[]}']) {
    it(`does not silently fall back from invalid worker review ${content}`, async () => {
      const root = await review();
      await writeFile(path.join(root, 'native-acp-review.json'), content);
      await writeJson(path.join(tempHome, '.xpod', 'device.json'), { deviceId: 'legacy-fixture' });
      expect(() => resolve()).toThrow();
      expect(resolve({}, 'override')).toBe('override');
    });
  }

  it('keeps separate homes separate and never borrows another provider identity', async () => {
    await review();
    const otherHome = path.join(tempHome, 'other-home');
    await deviceFile(path.join(otherHome, '.xpod', 'runner'), 'other-device');
    expect(resolveHostDeviceId({ hostId: 'other-host', homeDir: otherHome, env: {} })).toBe('other-device');
    const runnerRoot = path.join(tempHome, '.xpod', 'runner');
    await writeJson(path.join(runnerRoot, '.xpod-cloud-registration.json'), { other: { nodeId: 'other-provider' } });
    expect(resolve()).toBe('worker-fixture');
  });

  it('stops ambiguous sync before scanning, authentication, or network access', async () => {
    await review();
    await writeJson(path.join(tempHome, '.xpod', 'device.json'), { deviceId: 'legacy-fixture' });
    let calls = 0;
    await expect(executeSessionsSync({
      homeDir: tempHome, env: {},
      registry: new HostHarnessScannerRegistry().register({
        id: 'fixture', displayName: 'Fixture', resumable: false, scan: async () => { calls++; return []; },
      }),
      requireAuthContextImpl: async () => { calls++; return fakeAuth(); },
      fetchImpl: async () => { calls++; return new Response('{}'); },
    })).rejects.toThrow(/ambiguous/i);
    expect(calls).toBe(0);
  });

  it('rejects public or linked review files just as the worker does', async () => {
    const root = await review();
    const file = path.join(root, 'native-acp-review.json');
    await chmod(file, 0o644);
    expect(() => resolve()).toThrow();
    await chmod(file, 0o600);
    await chmod(root, 0o755);
    expect(() => resolve()).toThrow();
    await chmod(root, 0o700);
    await rm(file);
    const elsewhere = path.join(tempHome, 'review.json');
    await writeFile(elsewhere, JSON.stringify({schemaVersion: 1, deviceId: 'linked', scopes: [], executors: []}), {mode: 0o600});
    await symlink(elsewhere, file);
    expect(() => resolve()).toThrow();
  });
});

describe('Codex event field fallback before injected content filtering', () => {
  for (const message of ['', '   ', 42, { unexpected: 'object' }, null]) {
    for (const alternative of ['text', 'content']) {
      it(`preserves valid ${alternative} when message is ${JSON.stringify(message)}`, async () => {
        await writeJsonl(path.join(tempHome, '.codex', 'sessions', 'rollout-fields.jsonl'), [
          { type: 'session_meta', payload: { id: 'fields', cwd: '/work/project' } },
          { type: 'event_msg', payload: { type: 'user_message', message, [alternative]: 'Valid fallback task' } },
        ]);
        const { sessions } = await executeSessionsScan({ homeDir: tempHome, harness: 'codex', withMessages: true });
        expect(sessions).toHaveLength(1);
        expect(sessions[0].messages?.[0].content).toBe('Valid fallback task');
      });
    }
  }

  it('filters the chosen injected field without reviving a later mirror', async () => {
    await writeJsonl(path.join(tempHome, '.codex', 'sessions', 'rollout-injected.jsonl'), [
      { type: 'session_meta', payload: { id: 'injected', cwd: '/work/project' } },
      { type: 'event_msg', payload: { type: 'user_message', message: '# AGENTS.md instructions\nInjected', text: 'Must not revive' } },
      { type: 'event_msg', payload: { type: 'user_message', message: 'Real task', text: 'Must not replace' } },
    ]);
    const { sessions } = await executeSessionsScan({ homeDir: tempHome, harness: 'codex', withMessages: true });
    expect(sessions[0].messages?.map(message => message.content)).toEqual(['Real task']);
  });
});

describe('identity/scanner r2 regressions', () => {
  for (const [content, expected] of [
    [['Task'], 'Task'],
    [[{ type: 'output_text', text: 'Task' }], 'Task'],
    [['First', { type: 'input_text', text: 'Second' }], 'First\n\nSecond'],
    [['# AGENTS.md instructions\nInjected', { type: 'output_text', text: 'Task' }], 'Task'],
  ] as Array<[unknown, string]>) {
    it(`preserves supported event content ${JSON.stringify(content)}`, async () => {
      await writeJsonl(path.join(tempHome, '.codex', 'sessions', 'rollout-r2.jsonl'), [
        { type: 'session_meta', payload: { id: 'r2', cwd: '/work/project' } },
        { type: 'event_msg', payload: { type: 'user_message', content } },
      ]);
      const { sessions } = await executeSessionsScan({homeDir: tempHome, harness: 'codex', withMessages: true});
      expect(sessions).toHaveLength(1);
      expect(sessions[0].messages?.map(message => message.content)).toEqual([expected]);
    });
  }
  for (const state of ['corrupt', 'directory', 'unreadable']) {
    it(`blocks ${state} selected setup instead of falling back to persisted id`, async () => {
      const root = path.join(tempHome, 'runner');
      await mkdir(root);
      await writeFile(path.join(root, '.device-id'), 'must-not-borrow');
      const setup = path.join(root, '.xpod-cloud-registration.json');
      if (state === 'directory') await mkdir(setup);
      else await writeFile(setup, state === 'corrupt' ? '{' : '{"local":{"nodeId":"configured"}}');
      if (state === 'unreadable') await chmod(setup, 0o000);
      try {
        expect(() => resolveHostDeviceId({hostId: 'host', homeDir: tempHome, env: { XPOD_RUNNER_DATA_DIR: root }})).toThrow();
      } finally {
        if (state === 'unreadable') await chmod(setup, 0o600);
      }
    });
  }
});
