import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Quad, Term, Variable } from '@rdfjs/types';
import { DataFactory } from 'n3';
import { RdfQuadIndex } from '../storage/rdf/RdfQuadIndex';
import { Rdf3xIndex } from '../storage/rdf/Rdf3xIndex';
import { RdfQueryExecutor } from '../storage/rdf/RdfQueryExecutor';
import { RdfSparqlAdapter } from '../storage/rdf/RdfSparqlAdapter';
import { RdfSparqlBindings } from '../storage/rdf/RdfSparqlBindings';
import type { PodSparqlBinding } from './types';

/** Evaluate an already-authorized client dataset; server ACL scoping does not apply. */
export async function evaluatePodDocuments(
  query: string, documents: readonly Quad[][], expected: 'SELECT' | 'ASK', signal?: AbortSignal,
): Promise<PodSparqlBinding[] | boolean> {
  signal?.throwIfAborted();
  const compiled = new RdfSparqlAdapter().compileClientDataset(query, 'https://pod.invalid/');
  if (compiled.queryType !== expected) throw new TypeError(`Expected ${expected} query`);
  // Both indexes must share a database: separate :memory: connections cannot do so.
  const root = await mkdtemp(path.join(tmpdir(), 'xpod-pod-sparql-'));
  const index = new RdfQuadIndex({ path: path.join(root, 'rdf.sqlite') });
  const rdf3x = new Rdf3xIndex({ path: path.join(root, 'rdf.sqlite') });
  try {
    index.open();
    for (const document of documents) {
      signal?.throwIfAborted();
      index.multiPut(document);
    }
    rdf3x.open();
    rdf3x.rebuildFromCurrentQuads();
    const result = new RdfQueryExecutor(index, undefined, undefined, rdf3x).query(compiled.query);
    signal?.throwIfAborted();
    if (expected === 'ASK') return result.bindings.length > 0;
    return result.bindings.map((row) => {
      const entries: [Variable, Term][] = [];
      for (const name of compiled.variables) {
        const term = row[name];
        if (term) entries.push([DataFactory.variable(name), term]);
      }
      return new RdfSparqlBindings(entries);
    });
  } finally {
    try { rdf3x.close(); } finally {
      try { index.close(); } finally { await rm(root, { recursive: true, force: true }); }
    }
  }
}
