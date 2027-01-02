import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import {
  AntigravityContinuationAdapter,
  AntigravitySessionScanner,
  HostHarnessContinuationRegistry,
  executeContinuation,
  executeHostRpc,
  migrateAntigravityAppSessionToCli,
  type ContinueRunnerInput,
} from '../src/index.js';

const tempDirs: string[] = [];

async function makeTempHome(): Promise<{
  homeDir: string;
  appRoot: string;
  cliRoot: string;
  appBrainRoot: string;
  cliBrainRoot: string;
}> {
  const homeDir = await mkdtemp(path.join(tmpdir(), 'xpod-agy-migrate-'));
  tempDirs.push(homeDir);
  const appRoot = path.join(homeDir, '.gemini', 'antigravity');
  const cliRoot = path.join(homeDir, '.gemini', 'antigravity-cli');
  const appBrainRoot = path.join(appRoot, 'brain');
  const cliBrainRoot = path.join(cliRoot, 'brain');
  await mkdir(appBrainRoot, { recursive: true });
  await mkdir(cliBrainRoot, { recursive: true });
  await mkdir(path.join(appRoot, 'conversations'), { recursive: true });
  await mkdir(path.join(appRoot, 'annotations'), { recursive: true });
  return { homeDir, appRoot, cliRoot, appBrainRoot, cliBrainRoot };
}

async function sha256(filePath: string): Promise<string> {
  const buf = await readFile(filePath);
  return createHash('sha256').update(buf).digest('hex');
}

function createAppSummaryDb(dbPath: string, row: { id: string; title: string; preview: string; stepCount: number }): void {
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      preview TEXT NOT NULL DEFAULT '',
      step_count INTEGER NOT NULL DEFAULT 0,
      last_modified_time TEXT NOT NULL,
      workspace_uris TEXT NOT NULL DEFAULT '',
      app_data_dir TEXT NOT NULL DEFAULT ''
    );
  `);
  db.prepare(
    `INSERT INTO conversation_summaries (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, app_data_dir)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(row.id, row.title, row.preview, row.stepCount, '2026-12-28T10:00:00.000Z', '["file:///repo"]', 'antigravity');
  db.close();
}

function createCliSummaryDb(dbPath: string): void {
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      preview TEXT NOT NULL DEFAULT '',
      step_count INTEGER NOT NULL DEFAULT 0,
      last_modified_time TEXT NOT NULL,
      workspace_uris TEXT NOT NULL DEFAULT '',
      app_data_dir TEXT NOT NULL DEFAULT '',
      pinned INTEGER NOT NULL DEFAULT 0,
      coordinator INTEGER NOT NULL DEFAULT 0
    );
  `);
  db.close();
}

async function seedAppSession(
  appRoot: string,
  appBrainRoot: string,
  sessionId: string,
  options: { withWal?: boolean; withSummary?: boolean } = {},
): Promise<{
  appTranscriptPath: string;
  appDbPath: string;
  appAnnotationPath: string;
}> {
  const appDbPath = path.join(appRoot, 'conversations', `${sessionId}.db`);
  const db = new Database(appDbPath);
  if (options.withWal) {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA wal_autocheckpoint = 0;');
  }
  db.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY, role TEXT, content TEXT);');
  db.prepare('INSERT INTO turns (id, role, content) VALUES (?, ?, ?)').run(1, 'user', 'Original question');
  if (options.withWal) {
    db.prepare('INSERT INTO turns (id, role, content) VALUES (?, ?, ?)').run(2, 'assistant', 'Uncheckpointed WAL answer');
    // Close without truncating WAL — keep a live non-empty -wal file and delete -shm to simulate read-only App dir.
    db.close(false);
    await rm(`${appDbPath}-shm`, { force: true });
  } else {
    db.close();
  }

  const transcriptDir = path.join(appBrainRoot, sessionId, '.system_generated', 'logs');
  await mkdir(transcriptDir, { recursive: true });
  const appTranscriptPath = path.join(transcriptDir, 'transcript.jsonl');
  const lines = [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>Original question</USER_REQUEST>', created_at: '2026-12-28T10:00:00.000Z' }),
    JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'Original answer', created_at: '2026-12-28T10:00:05.000Z' }),
  ].join('\n') + '\n';
  await writeFile(appTranscriptPath, lines, 'utf8');

  const appAnnotationPath = path.join(appRoot, 'annotations', `${sessionId}.pbtxt`);
  await writeFile(appAnnotationPath, 'pinned: true\n', 'utf8');

  if (options.withSummary !== false) {
    createAppSummaryDb(path.join(appRoot, 'conversation_summaries.db'), {
      id: sessionId,
      title: 'Desktop App Chat',
      preview: 'Original answer',
      stepCount: 2,
    });
  }

  const past = new Date('2026-12-28T10:00:05.000Z');
  await utimes(appDbPath, past, past);
  await utimes(appTranscriptPath, past, past);
  await utimes(appAnnotationPath, past, past);

  return { appTranscriptPath, appDbPath, appAnnotationPath };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('Antigravity native App -> CLI migration', () => {
  test('scanner and adapter expose canMigrate: true for App-only sessions and false/omitted for CLI sessions', async () => {
    const { homeDir, appRoot, cliRoot, appBrainRoot, cliBrainRoot } = await makeTempHome();
    await seedAppSession(appRoot, appBrainRoot, 'app-session-1');

    const cliTranscriptDir = path.join(cliBrainRoot, 'cli-session-1', '.system_generated', 'logs');
    await mkdir(cliTranscriptDir, { recursive: true });
    const cliTranscriptPath = path.join(cliTranscriptDir, 'transcript.jsonl');
    await writeFile(
      cliTranscriptPath,
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'CLI prompt', created_at: '2026-12-28T11:00:00.000Z' }) + '\n',
      'utf8',
    );

    const scanner = new AntigravitySessionScanner();
    const sessions = await scanner.scan({ homeDir, harnessIds: ['antigravity'] });
    const appSummary = sessions.find((s) => s.nativeSessionId === 'app-session-1');
    const cliSummary = sessions.find((s) => s.nativeSessionId === 'cli-session-1');

    expect(appSummary).toMatchObject({
      resumable: false,
      canTakeover: false,
      canFork: true,
      canMigrate: true,
    });
    expect(cliSummary).toMatchObject({
      resumable: true,
      canTakeover: true,
      canFork: true,
      canMigrate: false,
    });

    const adapter = new AntigravityContinuationAdapter({
      appBrainRoots: [appBrainRoot],
      cliBrainRoots: [cliBrainRoot],
    });
    expect(adapter.resolveCapabilities({
      sourcePath: path.join(appBrainRoot, 'app-session-1', '.system_generated', 'logs', 'transcript.jsonl'),
    })).toEqual({
      resumable: false,
      canTakeover: false,
      canFork: true,
      canMigrate: true,
      canContinueWhileActive: false,
    });
    expect(adapter.resolveCapabilities({ sourcePath: cliTranscriptPath })).toEqual({
      resumable: true,
      canTakeover: true,
      canFork: true,
      canContinueWhileActive: true,
    });
  });

  test('migrates DB, transcript, annotations, and summary row with app_data_dir=antigravity-cli while leaving App untouched', async () => {
    const { appRoot, cliRoot, appBrainRoot, cliBrainRoot } = await makeTempHome();
    const sessionId = '11111111-2222-3333-4444-555555555555';
    const { appTranscriptPath, appDbPath, appAnnotationPath } = await seedAppSession(appRoot, appBrainRoot, sessionId);
    createCliSummaryDb(path.join(cliRoot, 'conversation_summaries.db'));

    const beforeAppDbHash = await sha256(appDbPath);
    const beforeAppDbMtime = (await stat(appDbPath)).mtimeMs;
    const beforeTranscriptHash = await sha256(appTranscriptPath);
    const beforeTranscriptMtime = (await stat(appTranscriptPath)).mtimeMs;
    const beforeAnnotationHash = await sha256(appAnnotationPath);
    const beforeAppEntries = (await readdir(path.join(appRoot, 'conversations'))).sort();

    const result = await migrateAntigravityAppSessionToCli({
      nativeSessionId: sessionId,
      sourcePath: appTranscriptPath,
      appBrainRoots: [appBrainRoot],
      cliBrainRoots: [cliBrainRoot],
    });

    const cliDbPath = path.join(cliRoot, 'conversations', `${sessionId}.db`);
    const cliTranscriptPath = path.join(cliBrainRoot, sessionId, '.system_generated', 'logs', 'transcript.jsonl');
    const cliAnnotationPath = path.join(cliRoot, 'annotations', `${sessionId}.pbtxt`);

    expect(result.migrated).toBe(true);
    expect(result.sourcePath).toBe(cliTranscriptPath);
    expect((await stat(cliDbPath)).mode & 0o777).toBe(0o600);
    expect(await sha256(cliDbPath)).toBe(beforeAppDbHash);
    expect(await sha256(cliTranscriptPath)).toBe(beforeTranscriptHash);
    expect(await sha256(cliAnnotationPath)).toBe(beforeAnnotationHash);

    const cliSummaryDb = new Database(path.join(cliRoot, 'conversation_summaries.db'), { readonly: true });
    const row = cliSummaryDb.query('SELECT conversation_id, title, app_data_dir, pinned FROM conversation_summaries WHERE conversation_id = ?').get(sessionId) as {
      conversation_id: string;
      title: string;
      app_data_dir: string;
      pinned: number;
    };
    cliSummaryDb.close();
    expect(row).toEqual({
      conversation_id: sessionId,
      title: 'Desktop App Chat',
      app_data_dir: 'antigravity-cli',
      pinned: 0,
    });

    // Source App directory and files MUST remain completely untouched.
    expect(await sha256(appDbPath)).toBe(beforeAppDbHash);
    expect((await stat(appDbPath)).mtimeMs).toBe(beforeAppDbMtime);
    expect(await sha256(appTranscriptPath)).toBe(beforeTranscriptHash);
    expect((await stat(appTranscriptPath)).mtimeMs).toBe(beforeTranscriptMtime);
    expect(await sha256(appAnnotationPath)).toBe(beforeAnnotationHash);
    expect((await readdir(path.join(appRoot, 'conversations'))).sort()).toEqual(beforeAppEntries);
  });

  test('snapshots WAL-mode App DB without modifying source directory or creating -shm in App dir', async () => {
    const { appRoot, cliRoot, appBrainRoot, cliBrainRoot } = await makeTempHome();
    const sessionId = 'wal-session-123';
    const { appTranscriptPath, appDbPath } = await seedAppSession(appRoot, appBrainRoot, sessionId, { withWal: true });
    const beforeAppEntries = (await readdir(path.join(appRoot, 'conversations'))).sort();

    const result = await migrateAntigravityAppSessionToCli({
      nativeSessionId: sessionId,
      sourcePath: appTranscriptPath,
      appBrainRoots: [appBrainRoot],
      cliBrainRoots: [cliBrainRoot],
    });

    expect(result.migrated).toBe(true);
    const cliDbPath = path.join(cliRoot, 'conversations', `${sessionId}.db`);
    expect((await stat(cliDbPath)).mode & 0o777).toBe(0o600);
    const cliDb = new Database(cliDbPath, { readonly: true });
    const turns = cliDb.query('SELECT id, role, content FROM turns ORDER BY id').all();
    cliDb.close();
    expect(turns).toEqual([
      { id: 1, role: 'user', content: 'Original question' },
      { id: 2, role: 'assistant', content: 'Uncheckpointed WAL answer' },
    ]);

    // Ensure no -shm or temp file was created in the App conversations directory.
    expect((await readdir(path.join(appRoot, 'conversations'))).sort()).toEqual(beforeAppEntries);
    expect((await stat(appDbPath)).isFile()).toBe(true);
  });

  test('is idempotent when CLI copy already exists and heals missing summary row', async () => {
    const { appRoot, cliRoot, appBrainRoot, cliBrainRoot } = await makeTempHome();
    const sessionId = 'idem-session-1';
    const { appTranscriptPath } = await seedAppSession(appRoot, appBrainRoot, sessionId);

    const first = await migrateAntigravityAppSessionToCli({
      nativeSessionId: sessionId,
      sourcePath: appTranscriptPath,
      appBrainRoots: [appBrainRoot],
      cliBrainRoots: [cliBrainRoot],
    });
    expect(first.migrated).toBe(true);

    // Now create CLI DB after initial migration, modify sentinel in CLI DB, and rerun.
    const cliDbPath = path.join(cliRoot, 'conversations', `${sessionId}.db`);
    const cliDb = new Database(cliDbPath);
    cliDb.prepare('INSERT INTO turns (id, role, content) VALUES (?, ?, ?)').run(99, 'user', 'Keep me');
    cliDb.close();
    createCliSummaryDb(path.join(cliRoot, 'conversation_summaries.db'));

    const second = await migrateAntigravityAppSessionToCli({
      nativeSessionId: sessionId,
      sourcePath: appTranscriptPath,
      appBrainRoots: [appBrainRoot],
      cliBrainRoots: [cliBrainRoot],
    });
    expect(second.migrated).toBe(true);
    expect(second.sourcePath).toBe(first.sourcePath);

    // Existing CLI DB row must be preserved (not overwritten).
    const checkDb = new Database(cliDbPath, { readonly: true });
    const kept = checkDb.query('SELECT content FROM turns WHERE id = 99').get() as { content: string } | null;
    checkDb.close();
    expect(kept?.content).toBe('Keep me');

    // Summary row healed with app_data_dir = 'antigravity-cli'.
    const summaryDb = new Database(path.join(cliRoot, 'conversation_summaries.db'), { readonly: true });
    const row = summaryDb.query('SELECT app_data_dir, title FROM conversation_summaries WHERE conversation_id = ?').get(sessionId) as { app_data_dir: string; title: string };
    summaryDb.close();
    expect(row.app_data_dir).toBe('antigravity-cli');
    expect(row.title).toBe('Desktop App Chat');

    // Update CLI summary row to a newer title/step_count and rerun — INSERT OR IGNORE must NOT clobber it.
    const updateSummaryDb = new Database(path.join(cliRoot, 'conversation_summaries.db'));
    updateSummaryDb.prepare('UPDATE conversation_summaries SET title = ?, step_count = ? WHERE conversation_id = ?').run('Newer CLI Title', 42, sessionId);
    updateSummaryDb.close();

    const third = await migrateAntigravityAppSessionToCli({
      nativeSessionId: sessionId,
      sourcePath: appTranscriptPath,
      appBrainRoots: [appBrainRoot],
      cliBrainRoots: [cliBrainRoot],
    });
    expect(third.migrated).toBe(true);

    const checkSummaryDb = new Database(path.join(cliRoot, 'conversation_summaries.db'), { readonly: true });
    const keptSummary = checkSummaryDb.query('SELECT title, step_count, app_data_dir FROM conversation_summaries WHERE conversation_id = ?').get(sessionId) as {
      title: string;
      step_count: number;
      app_data_dir: string;
    };
    checkSummaryDb.close();
    expect(keptSummary).toEqual({
      title: 'Newer CLI Title',
      step_count: 42,
      app_data_dir: 'antigravity-cli',
    });
  });

  test('reads WAL-mode conversation_summaries.db without creating -shm in App dir', async () => {
    const { appRoot, cliRoot, appBrainRoot, cliBrainRoot } = await makeTempHome();
    const sessionId = 'wal-summary-session-1';
    const { appTranscriptPath } = await seedAppSession(appRoot, appBrainRoot, sessionId, { withSummary: false });

    const appSummaryDbPath = path.join(appRoot, 'conversation_summaries.db');
    const appSummaryDb = new Database(appSummaryDbPath);
    appSummaryDb.exec('PRAGMA journal_mode = WAL;');
    appSummaryDb.exec('PRAGMA wal_autocheckpoint = 0;');
    appSummaryDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        preview TEXT NOT NULL DEFAULT '',
        step_count INTEGER NOT NULL DEFAULT 0,
        last_modified_time TEXT NOT NULL,
        workspace_uris TEXT NOT NULL DEFAULT '',
        app_data_dir TEXT NOT NULL DEFAULT ''
      );
    `);
    appSummaryDb.prepare(
      `INSERT INTO conversation_summaries (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, app_data_dir)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(sessionId, 'WAL Summary Title', 'WAL preview', 7, '2026-12-28T10:00:00.000Z', '["file:///repo"]', 'antigravity');
    appSummaryDb.close(false);
    await rm(`${appSummaryDbPath}-shm`, { force: true });

    const beforeAppRootEntries = (await readdir(appRoot)).sort();
    expect(beforeAppRootEntries).not.toContain('conversation_summaries.db-shm');

    createCliSummaryDb(path.join(cliRoot, 'conversation_summaries.db'));
    const result = await migrateAntigravityAppSessionToCli({
      nativeSessionId: sessionId,
      sourcePath: appTranscriptPath,
      appBrainRoots: [appBrainRoot],
      cliBrainRoots: [cliBrainRoot],
    });
    expect(result.migrated).toBe(true);

    // Zero -shm file created inside App root.
    expect((await readdir(appRoot)).sort()).toEqual(beforeAppRootEntries);

    const cliSummaryDb = new Database(path.join(cliRoot, 'conversation_summaries.db'), { readonly: true });
    const row = cliSummaryDb.query('SELECT title, step_count, app_data_dir FROM conversation_summaries WHERE conversation_id = ?').get(sessionId) as {
      title: string;
      step_count: number;
      app_data_dir: string;
    };
    cliSummaryDb.close();
    expect(row).toEqual({
      title: 'WAL Summary Title',
      step_count: 7,
      app_data_dir: 'antigravity-cli',
    });
  });

  test('rejects symlinked source DB, brain dir, and annotation files escaping or linking', async () => {
    const { appRoot, cliRoot, appBrainRoot, cliBrainRoot } = await makeTempHome();
    const outsideDir = await mkdtemp(path.join(tmpdir(), 'xpod-agy-outside-'));
    tempDirs.push(outsideDir);
    const outsideSecretDb = path.join(outsideDir, 'secret.db');
    const outsideSecretBrain = path.join(outsideDir, 'secret-brain');
    const outsideSecretNote = path.join(outsideDir, 'secret.pbtxt');
    await writeFile(outsideSecretDb, 'secret-db', 'utf8');
    await mkdir(path.join(outsideSecretBrain, '.system_generated', 'logs'), { recursive: true });
    await writeFile(path.join(outsideSecretBrain, '.system_generated', 'logs', 'transcript.jsonl'), '{}\n', 'utf8');
    await writeFile(outsideSecretNote, 'secret-note', 'utf8');

    // 1. Symlinked conversations/<id>.db
    const dbSymId = 'sym-db-1';
    const dbSymTranscript = path.join(appBrainRoot, dbSymId, '.system_generated', 'logs', 'transcript.jsonl');
    await mkdir(path.dirname(dbSymTranscript), { recursive: true });
    await writeFile(dbSymTranscript, '{}\n', 'utf8');
    await symlink(outsideSecretDb, path.join(appRoot, 'conversations', `${dbSymId}.db`));
    await expect(migrateAntigravityAppSessionToCli({
      nativeSessionId: dbSymId,
      sourcePath: dbSymTranscript,
      appBrainRoots: [appBrainRoot],
      cliBrainRoots: [cliBrainRoot],
    })).rejects.toThrow(/symlink/iu);

    // 2. Symlinked brain/<id>
    const brainSymId = 'sym-brain-1';
    const brainSymPath = path.join(appBrainRoot, brainSymId);
    await symlink(outsideSecretBrain, brainSymPath);
    const srcDb = new Database(path.join(appRoot, 'conversations', `${brainSymId}.db`));
    srcDb.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY);');
    srcDb.close();
    await expect(migrateAntigravityAppSessionToCli({
      nativeSessionId: brainSymId,
      sourcePath: path.join(brainSymPath, '.system_generated', 'logs', 'transcript.jsonl'),
      appBrainRoots: [appBrainRoot],
      cliBrainRoots: [cliBrainRoot],
    })).rejects.toThrow(/outside|symlink/iu);

    // 3. Symlinked annotations/<id>.pbtxt
    const noteSymId = 'sym-note-1';
    const { appTranscriptPath: noteSymTranscript } = await seedAppSession(appRoot, appBrainRoot, noteSymId, { withSummary: false });
    await rm(path.join(appRoot, 'annotations', `${noteSymId}.pbtxt`), { force: true });
    await symlink(outsideSecretNote, path.join(appRoot, 'annotations', `${noteSymId}.pbtxt`));
    await expect(migrateAntigravityAppSessionToCli({
      nativeSessionId: noteSymId,
      sourcePath: noteSymTranscript,
      appBrainRoots: [appBrainRoot],
      cliBrainRoots: [cliBrainRoot],
    })).rejects.toThrow(/symlink/iu);

    expect(await readdir(cliBrainRoot)).toEqual([]);
    expect(await stat(outsideSecretNote)).toBeTruthy();
    expect(cliRoot).toBeTruthy();
  });

  test('rejects path traversal and invalid nativeSessionId values', async () => {
    const { appRoot, appBrainRoot, cliBrainRoot } = await makeTempHome();
    const validTranscript = path.join(appBrainRoot, 'safe', '.system_generated', 'logs', 'transcript.jsonl');
    await mkdir(path.dirname(validTranscript), { recursive: true });
    await writeFile(validTranscript, '{}\n', 'utf8');

    for (const badId of ['', '../escape', 'a..b', 'a/b', 'a\\b', '-flag', 'has space']) {
      await expect(migrateAntigravityAppSessionToCli({
        nativeSessionId: badId,
        sourcePath: validTranscript,
        appBrainRoots: [appBrainRoot],
        cliBrainRoots: [cliBrainRoot],
      })).rejects.toThrow(/Invalid nativeSessionId/u);
    }

    // Also verify executeContinuation rejects `a..b` before running adapter.
    const registry = new HostHarnessContinuationRegistry().register(
      new AntigravityContinuationAdapter({ appBrainRoots: [appBrainRoot], cliBrainRoots: [cliBrainRoot] }),
    );
    const execRes = await executeContinuation({
      harnessId: 'antigravity',
      nativeSessionId: 'a..b',
      prompt: 'hi',
      mode: 'fork',
      sourcePath: validTranscript,
      registry,
    });
    expect(execRes.ok).toBe(false);
    if (!execRes.ok) {
      expect(execRes.code).toBe('invalid_session_id');
    }

    // App root remains unaffected.
    expect(await readdir(path.join(appRoot, 'conversations'))).toEqual([]);
  });

  test('executeContinuation(mode: fork) migrates App-only session, runs agy --resume <id>, and returns migrated: true', async () => {
    const { appRoot, cliRoot, appBrainRoot, cliBrainRoot } = await makeTempHome();
    const sessionId = 'promote-session-42';
    const { appTranscriptPath } = await seedAppSession(appRoot, appBrainRoot, sessionId);
    createCliSummaryDb(path.join(cliRoot, 'conversation_summaries.db'));

    const registry = new HostHarnessContinuationRegistry().register(
      new AntigravityContinuationAdapter({
        appBrainRoots: [appBrainRoot],
        cliBrainRoots: [cliBrainRoot],
        listModels: async () => [],
      }),
    );

    const calls: ContinueRunnerInput[] = [];
    const runner = async (input: ContinueRunnerInput) => {
      calls.push(input);
      return {
        exitCode: 0,
        timedOut: false,
        stderr: '',
        stdout: JSON.stringify({ conversation_id: sessionId, response: 'Resumed natively!' }),
      };
    };

    // dryRun must not perform migration side effects.
    const dryRes = await executeContinuation({
      harnessId: 'antigravity',
      nativeSessionId: sessionId,
      prompt: 'Check dry run',
      mode: 'fork',
      sourcePath: appTranscriptPath,
      dryRun: true,
      registry,
      runner,
    });
    expect(dryRes.ok).toBe(true);
    expect(calls).toHaveLength(0);
    await expect(stat(path.join(cliRoot, 'conversations', `${sessionId}.db`))).rejects.toThrow();

    // Real fork migrates and runs native `agy --resume <id>`.
    const forkRes = await executeContinuation({
      harnessId: 'antigravity',
      nativeSessionId: sessionId,
      prompt: 'Continue with full history',
      mode: 'fork',
      model: 'gemini-pro-orchestrator-neon',
      sourcePath: appTranscriptPath,
      registry,
      runner,
    });
    expect(forkRes.ok).toBe(true);
    if (!forkRes.ok) throw new Error(forkRes.message);
    expect(forkRes.migrated).toBe(true);
    expect(forkRes.strategy).toBe('native-resume');
    expect(forkRes.usedHandoff).toBe(false);
    expect(forkRes.replyText).toBe('Resumed natively!');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.executable).toBe('agy');
    expect(calls[0]?.args).toEqual([
      '--resume',
      sessionId,
      '--model',
      'gemini-pro-orchestrator-neon',
      '-p=Continue with full history',
      '--output-format',
      'json',
    ]);

    // RPC executor propagates migrated: true as well.
    const rpcRes = await executeHostRpc('continue', {
      harnessId: 'antigravity',
      nativeSessionId: sessionId,
      prompt: 'Second turn via RPC',
      mode: 'fork',
      sourcePath: appTranscriptPath,
    }, {
      continuationRegistry: registry,
      runner,
    });
    expect(rpcRes.ok).toBe(true);
    if (rpcRes.ok && 'replyText' in rpcRes.result) {
      expect(rpcRes.result.migrated).toBe(true);
      expect(rpcRes.result.replyText).toBe('Resumed natively!');
    } else {
      throw new Error('Expected RPC continue success result');
    }
  });
});
