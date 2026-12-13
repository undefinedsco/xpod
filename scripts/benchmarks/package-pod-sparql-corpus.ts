/** Package disposable integration RDF snapshots without retaining credential fields. */
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DataFactory, Parser, Writer } from 'n3';
import { Parser as QueryParser, Generator } from 'sparqljs';
import type { Quad } from '@rdfjs/types';

const [input, output] = process.argv.slice(2);
if (!input || !output) throw new Error('Usage: bun scripts/benchmarks/package-pod-sparql-corpus.ts <capture-directory> <fixture.json>');
const files = (await readdir(input)).filter(file => file.endsWith('.json')).sort();
const records = await Promise.all(files.map(async file => JSON.parse(await readFile(path.join(input, file), 'utf8'))));
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const sensitive = /^(?:api[-_]?key|client[-_]?secret|password|private[-_]?key|encrypted[-_]?secret|(?:access|refresh|id)[-_]?token|authorization)$/i;
const replacements = new Map<string, string>();
let privateValueCount = 0;
function placeholder(value: string): string {
  const existing = replacements.get(value);
  if (existing !== undefined) return existing;
  const replacement = `redacted-fixture-${++privateValueCount}`;
  replacements.set(value, replacement);
  return replacement;
}
function redactJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactJson);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
    sensitive.test(key) && typeof item === 'string' ? placeholder(item) : redactJson(item),
  ]));
}
const parsed = new Map<string, { url: string; quads: Quad[] }>();
for (const record of records) {
  for (const document of record.documents) {
    const key = hash(JSON.stringify(document));
    if (parsed.has(key)) continue;
    const formats: Record<string, string> = { 'text/turtle': 'Turtle', 'application/n-quads': 'N-Quads' };
    const format = formats[document.contentType.split(';')[0].trim().toLowerCase()];
    if (!format) throw new Error('Capture format needs an explicit reviewed parser');
    const quads = new Parser({ format, baseIRI: document.url }).parse(document.text);
    parsed.set(key, { url: document.url, quads });
    for (const quad of quads) {
      if (quad.object.termType !== 'Literal') continue;
      const value = quad.object.value;
      const field = quad.predicate.value.split(/[#/]/).at(-1)!;
      if (sensitive.test(field)) {
        const marker = placeholder(value);
        // Keep an encoded credential envelope valid JSON without retaining it.
        if (/^\s*[{[]/.test(value) && marker.startsWith('redacted-fixture-')) replacements.set(value, JSON.stringify({ redacted: marker }));
      } else if (/^\s*[{[]/.test(value)) {
        try {
          const original = JSON.parse(value);
          const redacted = redactJson(original);
          if (JSON.stringify(redacted) !== JSON.stringify(original)) replacements.set(value, JSON.stringify(redacted));
        } catch { /* Non-JSON text is ordinary RDF data. */ }
      }
    }
  }
}
const datasets: Record<string, { url: string; text: string; contentType: string }> = {};
const ids = new Map<string, string>();
for (const [key, document] of parsed) {
  const quads = document.quads.map(quad => {
    if (quad.object.termType !== 'Literal' || !replacements.has(quad.object.value)) return quad;
    const literal = DataFactory.literal(replacements.get(quad.object.value)!, quad.object.language || quad.object.datatype);
    return DataFactory.quad(quad.subject, quad.predicate, literal, quad.graph);
  });
  const redacted = { url: document.url, text: new Writer({ format: 'N-Quads' }).quadsToString(quads), contentType: 'application/n-quads' };
  const id = hash(JSON.stringify(redacted));
  ids.set(key, id); datasets[id] = redacted;
}
function queryText(query: string): string {
  let changed = false;
  function visit(value: any): any {
    if (Array.isArray(value)) return value.map(visit);
    if (!value || typeof value !== 'object') return value;
    if (value.termType === 'Literal' && replacements.has(value.value)) {
      changed = true;
      return DataFactory.literal(replacements.get(value.value)!, value.language || value.datatype);
    }
    if (value.termType) return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, visit(item)]));
  }
  const parsed = visit(new QueryParser().parse(query));
  return changed ? new Generator().stringify(parsed) : query;
}
const cases = records.map((record, index) => ({
  id: files[index].replace(/\.json$/, ''), query: queryText(record.query), sources: record.sources,
  documents: record.documents.map((document: unknown) => ids.get(hash(JSON.stringify(document)))!),
  result: typeof record.result === 'boolean' ? record.result : record.result.map((row: Record<string, any>) =>
    Object.fromEntries(Object.entries(row).map(([name, term]) => [name,
      term.termType === 'Literal' && replacements.has(term.value) ? { ...term, value: replacements.get(term.value) } : term,
    ]))),
}));
const fixture = { schemaVersion: 1, capture: 'Xpod integration lite/full and upstream drizzle-solid v0.3.26 CSS integration, legacy engine',
  redaction: { privateValues: privateValueCount, policy: 'Credential fields and nested JSON credential values replaced consistently across RDF, query literals and expected terms.' },
  datasets, cases };
await mkdir(path.dirname(path.resolve(output)), { recursive: true });
const bytes = JSON.stringify(fixture, null, 2) + '\n';
await writeFile(output, bytes);
console.log(JSON.stringify({ cases: cases.length, datasets: Object.keys(datasets).length, privateValues: privateValueCount, bytes: Buffer.byteLength(bytes), sha256: hash(bytes) }));
