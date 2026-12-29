import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildWithBun } from '../scripts/bun-build-api';
import { adaptAntigravitySqlite, antigravitySqliteBundlePlugin } from '../scripts/bundle-runtime';
import { fileURLToPath } from 'node:url';
import { apiBundleExternals, unqualifiedApiDynamicLoads } from '../scripts/bundle-products';

test('Antigravity SQLite loads stay explicit in the API Node bundle', async () => {
  const entry = fileURLToPath(new URL('../../xpod-client/src/host-sessions/scanners/antigravity.ts', import.meta.url));
  const repoRoot = path.resolve(path.dirname(entry), '../../../../..');
  const receipts: unknown[] = [];
  const source = readFileSync(entry, 'utf8');
  const baseline = await buildWithBun({ entrypoints: [entry], target: 'node', format: 'esm' });
  assert.equal(baseline.success, true, JSON.stringify(baseline.logs));
  assert.deepEqual(unqualifiedApiDynamicLoads(await baseline.outputs[0].text()), ['import(BUN_SQLITE_SPECIFIER)', 'import(NODE_SQLITE_SPECIFIER)']);
  const result = await buildWithBun({ entrypoints: [entry], target: 'node', format: 'esm', plugins: [antigravitySqliteBundlePlugin(repoRoot, row => receipts.push(row))] });
  assert.equal(result.success, true, JSON.stringify(result.logs));
  assert.equal(receipts.length, 1);
  assert.equal(readFileSync(entry, 'utf8'), source);
  const emitted = await result.outputs[0].text();
  assert.deepEqual(unqualifiedApiDynamicLoads(emitted), []);
  const externals = apiBundleExternals({ inputs: {}, outputs: {} }, emitted);
  assert.ok(externals.includes('bun:sqlite'));
  assert.ok(externals.includes('node:sqlite'));
});

test('variable-selected SQLite imports remain rejected', () => {
  assert.deepEqual(unqualifiedApiDynamicLoads('const BUN_SQLITE_SPECIFIER = process.argv[2]; import(BUN_SQLITE_SPECIFIER);'), ['import(BUN_SQLITE_SPECIFIER)']);
  assert.deepEqual(unqualifiedApiDynamicLoads('const NODE_SQLITE_SPECIFIER = process.argv[2]; import(NODE_SQLITE_SPECIFIER);'), ['import(NODE_SQLITE_SPECIFIER)']);
});


test('SQLite adapter rejects mutable, redirected, shadowed and additional uses', () => {
  const source = readFileSync(fileURLToPath(new URL('../../xpod-client/src/host-sessions/scanners/antigravity.ts', import.meta.url)), 'utf8');
  for (const changed of [
    source.replace('const BUN_SQLITE_SPECIFIER', 'let BUN_SQLITE_SPECIFIER'),
    source.replace("'bun:sqlite'", "'other-module'"),
    source.replace('const NODE_SQLITE_SPECIFIER', 'let NODE_SQLITE_SPECIFIER'),
    source.replace("'node:sqlite'", 'process.argv[2]'),
    source.replace('async function openReadOnlySqlite(dbPath: string)', "async function openReadOnlySqlite(dbPath: string, BUN_SQLITE_SPECIFIER = 'other')"),
    source + '\nimport(BUN_SQLITE_SPECIFIER);',
    source.replace('import(/* @vite-ignore */ NODE_SQLITE_SPECIFIER)', 'require(NODE_SQLITE_SPECIFIER)'),
  ]) assert.throws(() => adaptAntigravitySqlite(changed), /SQLite .* contract changed/);
  const adapted = adaptAntigravitySqlite(source);
  assert.equal(adapted.contents.replace('/* @vite-ignore */ "bun:sqlite"', '/* @vite-ignore */ BUN_SQLITE_SPECIFIER')
    .replace('/* @vite-ignore */ "node:sqlite"', '/* @vite-ignore */ NODE_SQLITE_SPECIFIER'), source);
});


test('adapted scanner reads SQLite titles on Bun and Node without changing the database', async () => {
  const entry = fileURLToPath(new URL('../../xpod-client/src/host-sessions/scanners/antigravity.ts', import.meta.url));
  const repoRoot = path.resolve(path.dirname(entry), '../../../../..');
  const result = await buildWithBun({ entrypoints: [entry], target: 'node', format: 'esm', plugins: [antigravitySqliteBundlePlugin(repoRoot, () => {})] });
  assert.equal(result.success, true, JSON.stringify(result.logs));
  const root = mkdtempSync(path.join(tmpdir(), 'api-antigravity-sqlite-'));
  try {
    writeFileSync(path.join(root, 'scanner.mjs'), await result.outputs[0].text());
    writeFileSync(path.join(root, 'check.mjs'), `
      import assert from 'node:assert/strict';
      import { DatabaseSync } from 'node:sqlite';
      import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
      import path from 'node:path';
      import { AntigravitySessionScanner } from './scanner.mjs';
      const home = path.join(import.meta.dirname, typeof Bun === 'undefined' ? 'node-home' : 'bun-home');
      const base = path.join(home, '.gemini', 'antigravity');
      const logs = path.join(base, 'brain', 'fixture-session', '.system_generated', 'logs');
      mkdirSync(logs, { recursive: true });
      writeFileSync(path.join(logs, 'transcript.jsonl'), JSON.stringify({type:'USER_INPUT',content:'fixture question',timestamp:'2026-01-01T00:00:00Z'}));
      const dbPath = path.join(base, 'conversation_summaries.db');
      const db = new DatabaseSync(dbPath);
      db.exec("CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT); INSERT INTO conversation_summaries VALUES ('fixture-session', 'SQLite fixture title')");
      db.close();
      const before = readFileSync(dbPath);
      const sessions = await new AntigravitySessionScanner().scan({ homeDir: home });
      assert.equal(sessions.length, 1);
      assert.equal(sessions[0].title, 'SQLite fixture title');
      assert.deepEqual(readFileSync(dbPath), before);
      writeFileSync(dbPath, 'invalid fixture database');
      const fallback = await new AntigravitySessionScanner().scan({homeDir:home});
      assert.equal(fallback.length, 1);
      assert.notEqual(fallback[0].title, 'SQLite fixture title');
    `);
    for (const runtime of ['node', process.execPath]) {
      const run = spawnSync(runtime, [path.join(root, 'check.mjs')], { encoding: 'utf8', timeout: 15000 });
      assert.equal(run.status, 0, run.stderr);
    }
  } finally { rmSync(root, {recursive:true, force:true}); }
});


test('SQLite adapter ignores an unrelated scanner with the same basename', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'api-unrelated-antigravity-'));
  try {
    const other = path.join(root, 'antigravity.ts');
    writeFileSync(other, 'export const untouched = true;');
    let load: ((args: {path:string}) => unknown) | undefined;
    antigravitySqliteBundlePlugin(root, () => assert.fail('unrelated source received a receipt')).setup({
      onLoad(_options, callback) { load = callback; },
    });
    assert.equal(load!({path:other}), undefined);
  } finally { rmSync(root, {recursive:true, force:true}); }
});
