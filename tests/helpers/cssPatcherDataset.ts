import { DataFactory, Writer } from 'n3';
import type { Quad, Term } from '@rdfjs/types';

/** Canonicalization can encode CSS's unusual raw term positions without losing their identity. */
export function cssPatcherDataset(quads: Quad[]): string {
  const encoded = (term: Term): Quad['subject'] => DataFactory.namedNode(`urn:xpod:css-raw-term:${encodeURIComponent(JSON.stringify({
    termType: term.termType, value: term.value,
    ...(term.termType === 'Literal' ? { language: term.language, datatype: term.datatype.value } : {}),
  }))}`);
  return new Writer({ format: 'N-Quads' }).quadsToString(quads.map(quad => DataFactory.quad(
    ['NamedNode', 'BlankNode'].includes(quad.subject.termType) ? quad.subject : encoded(quad.subject),
    quad.predicate.termType === 'NamedNode' ? quad.predicate : encoded(quad.predicate) as Quad['predicate'],
    quad.object, quad.graph,
  )));
}
