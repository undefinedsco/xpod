import type { Term } from '@rdfjs/types';
import type { Store } from 'n3';
import type { Algebra } from 'sparqlalgebrajs';

export type SparqlBinding = Map<string, Term>;
const slots = ['subject', 'predicate', 'object', 'graph'] as const;
function key(term: Term): string | undefined {
  return term.termType === 'Variable' ? `?${term.value}` : term.termType === 'BlankNode' ? `_:${term.value}` : undefined;
}

/** Join a default-graph BGP without mutating its source dataset. */
export function matchSparqlBgp(store: Store, patterns: readonly Algebra.Pattern[]): SparqlBinding[] {
  let solutions: SparqlBinding[] = [new Map()];
  for (const pattern of patterns) {
    const joined: SparqlBinding[] = [];
    for (const binding of solutions) {
      const terms = slots.map(slot => {
        const name = key(pattern[slot]);
        return name === undefined ? pattern[slot] : binding.get(name) ?? null;
      });
      const matches = store.getQuads(terms[0] as any, terms[1] as any, terms[2] as any, terms[3] as any);
      for (const quad of matches) {
        // A variable graph in algebra denotes GRAPH ?g, whose domain excludes the default graph.
        if (pattern.graph.termType === 'Variable' && quad.graph.termType === 'DefaultGraph') continue;
        const next = new Map(binding);
        let compatible = true;
        for (const slot of slots) {
          const name = key(pattern[slot]);
          if (name === undefined) continue;
          const bound = next.get(name);
          if (bound && !bound.equals(quad[slot])) { compatible = false; break; }
          next.set(name, quad[slot]);
        }
        if (compatible) joined.push(next);
      }
    }
    solutions = joined;
  }
  return solutions;
}
