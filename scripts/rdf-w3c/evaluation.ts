import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { DataFactory, Parser as N3Parser, Store } from 'n3';
import { rdfParser } from 'rdf-parse';
import { QueryResultQuads } from 'rdf-test-suite';
import type { SparqlQuery } from 'sparqljs';
import type { BlankNode, Quad, Term } from '@rdfjs/types';
import { Rdf3xIndex } from '../../src/storage/rdf/Rdf3xIndex';
import { RdfQuadIndex } from '../../src/storage/rdf/RdfQuadIndex';
import { RdfQueryExecutor } from '../../src/storage/rdf/RdfQueryExecutor';
import { isRdfNumericDatatype } from '../../src/storage/rdf/RdfTermSemantics';
import { DisabledSparqlFeatureError, RdfSparqlAdapter, UnsupportedSparqlQueryError } from '../../src/storage/rdf/RdfSparqlAdapter';
import { analyzeServerOwnedSparql, parseServerOwnedSparql } from '../../src/storage/rdf/RdfSparqlBoundary';
import { openNativeSqliteEvaluation, openPostgresEvaluation } from './native-evaluation';
import type { NativeEvaluation } from './native-evaluation';
import { loadQueryManifest, type QueryEvaluationCase, type QuerySyntaxCase } from './manifest';

type ResultRow = Record<string, string[]>;
type QueryResult = { boolean: boolean } | { variables: string[]; rows: ResultRow[]; ordered?: boolean } | { quads: Quad[] };
type Expected = QueryResult | { error: string };

const [manifest, reportPath, option, ...extra] = process.argv.slice(2);
const backend = option?.replace(/^--backend=/u, '') ?? 'rdf3x-sqlite';
if (!manifest || !reportPath || extra.length || (option && !option.startsWith('--backend='))
  || !['rdf3x-sqlite', 'qlever-pg', 'qlever-sqlite'].includes(backend)) {
  throw new Error('Usage: bun scripts/rdf-w3c/evaluation.ts <manifest.ttl> <report.json> [--backend=rdf3x-sqlite|qlever-pg|qlever-sqlite]');
}
const { evaluations: cases, syntax: syntaxCases } = loadQueryManifest(manifest);
const syntaxResults = syntaxCases.map(evaluateSyntax);
const syntaxFailed = syntaxResults.filter(result => result.status === 'failed').length;
const xmlPaths = [...new Set(cases.map(({ expectedPath }) => expectedPath).filter((path) => extname(path) === '.srx'))];
const xmlReader = spawnSync('python3', [fileURLToPath(new URL('./read-xml-results.py', import.meta.url))], {
  input: JSON.stringify(xmlPaths),
  encoding: 'utf8',
  maxBuffer: 16 * 1024 * 1024,
});
if (xmlReader.error) throw xmlReader.error;
if (xmlReader.status !== 0) throw new Error(xmlReader.stderr);
const expectedResults = JSON.parse(xmlReader.stdout) as Record<string, Expected>;
const adapter = new RdfSparqlAdapter();
const scratch = mkdtempSync(join(dirname(reportPath), '.w3c-eval-'));
let native: NativeEvaluation | undefined;
try {
  if (backend === 'qlever-pg') {
    const connectionString = process.env.XPOD_W3C_POSTGRES_URL;
    if (!connectionString) throw new Error('XPOD_W3C_POSTGRES_URL must point to a disposable PostgreSQL database');
    native = await openPostgresEvaluation(connectionString);
  } else if (backend === 'qlever-sqlite') {
    const command = process.env.XPOD_QLEVER_LOCAL_RUNTIME_NATIVE_COMMAND;
    if (!command) throw new Error('XPOD_QLEVER_LOCAL_RUNTIME_NATIVE_COMMAND is required');
    native = openNativeSqliteEvaluation(command);
  }
  const results = [];
  for (const [index, test] of cases.entries()) {
    const dbPath = join(scratch, `case-${index}.sqlite`);
    try {
      results.push({ id: test.id, ...await evaluate(test, dbPath) });
    } finally {
      for (const suffix of ['', '-wal', '-shm']) rmSync(dbPath + suffix, { force: true });
    }
  }
  const counts: Record<string, number> = {};
  for (const { status } of results) counts[status] = (counts[status] ?? 0) + 1;
  writeFileSync(reportPath, JSON.stringify({
    manifest: basename(manifest), backend, counts, results,
    syntax: { passed: syntaxResults.length - syntaxFailed, failed: syntaxFailed, results: syntaxResults },
  }, null, 2) + '\n');
  console.log(JSON.stringify({ evaluations: counts, syntax: { passed: syntaxResults.length - syntaxFailed, failed: syntaxFailed } }));
  if (counts.error || counts.failed || syntaxFailed) process.exitCode = 1;
} finally {
  try {
    await native?.close?.();
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function evaluateSyntax(test: QuerySyntaxCase): { id: string; status: 'passed' | 'failed'; reason?: string } {
  const source = readFileSync(test.queryPath, 'utf8');
  try {
    parseServerOwnedSparql(source, pathToFileURL(test.queryPath).href);
  } catch (error) {
    return test.expectedValidity
      ? { id: test.id, status: 'failed', reason: String(error) }
      : { id: test.id, status: 'passed' };
  }
  return test.expectedValidity
    ? { id: test.id, status: 'passed' }
    : { id: test.id, status: 'failed', reason: 'Parser accepted a negative syntax case' };
}

async function evaluate(test: QueryEvaluationCase, dbPath: string): Promise<{ status: string; reason?: string; rdf3xPlan?: boolean }> {
  const base = pathToFileURL(test.queryPath).href;
  const source = readFileSync(test.queryPath, 'utf8');
  let parsed: SparqlQuery;
  try {
    parsed = parseServerOwnedSparql(source, base);
  } catch (error) {
    return { status: 'parser-rejected', reason: String(error) };
  }

  try {
    const fixtureScope = new URL('./', base).href;
    if (native) analyzeServerOwnedSparql(parsed, fixtureScope);
    const compiled = native ? undefined : adapter.compile(parsed, fixtureScope, { defaultDataset: 'physical' });
    const queryType = parsed.type === 'query' ? parsed.queryType : undefined;
    if (queryType !== 'SELECT' && queryType !== 'ASK' && queryType !== 'CONSTRUCT') {
      return { status: 'not-measured', reason: 'Query form needs a fixture comparator' };
    }
    const expected = readExpected(test.expectedPath, queryType);
    if (!expected) return { status: 'not-measured', reason: 'Result format needs a fixture comparator' };
    if ('error' in expected) return { status: 'error', reason: expected.error };
    const namedGraphs = new Set(test.namedGraphs.map(({ name }) => name));
    if ('from' in parsed && parsed.from && [...parsed.from.default, ...parsed.from.named].some(({ value }) => !namedGraphs.has(value))) {
      return { status: 'not-measured', reason: 'FROM references a graph absent from the local fixture manifest' };
    }
    const inputs = [
      ...test.defaultGraphPaths.map((path) => ({ path, graph: DataFactory.defaultGraph() })),
      ...test.namedGraphs.map(({ dataPath, name }) => ({ path: dataPath, graph: DataFactory.namedNode(name) })),
    ];
    if (inputs.some(({ path }) => !['.ttl', '.nt', '.rdf'].includes(extname(path)))) {
      return { status: 'not-measured', reason: 'Input serialization needs a fixture reader' };
    }
    const documents = await Promise.all(inputs.map(async ({ path, graph }, index) => {
      const scope = <T extends Term>(term: T): T | BlankNode => term.termType === 'BlankNode'
        ? DataFactory.blankNode(`fixture${index}-${term.value}`) : term;
      return (await readInput(path)).map(({ subject, predicate, object }) =>
        DataFactory.quad(scope(subject), predicate, scope(object), graph));
    }));
    const ordered = 'order' in parsed && Boolean(parsed.order?.length);
    if (native) {
      const result = await native.query({ text: source, basePath: fixtureScope, sourceIri: base, queryType, documents }, dbPath);
      if (result.status === 'unsupported') return { status: 'shape-rejected', reason: result.error || 'Native SPARQL unsupported' };
      if (result.status === 'error') return { status: 'error', reason: result.error || 'Native SPARQL execution failed' };
      const actual = queryType === 'CONSTRUCT'
        ? { quads: new N3Parser({ format: 'N-Triples' }).parse(result.body) }
        : readSparqlJson(result.body);
      return compareResults(expected, actual, ordered);
    }
    if (!compiled) throw new Error('Missing SQLite query plan');
    const facts = new RdfQuadIndex({ path: dbPath });
    const rdf3x = new Rdf3xIndex({ path: dbPath });
    try {
      facts.open();
      for (const quads of documents) facts.multiPut(quads);
      rdf3x.open();
      rdf3x.rebuildFromCurrentQuads();
      const result = new RdfQueryExecutor(facts, undefined, undefined, rdf3x).query(compiled.query);
      const rdf3xPlan = result.metrics.plan.some((marker) => marker.startsWith('Rdf3x'));
      let actual: QueryResult;
      if (queryType === 'ASK') {
        actual = { boolean: result.bindings.length > 0 };
      } else if (queryType === 'CONSTRUCT') {
        if (!compiled.constructTemplate) throw new Error('Expected compiled CONSTRUCT template');
        actual = { quads: adapter.materializeConstruct(compiled.constructTemplate, result.bindings) };
      } else {
        actual = {
          variables: compiled.variables,
          rows: result.bindings.map((row) => Object.fromEntries(Object.entries(row).map(([name, term]) => [name, termValue(term)]))),
        };
      }
      return { ...compareResults(expected, actual, ordered), rdf3xPlan };
    } finally {
      rdf3x.close();
      facts.close();
    }
  } catch (error) {
    const status = error instanceof DisabledSparqlFeatureError ? 'policy-rejected'
      : error instanceof UnsupportedSparqlQueryError ? 'shape-rejected' : 'error';
    return { status, reason: String(error) };
  }
}

function compareResults(expected: QueryResult, actual: QueryResult, hasOrder: boolean): { status: string; reason?: string } {
  const passed = { status: 'passed' };
  const failed = (reason: string) => ({ status: 'failed', reason });
  if ('boolean' in expected && 'boolean' in actual) {
    return actual.boolean === expected.boolean ? passed : failed(`ASK expected ${expected.boolean}, received ${actual.boolean}`);
  }
  if ('quads' in expected && 'quads' in actual) {
    return new QueryResultQuads(actual.quads).equals(new QueryResultQuads(expected.quads)) ? passed
      : failed(`CONSTRUCT differs (expected ${expected.quads.length} triples, received ${actual.quads.length})`);
  }
  if (!('rows' in expected && 'rows' in actual)) return failed('SPARQL result kind differs');
  const expectedVars = [...expected.variables].sort();
  const actualVars = [...actual.variables].sort();
  if (JSON.stringify(expectedVars) !== JSON.stringify(actualVars)) {
    return failed(`SELECT variables differ (expected ${expectedVars.join(', ')}, received ${actualVars.join(', ')})`);
  }
  const ordered = expected.ordered !== false && hasOrder;
  if ([expected.rows, actual.rows].some((rows) =>
    rows.some((row) => Object.values(row).some(([kind]) => kind === 'bnode')))) {
    return bindingsGraph(expected.rows, ordered).equals(bindingsGraph(actual.rows, ordered)) ? passed
      : failed('SELECT solution mappings differ under blank-node isomorphism');
  }
  const expectedRows = expected.rows.map(rowKey);
  const actualRows = actual.rows.map(rowKey);
  if (!ordered) {
    expectedRows.sort();
    actualRows.sort();
  }
  if (JSON.stringify(expectedRows) === JSON.stringify(actualRows)) return passed;
  const firstDiff = expectedRows.findIndex((row, index) => row !== actualRows[index]);
  const reason = `SELECT differs (expected ${expectedRows.length} rows, received ${actualRows.length})`;
  return failed(firstDiff < 0 ? reason : `${reason} at row ${firstDiff + 1}: expected ${expectedRows[firstDiff]}, received ${actualRows[firstDiff] ?? 'no row'}`);
}

function readExpected(path: string, queryType: string): Expected | undefined {
  const extension = extname(path);
  if (queryType === 'CONSTRUCT' && extension === '.ttl') return { quads: readTurtle(path) };
  if (queryType !== 'SELECT' && queryType !== 'ASK') return;
  if (extension === '.srx') return expectedResults[path];
  if (extension === '.ttl') return readRdfResultSet(path);
  if (extension !== '.srj') return;
  return readSparqlJson(readFileSync(path, 'utf8'));
}

function readSparqlJson(body: string): QueryResult {
  const result = JSON.parse(body) as {
    boolean?: boolean;
    head?: { vars: string[] };
    results?: { bindings: Record<string, { type: string; value: string; datatype?: string; 'xml:lang'?: string }>[] };
  };
  if (typeof result.boolean === 'boolean') return { boolean: result.boolean };
  if (!result.head?.vars || !result.results?.bindings) throw new Error('Invalid SPARQL JSON result');
  return {
    variables: result.head.vars,
    rows: result.results.bindings.map((row) => Object.fromEntries(Object.entries(row).map(([name, term]) => {
      if (term.type === 'uri' || term.type === 'bnode') return [name, [term.type, term.value]];
      if (term.type !== 'literal' && term.type !== 'typed-literal') throw new Error(`Unexpected SPARQL JSON term: ${term.type}`);
      const language = term['xml:lang']?.toLowerCase() ?? '';
      const datatype = term.datatype ?? (language
        ? 'http://www.w3.org/1999/02/22-rdf-syntax-ns#langString'
        : 'http://www.w3.org/2001/XMLSchema#string');
      return [name, ['literal', term.value, datatype, language]];
    }))),
  };
}

function readRdfResultSet(path: string): Expected | undefined {
  const { namedNode } = DataFactory;
  const rs = 'http://www.w3.org/2001/sw/DataAccess/tests/result-set#';
  const store = new Store(readTurtle(path));
  const roots = store.getSubjects(namedNode('http://www.w3.org/1999/02/22-rdf-syntax-ns#type'), namedNode(rs + 'ResultSet'), null);
  if (roots.length === 0) return undefined;
  if (roots.length !== 1) throw new Error(`Expected one RDF result set in ${path}`);
  const [root] = roots;
  const values = (subject: Term, predicate: string) => store.getObjects(subject, namedNode(rs + predicate), null);
  const [boolean] = values(root, 'boolean');
  if (boolean) {
    if (boolean.termType !== 'Literal' || !['true', 'false', '0', '1'].includes(boolean.value)) {
      throw new Error(`Invalid boolean RDF result in ${path}`);
    }
    return { boolean: boolean.value === 'true' || boolean.value === '1' };
  }
  const solutions = values(root, 'solution').map((solution) => {
    const row: ResultRow = Object.create(null);
    for (const binding of values(solution, 'binding')) {
      const variables = values(binding, 'variable');
      const terms = values(binding, 'value');
      if (variables.length !== 1 || variables[0].termType !== 'Literal' || terms.length !== 1 || row[variables[0].value]) {
        throw new Error(`Invalid RDF result binding in ${path}`);
      }
      row[variables[0].value] = termValue(terms[0]);
    }
    const [index] = values(solution, 'index');
    return { row, index: index ? Number(index.value) : undefined };
  });
  const ordered = solutions.some(({ index }) => index !== undefined);
  if (ordered) {
    if (solutions.some(({ index }) => !Number.isSafeInteger(index))
      || new Set(solutions.map(({ index }) => index)).size !== solutions.length) {
      throw new Error(`Invalid RDF result indexes in ${path}`);
    }
    solutions.sort((left, right) => left.index! - right.index!);
  }
  return { variables: values(root, 'resultVariable').map(({ value }) => value), rows: solutions.map(({ row }) => row), ordered };
}

function readTurtle(path: string): Quad[] {
  return new N3Parser({ baseIRI: pathToFileURL(path).href }).parse(readFileSync(path, 'utf8'));
}

async function readInput(path: string): Promise<Quad[]> {
  if (extname(path) === '.ttl') return readTurtle(path);
  const baseIRI = pathToFileURL(path).href;
  const contents = readFileSync(path, 'utf8');
  if (extname(path) === '.nt') return new N3Parser({ baseIRI, format: 'N-Triples' }).parse(contents);
  const quads: Quad[] = [];
  const stream = rdfParser.parse(Readable.from([contents]), { contentType: 'application/rdf+xml', baseIRI });
  for await (const quad of stream) quads.push(quad);
  return quads;
}

function rowKey(row: ResultRow): string {
  return JSON.stringify(Object.entries(row).sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => [key, normalizeNumericLexical(value)]));
}

function bindingsGraph(rows: ResultRow[], ordered: boolean): QueryResultQuads {
  const blankNodes = new Map<string, Term>();
  const rowMarker = DataFactory.namedNode('urn:xpod:w3c:row');
  return new QueryResultQuads(rows.flatMap((row, index) => {
    const subject = DataFactory.blankNode(`row${index}`);
    const quads = [DataFactory.quad(subject, rowMarker, DataFactory.literal(ordered ? String(index) : ''))];
    for (const [name, encoded] of Object.entries(row)) {
      const [kind, value, datatype, language] = normalizeNumericLexical(encoded);
      const predicate = DataFactory.namedNode('urn:xpod:w3c:variable:' + encodeURIComponent(name));
      let object: Term;
      if (kind === 'uri') {
        object = DataFactory.namedNode(value);
      } else if (kind === 'literal') {
        object = DataFactory.literal(value, language || DataFactory.namedNode(datatype));
      } else {
        if (!blankNodes.has(value)) blankNodes.set(value, DataFactory.blankNode(`binding${blankNodes.size}`));
        object = blankNodes.get(value)!;
      }
      if (object.termType === 'NamedNode' || object.termType === 'BlankNode' || object.termType === 'Literal') {
        quads.push(DataFactory.quad(subject, predicate, object));
      }
    }
    return quads;
  }));
}

// Compare numeric values without erasing datatype or multiplicity. Unlike
// floating-point values, decimal and integer normalization must be exact.
function normalizeNumericLexical(value: string[]): string[] {
  const [kind, lexical, datatype, language] = value;
  if (kind !== 'literal' || !isRdfNumericDatatype(datatype)) return value;
  const xsd = 'http://www.w3.org/2001/XMLSchema#';
  if (datatype === xsd + 'double' || datatype === xsd + 'float') {
    if (!/^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?$/u.test(lexical)) return value;
    const number = Number(lexical);
    const normalized = datatype === xsd + 'float' ? Math.fround(number) : number;
    return [kind, normalized === Infinity ? 'INF' : normalized === -Infinity ? '-INF' : String(normalized), datatype, language];
  }
  const parts = /^([-+]?)(\d*)(?:\.(\d*))?$/u.exec(lexical);
  if (!parts || !(parts[2] || parts[3]) || (datatype !== xsd + 'decimal' && parts[3] !== undefined)) return value;
  const integer = parts[2].replace(/^0+/u, '') || '0';
  const fraction = parts[3]?.replace(/0+$/u, '') ?? '';
  const negative = parts[1] === '-' && (integer !== '0' || fraction !== '');
  return [kind, (negative ? '-' : '') + integer + (fraction ? '.' + fraction : ''), datatype, language];
}

function termValue(term: Term): string[] {
  if (term.termType === 'NamedNode') return ['uri', term.value];
  if (term.termType === 'BlankNode') return ['bnode', term.value];
  if (term.termType === 'Literal') return ['literal', term.value, term.datatype.value, term.language.toLowerCase()];
  throw new Error(`Unsupported result term: ${term.termType}`);
}
