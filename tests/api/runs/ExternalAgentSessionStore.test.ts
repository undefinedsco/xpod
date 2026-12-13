import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSqliteRuntime } from '../../../packages/xpod-afs/src/sqlite/SqliteRuntime';
import type { SqliteDatabase } from '../../../src/storage/SqliteRuntime';
import {
  ExternalAgentSessionStore,
  externalAgentSessionScopeKey,
  type ExternalAgentSessionCommitInput,
  type ExternalAgentSessionScope,
} from '../../../src/api/runs/ExternalAgentSessionStore';

const RECEIPT_DIR = join('.test-data', 'acp-native-session');
const execFileAsync = promisify(execFile);
const runtime = createSqliteRuntime();

const baseScope: ExternalAgentSessionScope = {
  webId: 'https://id.example.test/alice#me',
  podIri: 'https://pod.example.test/alice/',
  deviceId: 'mini',
  workspaceId: 'https://pod.example.test/alice/work/project/',
  executorId: 'agy-acp',
  conversationId: 'thread/example-1',
};

describe('External Agent native session binding', () => {
  let directory: string;
  let databasePath: string;
  let db: SqliteDatabase;

  beforeEach(() => {
    mkdirSync(RECEIPT_DIR, { recursive: true });
    directory = mkdtempSync(join(RECEIPT_DIR, 'store-'));
    databasePath = join(directory, 'sessions.sqlite');
    db = runtime.openDatabase(databasePath);
  });

  afterEach(() => {
    db.close();
    rmSync(directory, { recursive: true });
  });

  function store(scope: Partial<ExternalAgentSessionScope> = {}): ExternalAgentSessionStore {
    return new ExternalAgentSessionStore(db, { ...baseScope, ...scope });
  }

  function reopen(): void {
    db.close();
    db = runtime.openDatabase(databasePath);
  }

  function countAttempts(): number {
    return db.prepare<{ count: number }>(
      'SELECT count(*) AS count FROM external_agent_session_attempt',
    ).get()?.count ?? -1;
  }

  it('persists a confirmed session after reload and reuses it across attempts without copying data', () => {
    const first = store();
    expect(first.begin({ attemptId: 'attempt-1', expectedPredecessor: null })).toEqual({
      status: 'claimed',
      binding: {
        attemptId: 'attempt-1', predecessorAttemptId: null, nativeSessionId: null, sessionAttemptId: null,
      },
    });
    expect(first.commit({
      attemptId: 'attempt-1', expectedPredecessor: null, nativeSessionId: 'native-session-7',
    })).toEqual({
      status: 'committed',
      binding: {
        attemptId: 'attempt-1', predecessorAttemptId: null,
        nativeSessionId: 'native-session-7', sessionAttemptId: 'attempt-1',
      },
    });

    reopen();
    const restored = store();
    expect(restored.read('attempt-1')).toEqual({
      status: 'current',
      binding: {
        attemptId: 'attempt-1', predecessorAttemptId: null,
        nativeSessionId: 'native-session-7', sessionAttemptId: 'attempt-1',
      },
    });

    // The next attempt inherits only the immutable native id, not the prior attempt.
    expect(restored.begin({ attemptId: 'attempt-2', expectedPredecessor: 'attempt-1' })).toEqual({
      status: 'claimed',
      binding: {
        attemptId: 'attempt-2', predecessorAttemptId: 'attempt-1',
        nativeSessionId: 'native-session-7', sessionAttemptId: 'attempt-1',
      },
    });
    expect(restored.commit({
      attemptId: 'attempt-2', expectedPredecessor: 'attempt-1', nativeSessionId: 'native-session-7',
    })).toMatchObject({ status: 'committed', binding: { sessionAttemptId: 'attempt-2' } });

    reopen();
    const afterSecondRestart = store();
    // Exact replay of a completed transition is idempotent after a restart.
    expect(afterSecondRestart.begin({ attemptId: 'attempt-2', expectedPredecessor: 'attempt-1' }).status)
      .toBe('duplicate');
    expect(afterSecondRestart.commit({
      attemptId: 'attempt-2', expectedPredecessor: 'attempt-1', nativeSessionId: 'native-session-7',
    }).status).toBe('duplicate');
    expect(afterSecondRestart.read('attempt-2')).toMatchObject({
      status: 'current',
      binding: {
        attemptId: 'attempt-2', nativeSessionId: 'native-session-7', sessionAttemptId: 'attempt-2',
      },
    });
    expect(afterSecondRestart.read('attempt-1')).toEqual({
      status: 'stale', currentAttemptId: 'attempt-2',
    });
    expect(afterSecondRestart.begin({ attemptId: 'attempt-3', expectedPredecessor: 'attempt-2' }))
      .toMatchObject({ status: 'claimed', binding: { nativeSessionId: 'native-session-7' } });
    // Reuse is not a copy: the newer attempt may still replace the inherited id.
    expect(afterSecondRestart.commit({
      attemptId: 'attempt-3', expectedPredecessor: 'attempt-2', nativeSessionId: 'native-session-8',
    })).toMatchObject({
      status: 'committed',
      binding: { nativeSessionId: 'native-session-8', sessionAttemptId: 'attempt-3' },
    });
    expect(afterSecondRestart.read('attempt-3')).toMatchObject({
      status: 'current',
      binding: { predecessorAttemptId: 'attempt-2', nativeSessionId: 'native-session-8' },
    });
  });

  it('returns stale for an old attempt completion and never lets it replace the newer session', () => {
    const sessions = store();
    sessions.begin({ attemptId: 'attempt-1', expectedPredecessor: null });
    sessions.commit({
      attemptId: 'attempt-1', expectedPredecessor: null, nativeSessionId: 'native-session-old',
    });

    expect(sessions.begin({ attemptId: 'attempt-2', expectedPredecessor: 'attempt-1' }))
      .toMatchObject({ status: 'claimed', binding: { nativeSessionId: 'native-session-old' } });
    expect(sessions.commit({
      attemptId: 'attempt-2', expectedPredecessor: 'attempt-1', nativeSessionId: 'native-session-new',
    })).toMatchObject({ status: 'committed', binding: { sessionAttemptId: 'attempt-2' } });

    expect(sessions.commit({
      attemptId: 'attempt-1', expectedPredecessor: null, nativeSessionId: 'native-session-stale',
    })).toEqual({ status: 'stale', currentAttemptId: 'attempt-2' });
    expect(sessions.read('attempt-1')).toEqual({ status: 'stale', currentAttemptId: 'attempt-2' });

    reopen();
    expect(store().read('attempt-2')).toMatchObject({
      status: 'current',
      binding: { nativeSessionId: 'native-session-new', sessionAttemptId: 'attempt-2' },
    });
  });

  it('makes exact begin/commit replays idempotent and reports conflicting transitions without writing', () => {
    const sessions = store();
    expect(sessions.begin({ attemptId: 'attempt-1', expectedPredecessor: null }).status).toBe('claimed');
    expect(sessions.begin({ attemptId: 'attempt-1', expectedPredecessor: null })).toEqual({
      status: 'duplicate',
      binding: {
        attemptId: 'attempt-1', predecessorAttemptId: null, nativeSessionId: null, sessionAttemptId: null,
      },
    });
    expect(sessions.begin({ attemptId: 'attempt-1', expectedPredecessor: 'foreign' })).toEqual({
      status: 'conflict', currentAttemptId: 'attempt-1', reason: 'predecessor_mismatch',
    });
    expect(countAttempts()).toBe(1);

    expect(sessions.commit({
      attemptId: 'attempt-1', expectedPredecessor: null, nativeSessionId: 'native-session-1',
    }).status).toBe('committed');
    expect(sessions.commit({
      attemptId: 'attempt-1', expectedPredecessor: null, nativeSessionId: 'native-session-1',
    })).toMatchObject({ status: 'duplicate', binding: { sessionAttemptId: 'attempt-1' } });
    expect(sessions.commit({
      attemptId: 'attempt-1', expectedPredecessor: null, nativeSessionId: 'native-session-other',
    })).toEqual({
      status: 'conflict', currentAttemptId: 'attempt-1', reason: 'session_mismatch',
    });
    expect(sessions.read('attempt-1')).toMatchObject({
      status: 'current', binding: { nativeSessionId: 'native-session-1' },
    });

    expect(sessions.begin({ attemptId: 'attempt-2', expectedPredecessor: 'attempt-1' }).status).toBe('claimed');
    expect(sessions.begin({ attemptId: 'attempt-2', expectedPredecessor: 'attempt-1' }).status).toBe('duplicate');
    expect(sessions.begin({ attemptId: 'attempt-2', expectedPredecessor: null })).toEqual({
      status: 'conflict', currentAttemptId: 'attempt-2', reason: 'predecessor_mismatch',
    });
    expect(sessions.commit({
      attemptId: 'attempt-2', expectedPredecessor: null, nativeSessionId: 'native-session-1',
    })).toEqual({
      status: 'conflict', currentAttemptId: 'attempt-2', reason: 'predecessor_mismatch',
    });
    expect(sessions.commit({
      attemptId: 'attempt-2', expectedPredecessor: 'attempt-1', nativeSessionId: 'native-session-2',
    }).status).toBe('committed');
    expect(sessions.commit({
      attemptId: 'attempt-2', expectedPredecessor: 'attempt-1', nativeSessionId: 'native-session-3',
    })).toEqual({
      status: 'conflict', currentAttemptId: 'attempt-2', reason: 'session_mismatch',
    });
    expect(countAttempts()).toBe(2);
  });

  it('refuses an attempt id that was already consumed by an older claim', () => {
    const sessions = store();
    sessions.begin({ attemptId: 'attempt-1', expectedPredecessor: null });
    sessions.commit({
      attemptId: 'attempt-1', expectedPredecessor: null, nativeSessionId: 'native-session-1',
    });
    sessions.begin({ attemptId: 'attempt-2', expectedPredecessor: 'attempt-1' });

    expect(sessions.begin({ attemptId: 'attempt-1', expectedPredecessor: 'attempt-2' })).toEqual({
      status: 'conflict', currentAttemptId: 'attempt-2', reason: 'attempt_reused',
    });
    expect(sessions.begin({ attemptId: 'attempt-1', expectedPredecessor: null })).toEqual({
      status: 'stale', currentAttemptId: 'attempt-2',
    });
    expect(sessions.read('attempt-2')).toMatchObject({
      status: 'current',
      binding: {
        attemptId: 'attempt-2', predecessorAttemptId: 'attempt-1',
        nativeSessionId: 'native-session-1', sessionAttemptId: 'attempt-1',
      },
    });
  });

  it('registers independent executors and conversations in the same owner workspace', () => {
    const agy = store();
    const claude = store({ executorId: 'claude-acp' });
    const otherConversation = store({ conversationId: 'thread/example-2' });

    expect(agy.begin({ attemptId: 'agy-attempt', expectedPredecessor: null }).status).toBe('claimed');
    expect(agy.commit({
      attemptId: 'agy-attempt', expectedPredecessor: null, nativeSessionId: 'agy-native-session',
    }).status).toBe('committed');
    expect(claude.begin({ attemptId: 'claude-attempt', expectedPredecessor: null }).status).toBe('claimed');
    expect(claude.commit({
      attemptId: 'claude-attempt', expectedPredecessor: null, nativeSessionId: 'claude-native-session',
    }).status).toBe('committed');
    expect(otherConversation.begin({ attemptId: 'other-attempt', expectedPredecessor: null }).status).toBe('claimed');

    expect(agy.read('agy-attempt')).toMatchObject({
      status: 'current', binding: { nativeSessionId: 'agy-native-session' },
    });
    expect(claude.read('claude-attempt')).toMatchObject({
      status: 'current', binding: { nativeSessionId: 'claude-native-session' },
    });
    expect(otherConversation.read('other-attempt')).toMatchObject({
      status: 'current', binding: { nativeSessionId: null },
    });
    // An attempt id belongs to one scope; another executor cannot read or commit it.
    expect(claude.read('agy-attempt')).toEqual({ status: 'stale', currentAttemptId: 'claude-attempt' });
    expect(claude.commit({
      attemptId: 'agy-attempt', expectedPredecessor: null, nativeSessionId: 'stolen-session',
    })).toEqual({ status: 'stale', currentAttemptId: 'claude-attempt' });
    expect(agy.read('agy-attempt')).toMatchObject({
      status: 'current', binding: { nativeSessionId: 'agy-native-session' },
    });
  });

  it('separates every owner, Pod, device, workspace, executor and conversation dimension', () => {
    const original = store();
    original.begin({ attemptId: 'attempt-1', expectedPredecessor: null });
    original.commit({
      attemptId: 'attempt-1', expectedPredecessor: null, nativeSessionId: 'native-session-original',
    });

    const variants: Array<[string, Partial<ExternalAgentSessionScope>]> = [
      ['owner', { webId: 'https://id.example.test/bob#me' }],
      ['pod', { podIri: 'https://pod.example.test/bob/' }],
      ['device', { deviceId: 'phone' }],
      ['workspace', { workspaceId: 'https://pod.example.test/alice/work/other/' }],
      ['executor', { executorId: 'claude-acp' }],
      ['conversation', { conversationId: 'thread/example-2' }],
    ];

    for (const [label, patch] of variants) {
      const isolated = store(patch);
      expect(isolated.read('attempt-1'), label).toEqual({ status: 'stale', currentAttemptId: null });
      expect(isolated.begin({ attemptId: 'attempt-1', expectedPredecessor: null }).status, label).toBe('claimed');
      expect(isolated.commit({
        attemptId: 'attempt-1', expectedPredecessor: null, nativeSessionId: `native-session-${label}`,
      }).status, label).toBe('committed');
      expect(isolated.read('attempt-1'), label).toMatchObject({
        status: 'current', binding: { nativeSessionId: `native-session-${label}` },
      });
    }

    expect(original.read('attempt-1')).toMatchObject({
      status: 'current', binding: { nativeSessionId: 'native-session-original' },
    });
    // The Pod root is canonicalized, so the same Pod without a trailing slash is the same scope.
    expect(store({ podIri: baseScope.podIri.slice(0, -1) }).read('attempt-1')).toMatchObject({
      status: 'current', binding: { nativeSessionId: 'native-session-original' },
    });
    expect(externalAgentSessionScopeKey(baseScope)).toBe(
      externalAgentSessionScopeKey({ ...baseScope, podIri: baseScope.podIri.slice(0, -1) }),
    );
  });

  it('refuses to guess a session without a previous binding or another executor', () => {
    const sessions = store();
    expect(sessions.read('attempt-1')).toEqual({ status: 'stale', currentAttemptId: null });
    expect(sessions.commit({
      attemptId: 'attempt-1', expectedPredecessor: null, nativeSessionId: 'guessed-session',
    })).toEqual({ status: 'stale', currentAttemptId: null });
    expect(sessions.begin({ attemptId: 'attempt-1', expectedPredecessor: 'missing-predecessor' })).toEqual({
      status: 'stale', currentAttemptId: null,
    });
    expect(sessions.read('attempt-1')).toEqual({ status: 'stale', currentAttemptId: null });
    expect(countAttempts()).toBe(0);

    const otherExecutor = store({ executorId: 'claude-acp' });
    expect(otherExecutor.read('attempt-1')).toEqual({ status: 'stale', currentAttemptId: null });
  });

  it('persists only scope, native session and binding/attempt metadata', () => {
    const transcript = 'assistant: private transcript that must never be stored';
    const credential = 'fixture-credential-that-must-never-be-stored';
    const sessions = store();
    sessions.begin({ attemptId: 'attempt-1', expectedPredecessor: null });
    const extra = {
      attemptId: 'attempt-1', expectedPredecessor: null, nativeSessionId: 'native-session-1',
      transcript, credential, prompt: transcript, content: transcript,
    } as ExternalAgentSessionCommitInput & Record<string, unknown>;
    expect(sessions.commit(extra).status).toBe('committed');

    const tables = db.prepare<{ name: string }>(`
      SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name
    `).all().map((row: { name: string }) => row.name);
    expect(tables).toEqual(['external_agent_session_attempt', 'external_agent_session_binding']);

    const bindingColumns = db.prepare<{ name: string }>(`
      SELECT name FROM pragma_table_info('external_agent_session_binding') ORDER BY cid
    `).all().map((row: { name: string }) => row.name);
    expect(bindingColumns).toEqual([
      'scope', 'web_id', 'pod_iri', 'device_id', 'workspace_id', 'executor_id', 'conversation_id',
      'attempt_id', 'predecessor_attempt_id', 'native_session_id', 'session_attempt_id',
    ]);
    const attemptColumns = db.prepare<{ name: string }>(`
      SELECT name FROM pragma_table_info('external_agent_session_attempt') ORDER BY cid
    `).all().map((row: { name: string }) => row.name);
    expect(attemptColumns).toEqual(['scope', 'attempt_id', 'predecessor_attempt_id']);

    for (const column of [...bindingColumns, ...attemptColumns]) {
      expect(column).not.toMatch(
        /transcript|message|prompt|content|credential|token|secret|auth|path|stdout|stderr|model|provider|home|env/iu,
      );
    }

    const rows = db.prepare<Record<string, unknown>>('SELECT * FROM external_agent_session_binding').all();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      web_id: baseScope.webId,
      pod_iri: baseScope.podIri,
      device_id: baseScope.deviceId,
      workspace_id: baseScope.workspaceId,
      executor_id: baseScope.executorId,
      conversation_id: baseScope.conversationId,
      attempt_id: 'attempt-1',
      native_session_id: 'native-session-1',
      session_attempt_id: 'attempt-1',
    });
    expect(JSON.stringify(rows)).not.toContain(transcript);
    expect(JSON.stringify(rows)).not.toContain(credential);
    expect(JSON.stringify(db.prepare('SELECT * FROM external_agent_session_attempt').all()))
      .not.toContain(transcript);
    expect(JSON.stringify(db.prepare('SELECT * FROM external_agent_session_attempt').all()))
      .not.toContain(credential);
  });

  it('behaves the same through the Bun SQLite runtime and persists across runtimes', async () => {
    const scope = { ...baseScope, deviceId: 'bun-device' };
    const script = [
      `import { createSqliteRuntime } from ${JSON.stringify(join(process.cwd(), 'packages/xpod-afs/src/sqlite/SqliteRuntime.ts'))};`,
      `import { ExternalAgentSessionStore } from ${JSON.stringify(join(process.cwd(), 'src/api/runs/ExternalAgentSessionStore.ts'))};`,
      `const db = createSqliteRuntime().openDatabase(${JSON.stringify(databasePath)});`,
      `const store = new ExternalAgentSessionStore(db, ${JSON.stringify(scope)});`,
      "const statuses = [",
      "  store.begin({ attemptId: 'bun-1', expectedPredecessor: null }).status,",
      "  store.begin({ attemptId: 'bun-1', expectedPredecessor: null }).status,",
      "  store.commit({ attemptId: 'bun-1', expectedPredecessor: null, nativeSessionId: 'bun-session' }).status,",
      "  store.begin({ attemptId: 'bun-2', expectedPredecessor: 'bun-1' }).status,",
      "  store.read('bun-1').status,",
      "];",
      'db.close();',
      'console.log(JSON.stringify({ kind: createSqliteRuntime().kind, statuses }));',
    ].join('\n');
    const { stdout } = await execFileAsync('bun', ['--no-env-file', '-e', script], {
      env: { ...process.env, NODE_PATH: '' },
    });
    expect(JSON.parse(stdout.trim())).toEqual({
      kind: 'bun-sqlite',
      statuses: ['claimed', 'duplicate', 'committed', 'claimed', 'stale'],
    });

    // The Node runtime reads the same file the Bun process completed.
    reopen();
    expect(store({ deviceId: 'bun-device' }).read('bun-2')).toMatchObject({
      status: 'current',
      binding: {
        attemptId: 'bun-2', predecessorAttemptId: 'bun-1',
        nativeSessionId: 'bun-session', sessionAttemptId: 'bun-1',
      },
    });
  });

  it('rejects malformed scope and transition inputs before writing', () => {
    expect(() => store({ webId: 'not-a-webid' })).toThrow('Invalid URL');
    expect(() => store({ podIri: 'https://fixture-user:fixture-secret@pod.example.test/alice/' }))
      .toThrow('Pod storage binding');
    expect(() => store({ deviceId: ' ' })).toThrow('verified user');
    expect(() => store({ workspaceId: '' })).toThrow('workspace id');
    expect(() => store({ executorId: 'bad\nexecutor' })).toThrow('executor id');
    expect(() => store({ conversationId: ' ' })).toThrow('conversation id');

    const sessions = store();
    expect(() => sessions.begin({ attemptId: '', expectedPredecessor: null })).toThrow('execution attempt');
    expect(() => sessions.begin({ attemptId: 'attempt-1', expectedPredecessor: 'attempt-1' }))
      .toThrow('own predecessor');
    expect(() => sessions.commit({
      attemptId: 'attempt-1', expectedPredecessor: null, nativeSessionId: '',
    })).toThrow('native session id');
    expect(() => sessions.commit({
      attemptId: 'attempt-1', expectedPredecessor: 'attempt-1', nativeSessionId: 'native-session-1',
    })).toThrow('own predecessor');
    expect(countAttempts()).toBe(0);
  });
});
