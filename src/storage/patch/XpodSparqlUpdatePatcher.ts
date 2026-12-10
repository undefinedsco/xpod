import type { Quad, Term } from '@rdfjs/types';
import { DataFactory, type Store } from 'n3';
import { Algebra } from 'sparqlalgebrajs';
import { getLoggerFor } from 'global-logger-factory';
import {
  InternalServerError, NotImplementedHttpError, RepresentationPatcher,
  type Representation, type RepresentationPatcherInput, type SparqlUpdatePatch,
} from '@solid/community-server';
import { matchSparqlBgp, type SparqlBinding } from './matchSparqlBgp';

/** Structural adapter for CSS's non-exported RDF dataset representation. */
interface DatasetRepresentation extends Representation {
  data: never;
  dataset: Store;
}

/** CSS-compatible default-graph UPDATE fallback without a general query engine. */
export class XpodSparqlUpdatePatcher extends RepresentationPatcher<DatasetRepresentation> {
  protected readonly logger = getLoggerFor(this);

  public override async canHandle({ patch }: RepresentationPatcherInput<DatasetRepresentation>): Promise<void> {
    if (typeof (patch as SparqlUpdatePatch).algebra !== 'object') {
      throw new NotImplementedHttpError('Only SPARQL update patches are supported');
    }
  }

  public override async handle({ patch, representation }: RepresentationPatcherInput<DatasetRepresentation>): Promise<DatasetRepresentation> {
    if (!representation) throw new InternalServerError('Patcher requires a representation as input.');
    const operation = (patch as SparqlUpdatePatch).algebra;
    if (operation.type === Algebra.types.NOP) return representation;
    // Validate the whole composite before changing any of the caller's dataset.
    this.validateUpdate(operation);
    this.apply(operation, representation.dataset);
    return representation;
  }

  private validateUpdate(operation: Algebra.Update): void {
    if (operation.type === Algebra.types.COMPOSITE_UPDATE) {
      for (const update of (operation as Algebra.CompositeUpdate).updates) this.validateUpdate(update);
      return;
    }
    if (operation.type !== Algebra.types.DELETE_INSERT) {
      this.logger.warn(`Unsupported operation: ${operation.type}`);
      throw new NotImplementedHttpError('Only DELETE/INSERT SPARQL update operations are supported');
    }
    const update = operation as Algebra.DeleteInsert;
    const defaultGraph = DataFactory.defaultGraph();
    if (!(update.delete ?? []).every(pattern => pattern.graph.equals(defaultGraph))
      || !(update.insert ?? []).every(pattern => pattern.graph.equals(defaultGraph))) {
      throw new NotImplementedHttpError('GRAPH statements are not supported');
    }
    if (update.where !== undefined && update.where.type !== Algebra.types.BGP) {
      throw new NotImplementedHttpError('Non-BGP WHERE statements are not supported');
    }
  }

  private apply(operation: Algebra.Update, store: Store): void {
    if (operation.type === Algebra.types.COMPOSITE_UPDATE) {
      for (const update of (operation as Algebra.CompositeUpdate).updates) this.apply(update, store);
      return;
    }
    const update = operation as Algebra.DeleteInsert;
    const bindings = update.where
      ? matchSparqlBgp(store, (update.where as Algebra.Bgp).patterns)
      : [new Map<string, Term>()];
    const deletes: Quad[] = [];
    const inserts: Quad[] = [];
    for (const binding of bindings) {
      const fresh = new Map<string, Term>();
      for (const pattern of update.delete ?? []) {
        const quad = instantiate(pattern, binding, store);
        if (quad) deletes.push(quad);
      }
      for (const pattern of update.insert ?? []) {
        const quad = instantiate(pattern, binding, store, fresh);
        if (quad) inserts.push(quad);
      }
    }
    // Solutions come from the pre-update dataset, with all deletes before inserts.
    store.removeQuads(deletes);
    store.addQuads(inserts);
  }
}

function instantiate(pattern: Algebra.Pattern, binding: SparqlBinding, store: Store, fresh?: Map<string, Term>): Quad | undefined {
  const resolve = (term: Term): Term | undefined => {
    if (term.termType === 'Variable') return binding.get(`?${term.value}`);
    if (term.termType !== 'BlankNode') return term;
    if (!fresh) return binding.get(`_:${term.value}`) ?? term;
    let node = fresh.get(term.value);
    if (!node) { node = store.createBlankNode(); fresh.set(term.value, node); }
    return node;
  };
  const subject = resolve(pattern.subject);
  const predicate = resolve(pattern.predicate);
  const object = resolve(pattern.object);
  const graph = resolve(pattern.graph);
  if (!subject || !predicate || !object || !graph) return undefined;
  // Preserve CSS's raw dataset substitution contract, including unusual bound
  // subject/predicate terms. Validation at the representation boundary remains unchanged.
  return DataFactory.quad(subject as Quad['subject'], predicate as Quad['predicate'], object as Quad['object'], graph as Quad['graph']);
}
