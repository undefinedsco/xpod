#!/usr/bin/env bun
/**
 * Run the W3C SPARQL 1.1 query suite against one engine and classify every test
 * (docs/rdf-engine-deployment-split.md, step E1):
 *
 *   passed   - the engine's result matches the expected result
 *   refused  - the engine refused the query explicitly (unsupported / disabled feature)
 *   failed   - a wrong result, a timeout, or any other error
 *
 * Usage: bun scripts/w3c-sparql/run-query-suite.ts --engine <engine.ts> --out <report.json> [--filter <regex>]
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const QUERY_MANIFEST = 'https://w3c.github.io/rdf-tests/sparql/sparql11/manifest-sparql11-query.ttl';
const REFUSAL = /^(UnsupportedSparqlQueryError|DisabledSparqlFeatureError|RdfQueryCapabilityError)\b/u;

export interface SuiteCase { id: string; name: string; group: string; outcome: 'passed' | 'refused' | 'failed'; reason?: string }

const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/gu, '');

/** Parse rdf-test-suite's detailed output: one ✔/✖ line per test, then one block per failure. */
export function parseDetailedOutput(output: string): SuiteCase[] {
  const lines = strip(output).split('\n');
  const cases = new Map<string, SuiteCase>();
  const group = (id: string) => id.match(/data-sparql11\/([^/]+)\//u)?.[1] ?? 'other';
  for (const line of lines) {
    const match = line.match(/^([✔✖]) (.+) \((\S+)\)(?:\s|$)/u);
    if (match) cases.set(match[3], { id: match[3], name: match[2], group: group(match[3]), outcome: match[1] === '✔' ? 'passed' : 'failed' });
  }
  // Failure blocks: "✖ <name>", message lines, then "More info: <id>".
  let message: string | undefined;
  for (const line of lines) {
    if (/^✖ /u.test(line) && !/\(\S+\)\s*$/u.test(line)) { message = undefined; continue; }
    const info = line.match(/^\s*More info: (\S+)/u);
    if (info) {
      const row = cases.get(info[1]);
      if (row && row.outcome === 'failed' && message) {
        row.reason = message;
        if (REFUSAL.test(message)) row.outcome = 'refused';
      }
      message = undefined;
      continue;
    }
    const trimmed = line.trim();
    if (message === undefined && trimmed && !trimmed.startsWith('at ') && /Error\b|^Invalid|^Expected|^Timeout/u.test(trimmed)) message = trimmed;
  }
  return [...cases.values()];
}

export function summarize(cases: SuiteCase[]) {
  const count = (rows: SuiteCase[]) => ({ total: rows.length, passed: rows.filter(r => r.outcome === 'passed').length,
    refused: rows.filter(r => r.outcome === 'refused').length, failed: rows.filter(r => r.outcome === 'failed').length });
  const groups = [...new Set(cases.map(row => row.group))].sort();
  const reasons = new Map<string, number>();
  for (const row of cases) if (row.outcome === 'refused' && row.reason) reasons.set(row.reason, (reasons.get(row.reason) ?? 0) + 1);
  return {
    overall: count(cases),
    byGroup: Object.fromEntries(groups.map(name => [name, count(cases.filter(row => row.group === name))])),
    refusalReasons: [...reasons].sort((a, b) => b[1] - a[1]).map(([reason, tests]) => ({ reason, tests })),
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const option = (flag: string) => { const index = args.indexOf(flag); return index >= 0 ? args[index + 1] : undefined; };
  const engine = option('--engine'), out = option('--out');
  if (!engine || !out) { console.error('usage: run-query-suite.ts --engine <engine.ts> --out <report.json> [--filter <regex>]'); process.exit(2); }
  const runner = path.resolve('node_modules/rdf-test-suite/bin/Runner.js');
  const filter = option('--filter');
  const result = spawnSync(process.execPath, [runner, path.relative(process.cwd(), path.resolve(engine)), QUERY_MANIFEST, '-c', '.rdf-test-suite-cache/', '-e', '-d', '10000',
    ...(filter ? ['-t', filter] : [])], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (result.status !== 0) { console.error(result.stderr || result.stdout); process.exit(1); }
  const cases = parseDetailedOutput(result.stdout + result.stderr);
  const report = { schemaVersion: 1, engine, manifest: QUERY_MANIFEST, generatedAt: new Date().toISOString(), summary: summarize(cases), cases };
  mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  writeFileSync(out, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report.summary.overall));
}
