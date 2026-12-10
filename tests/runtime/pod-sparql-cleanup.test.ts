import { readdir } from 'node:fs/promises';
import { Parser } from 'n3';
import { expect, it, vi } from 'vitest';
import { evaluatePodDocuments } from '../../src/pod-sparql/evaluate';
import { RdfQueryExecutor } from '../../src/storage/rdf/RdfQueryExecutor';
import { usePodSparqlTestTemp } from '../helpers/podSparqlTemp';

it('removes the shared SQLite database after evaluator failure', async () => {
  const query = vi.spyOn(RdfQueryExecutor.prototype, 'query').mockImplementationOnce(() => { throw new Error('evaluation failed'); });
  try {
    await expect(evaluatePodDocuments('SELECT ?s WHERE { ?s ?p ?o }', [new Parser().parse('<https://ex/s> <https://ex/p> 1 .')], 'SELECT')).rejects.toThrow('evaluation failed');
    expect(await readdir(process.env.TMPDIR!)).toEqual([]);
  } finally { query.mockRestore(); }
});
it('removes the shared SQLite database after successful evaluation', async () => {
  expect(await evaluatePodDocuments('ASK { ?s ?p ?o }', [], 'ASK')).toBe(false);
  expect(await readdir(process.env.TMPDIR!)).toEqual([]);
});
usePodSparqlTestTemp();
