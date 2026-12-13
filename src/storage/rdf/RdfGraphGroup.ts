import type { NamedNode } from '@rdfjs/types';
import { applyRdfAccessScope, rdfReadGraphAllowed } from './RdfAccessScope';
import type { RdfBindingRow, RdfGraphGroup, RdfQuery, RdfQueryPattern, RdfQueryVariable } from './types';

export const GRAPH_CATALOG_VARIABLE = '__rdf_graph_catalog#';
export const ACTIVE_GRAPH: RdfQueryVariable = { variable: '__rdf_active_graph#' };

export function graphGroupCandidates(group: RdfGraphGroup, rows: RdfBindingRow[]): NamedNode[] {
  return rows.flatMap((row) => {
    const graph = row[GRAPH_CATALOG_VARIABLE];
    return graph?.termType === 'NamedNode' && (!group.scope || rdfReadGraphAllowed(graph.value, group.scope)) ? [graph] : [];
  });
}

export function compileGraphGroupBody(group: RdfGraphGroup, graph: NamedNode): RdfQuery {
  const query = bindActiveGraph(group.body, graph);
  return group.scope ? applyRdfAccessScope(query, group.scope) : query;
}

function bindActiveGraph(query: RdfQuery, graph: NamedNode): RdfQuery {
  const pattern = (item: RdfQueryPattern): RdfQueryPattern =>
    item.graph && 'variable' in item.graph && item.graph.variable === ACTIVE_GRAPH.variable
      ? { ...item, graph, exactGraph: true } : item;
  const group = <T extends Pick<RdfQuery, 'patterns' | 'unions' | 'optional' | 'minus' | 'exists'>>(node: T): T => ({
    ...node,
    patterns: node.patterns.map(pattern),
    unions: node.unions?.map((union) => ({
      ...union,
      branches: union.branches.map((branch) => ({
        ...group(branch),
        // A nested GRAPH group selects its own active graph.
        subquery: branch.subquery && bindActiveGraph(branch.subquery, graph),
      })),
    })),
    optional: node.optional?.map((optional) => Array.isArray(optional) ? optional.map(pattern) : group(optional)),
    minus: node.minus?.map(group),
    exists: node.exists?.map(group),
  });
  return group(query);
}
