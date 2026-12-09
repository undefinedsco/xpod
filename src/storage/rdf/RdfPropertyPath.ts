import { termToId } from 'n3';
import type { Quad, Term } from '@rdfjs/types';
import { rdfReadGraphAllowed } from './RdfAccessScope';
import type { RdfBindingRow, RdfPropertyPath, RdfQuery, RdfQueryPattern, RdfQueryTermPattern } from './types';

interface ActiveGraph {
  name?: Term;
  nodes: Map<string, Term>;
  outgoing: Map<string, Quad[]>;
  incoming: Map<string, Quad[]>;
}

export function queryHasPropertyPath(query: Pick<RdfQuery, 'patterns' | 'unions' | 'minus' | 'exists' | 'optional'>): boolean {
  return query.patterns.some((pattern) => Boolean(pattern.path))
    || Boolean(query.unions?.some((group) => group.branches.some((branch) =>
      queryHasPropertyPath(branch.graphGroup?.body ?? branch.subquery ?? branch))))
    || Boolean(query.minus?.some(queryHasPropertyPath))
    || Boolean(query.exists?.some(queryHasPropertyPath))
    || Boolean(query.optional?.some((group) => queryHasPropertyPath(Array.isArray(group) ? { patterns: group } : group)));
}

function id(term: Term): string {
  return termToId(term as Parameters<typeof termToId>[0]);
}

function graphIndex(name?: Term): ActiveGraph {
  return { name, nodes: new Map(), outgoing: new Map(), incoming: new Map() };
}

function addEdge(graph: ActiveGraph, edge: Quad): void {
  const subject = id(edge.subject);
  const object = id(edge.object);
  graph.nodes.set(subject, edge.subject);
  graph.nodes.set(object, edge.object);
  const outgoing = graph.outgoing.get(subject) ?? [];
  outgoing.push(edge);
  graph.outgoing.set(subject, outgoing);
  const incoming = graph.incoming.get(object) ?? [];
  incoming.push(edge);
  graph.incoming.set(object, incoming);
}

function isVariable(term?: RdfQueryTermPattern): term is { variable: string } {
  return Boolean(term && 'variable' in term);
}

function isTerm(term?: RdfQueryTermPattern): term is Term {
  return Boolean(term && 'termType' in term);
}

/**
 * Evaluate a path against facts already scoped by the storage engine.
 * A GRAPH variable partitions edges by named graph. A default dataset joins
 * all of its admitted triples as a single active graph.
 */
export function joinPropertyPath(
  input: RdfBindingRow[],
  pattern: RdfQueryPattern,
  edges: Quad[],
  graphVisible: (row: RdfBindingRow) => boolean,
  matches: (row: RdfBindingRow, previous: RdfBindingRow) => boolean,
): RdfBindingRow[] {
  const path = pattern.path;
  if (!path) throw new Error('Expected a property path');
  if (pattern.graph && '$in' in pattern.graph && pattern.graph.$in?.length === 0) return [];
  const graphVariable = isVariable(pattern.graph) ? pattern.graph.variable : undefined;
  const graphs = new Map<string, ActiveGraph>();
  if (graphVariable === undefined && !pattern.pathNamedGraph) {
    graphs.set('', graphIndex());
  }
  for (const edge of edges) {
    if (graphVariable !== undefined && edge.graph.termType !== 'NamedNode') continue;
    if (pattern.pathGraphScope && edge.graph.termType === 'NamedNode'
      && !rdfReadGraphAllowed(edge.graph.value, pattern.pathGraphScope)) continue;
    const key = graphVariable === undefined ? '' : id(edge.graph);
    let graph = graphs.get(key);
    if (!graph) {
      graph = graphIndex(edge.graph);
      graphs.set(key, graph);
    }
    addEdge(graph, edge);
  }

  const output: RdfBindingRow[] = [];
  for (const row of input) {
    const boundGraph = graphVariable === undefined ? undefined : row[graphVariable];
    const candidates = boundGraph ? [graphs.get(id(boundGraph))] : graphs.values();
    for (const graph of candidates) {
      if (!graph) continue;
      const scope = graphVariable !== undefined && graph.name ? { ...row, [graphVariable]: graph.name } : row;
      if (!graphVisible(scope)) continue;
      const subject = endpoint(pattern.subject, scope);
      const object = endpoint(pattern.object, scope);
      // A syntactic constant may match itself even if it is not a node in the
      // graph. A variable supplied by a join still ranges over graph nodes.
      const reverse = !isTerm(pattern.subject) && (isTerm(pattern.object) || !subject && Boolean(object));
      const fixed = reverse ? object : subject;
      const starts = fixed ? [fixed] : graph.nodes.values();
      if (fixed && !isTerm(pattern.subject) && !isTerm(pattern.object) && !graph.nodes.has(id(fixed))) continue;
      for (const start of starts) {
        for (const end of walk(path, graph, start, reverse)) {
          const left = reverse ? end : start;
          const right = reverse ? start : end;
          if ((subject && !subject.equals(left)) || (object && !object.equals(right))) continue;
          const next = { ...scope };
          if (!bind(pattern.subject, left, next) || !bind(pattern.object, right, next)) continue;
          if (matches(next, row)) output.push(next);
        }
      }
    }
  }
  return output;
}

function endpoint(term: RdfQueryTermPattern | undefined, row: RdfBindingRow): Term | undefined {
  if (isVariable(term)) return row[term.variable];
  return isTerm(term) ? term : undefined;
}

function bind(pattern: RdfQueryTermPattern | undefined, term: Term, row: RdfBindingRow): boolean {
  if (!isVariable(pattern)) return true;
  const existing = row[pattern.variable];
  if (existing) return existing.equals(term);
  row[pattern.variable] = term;
  return true;
}

function walk(path: RdfPropertyPath, graph: ActiveGraph, start: Term, reverse: boolean): Term[] {
  switch (path.type) {
    case 'edge': {
      const inverse = Boolean(path.reverse) !== reverse;
      const edges = (inverse ? graph.incoming : graph.outgoing).get(id(start)) ?? [];
      return edges.filter(({ predicate }) => predicate.value === path.predicate)
        .map((edge) => inverse ? edge.subject : edge.object);
    }
    case 'negated': {
      const found = new Map<string, Term>();
      const forward = reverse ? path.reverse : path.forward;
      const backward = reverse ? path.forward : path.reverse;
      if (forward) {
        for (const edge of graph.outgoing.get(id(start)) ?? []) {
          if (!forward.includes(edge.predicate.value)) found.set(id(edge.object), edge.object);
        }
      }
      if (backward) {
        for (const edge of graph.incoming.get(id(start)) ?? []) {
          if (!backward.includes(edge.predicate.value)) found.set(id(edge.subject), edge.subject);
        }
      }
      return [...found.values()];
    }
    case 'alternative':
      return path.items.flatMap((item) => walk(item, graph, start, reverse));
    case 'sequence': {
      const items = reverse ? [...path.items].reverse() : path.items;
      return items.reduce((positions, item) =>
        positions.flatMap((position) => walk(item, graph, position, reverse)), [start]);
    }
    case 'repeat': {
      const visited = new Map<string, Term>();
      if (path.maximum === 1) {
        if (path.minimum === 0) visited.set(id(start), start);
        for (const term of walk(path.item, graph, start, reverse)) visited.set(id(term), term);
        return [...visited.values()];
      }
      const first = path.minimum === 0 ? [start] : walk(path.item, graph, start, reverse);
      for (const term of first) visited.set(id(term), term);
      for (const term of visited.values()) {
        for (const next of walk(path.item, graph, term, reverse)) {
          const key = id(next);
          if (!visited.has(key)) visited.set(key, next);
        }
      }
      return [...visited.values()];
    }
  }
}
