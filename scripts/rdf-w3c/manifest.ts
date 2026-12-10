import { readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DataFactory, Parser, Store } from 'n3';
import type { Term } from '@rdfjs/types';

const { namedNode } = DataFactory;
const rdf = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const mf = 'http://www.w3.org/2001/sw/DataAccess/tests/test-manifest#';
const qt = 'http://www.w3.org/2001/sw/DataAccess/tests/test-query#';

export interface QueryEvaluationCase {
  id: string;
  manifestPath: string;
  queryPath: string;
  expectedPath: string;
  defaultGraphPaths: string[];
  namedGraphs: { name: string; dataPath: string }[];
}

export interface QuerySyntaxCase {
  id: string;
  queryPath: string;
  expectedValidity: boolean;
}

export function loadQueryCases(rootManifest: string): QueryEvaluationCase[] {
  return loadQueryManifest(rootManifest).evaluations;
}

export function loadQueryManifest(rootManifest: string): {
  evaluations: QueryEvaluationCase[];
  syntax: QuerySyntaxCase[];
} {
  const manifestPath = realpathSync(rootManifest);
  const suiteRoot = dirname(manifestPath);
  const visited = new Set<string>();
  const cases = new Map<string, QueryEvaluationCase>();
  const syntax = new Map<string, QuerySyntaxCase>();

  function resolveFixture(term: Term): string {
    if (term.termType !== 'NamedNode') throw new Error(`Expected a file IRI, got ${term.termType}`);
    const path = realpathSync(fileURLToPath(term.value));
    const withinSuite = relative(suiteRoot, path);
    if (isAbsolute(withinSuite) || withinSuite === '..' || withinSuite.startsWith('../') || withinSuite.startsWith('..\\')) {
      throw new Error(`Fixture outside the suite: ${term.value}`);
    }
    return path;
  }

  function load(path: string): void {
    if (visited.has(path)) return;
    visited.add(path);
    const store = new Store(new Parser({ baseIRI: pathToFileURL(path).href }).parse(readFileSync(path, 'utf8')));
    const graph = DataFactory.defaultGraph();
    const objects = (subject: Term, predicate: string) => store.getObjects(subject, namedNode(predicate), graph);
    function one(subject: Term, predicate: string): Term {
      const values = objects(subject, predicate);
      if (values.length !== 1) throw new Error(`Expected one ${predicate} on ${subject.value} in ${path}`);
      return values[0];
    }
    function list(head: Term): Term[] {
      const values: Term[] = [];
      const seen = new Set<string>();
      for (let cursor = head; cursor.value !== rdf + 'nil'; cursor = one(cursor, rdf + 'rest')) {
        if (seen.has(cursor.value)) throw new Error(`Cyclic RDF list in ${path}`);
        seen.add(cursor.value);
        values.push(one(cursor, rdf + 'first'));
      }
      return values;
    }

    const root = namedNode(pathToFileURL(path).href);
    for (const entryList of objects(root, mf + 'entries')) {
      for (const entry of list(entryList)) {
        const types = objects(entry, rdf + 'type').map(({ value }) => value);
        const positive = types.includes(mf + 'PositiveSyntaxTest11');
        const negative = types.includes(mf + 'NegativeSyntaxTest11');
        if (positive || negative) {
          if ((positive && negative) || syntax.has(entry.value)) throw new Error(`Invalid syntax case: ${entry.value}`);
          syntax.set(entry.value, {
            id: entry.value,
            queryPath: resolveFixture(one(entry, mf + 'action')),
            expectedValidity: positive,
          });
          continue;
        }
        if (!types.includes(mf + 'QueryEvaluationTest')) continue;
        if (cases.has(entry.value)) throw new Error(`Duplicate query case: ${entry.value}`);
        const action = one(entry, mf + 'action');
        cases.set(entry.value, {
          id: entry.value,
          manifestPath: path,
          queryPath: resolveFixture(one(action, qt + 'query')),
          expectedPath: resolveFixture(one(entry, mf + 'result')),
          defaultGraphPaths: objects(action, qt + 'data').map(resolveFixture),
          namedGraphs: objects(action, qt + 'graphData').map((data) => data.termType === 'NamedNode'
            ? { name: data.value, dataPath: resolveFixture(data) }
            : { name: one(data, 'http://www.w3.org/2000/01/rdf-schema#label').value, dataPath: resolveFixture(one(data, qt + 'graph')) }),
        });
      }
    }
    for (const include of objects(root, mf + 'include')) {
      for (const item of list(include)) load(resolveFixture(item));
    }
  }

  load(manifestPath);
  if (cases.size === 0) throw new Error(`No query evaluation cases in ${manifestPath}`);
  return { evaluations: [...cases.values()], syntax: [...syntax.values()] };
}
