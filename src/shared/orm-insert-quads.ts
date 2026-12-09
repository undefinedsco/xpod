import type { Quad } from '@rdfjs/types';
import { DataFactory } from 'n3';
import { Parser } from 'sparqljs';

/** Materialize one ORM INSERT DATA document for a conditional Solid write. */
export function ormInsertQuads(
  query: string,
  document: string,
  ownsSubject: (subject: Quad['subject']) => boolean,
): Quad[] {
  const parsed = new Parser().parse(query);
  if (parsed.type !== 'update') throw new Error('Expected ORM INSERT serialization');
  const quads: Quad[] = [];
  for (const update of parsed.updates) {
    if (!('updateType' in update) || update.updateType !== 'insert') {
      throw new Error('Expected ORM INSERT DATA serialization');
    }
    for (const graph of update.insert) {
      if (graph.type !== 'graph' || graph.name.termType !== 'NamedNode' || graph.name.value !== document) {
        throw new Error('ORM serialization escaped the document');
      }
      for (const triple of graph.triples) {
        if (triple.subject.termType === 'Variable' || !ownsSubject(triple.subject)) {
          throw new Error('ORM serialization escaped the resource');
        }
        if (!('termType' in triple.predicate) || triple.predicate.termType !== 'NamedNode'
          || triple.object.termType === 'Variable') {
          throw new Error('Expected concrete RDF triples');
        }
        quads.push(DataFactory.quad(triple.subject, triple.predicate, triple.object));
      }
    }
  }
  return quads;
}
