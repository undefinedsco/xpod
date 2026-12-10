import { DataFactory, Writer } from 'n3';
import jsonld from 'jsonld';
import type { Quad, Term } from '@rdfjs/types';

type SerializedTerm = { termType: string; value: string; language?: string; datatype?: string };
export type SerializedBinding = Record<string, SerializedTerm>;

export function serializePodBindings(bindings: unknown[]): SerializedBinding[] {
  return bindings.map((binding: any) => {
    const row: SerializedBinding = {};
    binding.forEach((term: any, key: any) => {
      row[key.value ?? key] = { termType: term.termType, value: term.value,
        ...(term.termType === 'Literal' ? { language: term.language, datatype: term.datatype.value } : {}) };
    });
    return row;
  });
}

/** Preserve duplicate solutions and cross-row blank-node identity, modulo labels. */
export async function canonicalPodBindings(rows: SerializedBinding[]): Promise<string> {
  const hasBlank = rows.some(row => Object.values(row).some(term => term.termType === 'BlankNode'));
  if (!hasBlank) return JSON.stringify(rows.map(row => JSON.stringify(Object.fromEntries(
    Object.entries(row).sort(([a], [b]) => a.localeCompare(b)),
  ))).sort());
  const quads: Quad[] = [];
  const blankNodes = new Map<string, Term>();
  for (const [index, row] of rows.entries()) {
    const solution = DataFactory.blankNode(`solution${index}`);
    quads.push(DataFactory.quad(solution, DataFactory.namedNode('urn:xpod:solution'), DataFactory.literal('row')));
    for (const [name, raw] of Object.entries(row)) {
      let value: Term;
      if (raw.termType === 'BlankNode') {
        value = blankNodes.get(raw.value) ?? DataFactory.blankNode(`value${blankNodes.size}`);
        blankNodes.set(raw.value, value);
      } else if (raw.termType === 'NamedNode') value = DataFactory.namedNode(raw.value);
      else if (raw.termType === 'Literal') value = DataFactory.literal(raw.value,
        raw.language || (raw.datatype ? DataFactory.namedNode(raw.datatype) : undefined));
      else throw new TypeError('Unexpected binding term in corpus');
      quads.push(DataFactory.quad(solution, DataFactory.namedNode(`urn:xpod:binding:${encodeURIComponent(name)}`), value as Quad['object']));
    }
  }
  return await jsonld.canonize(new Writer({ format: 'N-Quads' }).quadsToString(quads) as unknown as Parameters<typeof jsonld.canonize>[0], {
    algorithm: 'URDNA2015', inputFormat: 'application/n-quads', format: 'application/n-quads',
  }) as string;
}
