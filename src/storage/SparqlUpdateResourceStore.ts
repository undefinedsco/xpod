import { DataFactory } from 'n3';
import { Generator as SparqlGenerator, Parser as SparqlParser, type GraphQuads, type UpdateOperation, type Update as SparqlUpdate } from 'sparqljs';
import {
  DataAccessorBasedStore,
  type ChangeMap,
  type ResourceIdentifier,
  type Patch,
  NotImplementedHttpError,
  type Conditions,
  NotFoundHttpError,
  RepresentationMetadata,
  AS,
  SOLID_AS,
  BadRequestHttpError,
  ForbiddenHttpError,
  HttpError,
  type DataAccessor,
  type IdentifierStrategy,
  type AuxiliaryStrategy,
  type Representation,
} from '@solid/community-server';
import type { SparqlUpdatePatch } from '@solid/community-server';
import { readableToString } from '@solid/community-server/dist/util/StreamUtil';
import { getLoggerFor } from 'global-logger-factory';
import {
  LocalFirstRdfRepresentationResolver,
  type LocalFirstRdfRepresentationResolverLike,
} from '../solidfs/LocalFirstRdfRepresentationResolver';
import { DisabledSparqlFeatureError, UnsupportedSparqlQueryError } from './rdf/RdfSparqlBoundary';
import { ResourceWriteLock } from './ResourceWriteLock';

const DEFAULT_SPARQL_UPDATE_TIMEOUT_MS = 30_000;
const DEFAULT_PATCH_READ_TIMEOUT_MS = 30_000;

async function readableToStringWithTimeout(
  stream: Parameters<typeof readableToString>[0],
  timeoutMs: number,
): Promise<string> {
  const readPromise = readableToString(stream);
  // Prevent unhandled rejections if the timeout destroys the stream after losing the race.
  readPromise.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      readPromise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          const error = new HttpError(408, 'RequestTimeoutHttpError', `Timed out reading PATCH payload after ${timeoutMs}ms`);
          if ('destroy' in stream && typeof stream.destroy === 'function') {
            stream.destroy(error);
          }
          reject(error);
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

export interface SparqlUpdateResourceStoreOptions {
  accessor: DataAccessor;
  identifierStrategy: IdentifierStrategy;
  auxiliaryStrategy: AuxiliaryStrategy;
  metadataStrategy: AuxiliaryStrategy;
  localFirstRdfRepresentationResolver?: LocalFirstRdfRepresentationResolverLike;
}

/**
 * ResourceStore that short-circuits PATCH into direct SPARQL UPDATE
 * when the underlying DataAccessor supports it.
 */
export class SparqlUpdateResourceStore extends DataAccessorBasedStore {
  private readonly generator = new SparqlGenerator();
  private readonly localFirstRdfRepresentationResolver: LocalFirstRdfRepresentationResolverLike;
  private readonly metadataAuxiliaryStrategy: AuxiliaryStrategy;
  private readonly writeLock = new ResourceWriteLock();
  protected override readonly logger = getLoggerFor(this);

  public constructor(options: SparqlUpdateResourceStoreOptions) {
    super(options.accessor, options.identifierStrategy, options.auxiliaryStrategy, options.metadataStrategy);
    this.metadataAuxiliaryStrategy = options.metadataStrategy;
    this.localFirstRdfRepresentationResolver = options.localFirstRdfRepresentationResolver ??
      new LocalFirstRdfRepresentationResolver({
        accessor: options.accessor,
        metadataStrategy: options.metadataStrategy,
      });
    // Check if identifierStrategy has baseUrl property (SingleRootIdentifierStrategy)
    const strategy = options.identifierStrategy as unknown as { baseUrl?: string };
    this.logger.info(`SparqlUpdateResourceStore initialized with identifierStrategy: ${options.identifierStrategy.constructor.name}, baseUrl: ${strategy.baseUrl ?? 'N/A'}`);
  }

  public override async getRepresentation(identifier: ResourceIdentifier): Promise<Representation> {
    const localRepresentation = await this.localFirstRdfRepresentationResolver.resolve(identifier);
    if (localRepresentation) {
      return localRepresentation;
    }

    return super.getRepresentation(identifier);
  }

  // @ts-expect-error Upstream signature returns never; we return ChangeMap for successful PATCH.
  public override async modifyResource(identifier: ResourceIdentifier, patch: Patch, conditions?: Conditions): Promise<ChangeMap> {
    return this.writeLock.withLock(identifier.path, async () => {
      this.logger.debug(`SparqlUpdateResourceStore.modifyResource called for ${identifier.path}`);
      this.logger.debug(`Patch has algebra: ${typeof (patch as SparqlUpdatePatch).algebra === 'object'}, metadata.contentType: ${patch.metadata?.contentType}`);

      const accessor = (this as unknown as { accessor: unknown }).accessor as unknown;
      if (!this.isSparqlCapable(accessor)) {
        this.logger.debug('Accessor is not SPARQL capable');
        throw new NotImplementedHttpError('SPARQL UPDATE not supported by this accessor');
      }

      // Keep the default condition validation semantics
      if (conditions) {
        let metadata: RepresentationMetadata | undefined;
        try {
          metadata = await accessor.getMetadata(identifier);
        } catch (error: unknown) {
          if (!NotFoundHttpError.isInstance(error)) {
            throw error;
          }
        }
        this.validateConditions(conditions, metadata);
      }

      if (this.metadataAuxiliaryStrategy.isAuxiliaryIdentifier(identifier)) {
        this.logger.debug(`Metadata PATCH for ${identifier.path} falls back to CSS metadata patcher`);
        throw new NotImplementedHttpError('Metadata resources must be patched by the CSS metadata patcher');
      }

      // Decline per-resource authority gaps before consuming the stream: CSS's
      // patcher needs the original algebra and data, under the same outer lock.
      if (typeof accessor.supportsSparqlUpdate === 'function' && !await accessor.supportsSparqlUpdate(identifier)) {
        throw new NotImplementedHttpError('Direct SPARQL UPDATE not supported for this resource');
      }

      const sparqlUpdate = await this.toSparqlUpdate(patch, identifier);
      if (!sparqlUpdate) {
        this.logger.debug(`toSparqlUpdate returned undefined for ${identifier.path}, falling back to CSS handler`);
        throw new NotImplementedHttpError('Unsupported PATCH payload for SPARQL conversion');
      }

      this.logger.debug(`Applying SPARQL PATCH to ${identifier.path}: ${sparqlUpdate}`);
      try {
        await accessor.executeSparqlUpdate(sparqlUpdate, identifier.path, undefined, {
          timeoutMs: DEFAULT_SPARQL_UPDATE_TIMEOUT_MS,
        });
      } catch (error: unknown) {
        if (error instanceof DisabledSparqlFeatureError) {
          throw new ForbiddenHttpError(error.message, { cause: error });
        }
        if (error instanceof UnsupportedSparqlQueryError) {
          throw new BadRequestHttpError(error.message, { cause: error });
        }
        throw error;
      }

      // PATCH does not affect containment; mark the target resource as updated.
      const changes = new Map() as ChangeMap;
      changes.set(identifier, new RepresentationMetadata(identifier, { [SOLID_AS.activity]: AS.terms.Update }));
      return changes;
    });
  }

  /**
   * 只处理 SPARQL UPDATE (application/sparql-update)。
   * N3 Patch 和其他类型返回 undefined，让 CSS PatchingStore 回退到 get-patch-set 逻辑。
   */
  private async toSparqlUpdate(patch: Patch, identifier: ResourceIdentifier): Promise<string | undefined> {
    // 只处理 SPARQL UPDATE，其他类型（包括 N3 Patch）回退到 CSS 默认处理
    if (!this.isSparqlUpdatePatch(patch)) {
      return undefined;
    }

    const updateText = await readableToStringWithTimeout(patch.data, DEFAULT_PATCH_READ_TIMEOUT_MS);
    return this.normalizeGraphs(updateText, identifier);
  }

  /**
   * Ensure SPARQL UPDATE targets the resource graph (CSS stores documents in named graphs).
   */
  private normalizeGraphs(updateText: string, identifier: ResourceIdentifier): string | undefined {
    const graph = DataFactory.namedNode(identifier.path);
    const identifierStrategy = (this as unknown as { identifierStrategy: { supportsIdentifier: (id: ResourceIdentifier) => boolean }}).identifierStrategy;

    const assertGraphAllowed = (value: unknown): void => {
      if (!value || typeof value !== 'object') {
        return;
      }
      const term = value as { termType?: string; value?: string };
      if (term.termType === 'NamedNode' && term.value && !identifierStrategy.supportsIdentifier({ path: term.value })) {
        throw new BadRequestHttpError(`GRAPH ${term.value} is outside the configured identifier space.`);
      }
    };
    const wrapDefaultGraph = (text: string): string => {
      const insert = /INSERT\s+DATA\s*{\s*([^}]*)}/is;
      const del = /DELETE\s+DATA\s*{\s*([^}]*)}/is;
      const rewrite = (regex: RegExp, label: string, input: string): string =>
        input.replace(regex, (_match, body) => `${label} { GRAPH <${graph.value}> { ${body} } }`);
      let out = text;
      if (insert.test(out)) {
        out = rewrite(insert, 'INSERT DATA', out);
      }
      if (del.test(out)) {
        out = rewrite(del, 'DELETE DATA', out);
      }
      return out;
    };

    const rewriteTriples = (triples?: any[], targetGraph = graph): any[] => {
      if (!triples) return [];
      return triples.map((triple: any): any => ({
        ...triple,
        graph: (!triple.graph || triple.graph.termType === 'DefaultGraph') ? targetGraph : triple.graph,
      }));
    };

    const triplesFromTemplateBlock = (item: any): any[] => {
      if (Array.isArray(item?.triples)) {
        return item.triples;
      }
      if (!Array.isArray(item?.patterns)) {
        return [];
      }
      return item.patterns.flatMap((pattern: any): any[] =>
        pattern?.type === 'bgp' && Array.isArray(pattern.triples) ? pattern.triples : []);
    };

    const rewriteQuadBlocks = (items?: any[]): any[] | undefined => {
      if (!items) return items;
      return items.flatMap((item: any): any[] => {
        if (item?.type === 'graph') {
          assertGraphAllowed(item.name);
          const targetGraph = item.name ?? graph;
          return [{
            ...item,
            name: targetGraph,
            triples: rewriteTriples(triplesFromTemplateBlock(item), targetGraph),
            patterns: undefined,
          }];
        }
        if (item?.type === 'bgp') {
          return [{
            type: 'graph',
            name: graph,
            triples: rewriteTriples(item.triples, graph),
          }];
        }
        return [{
          type: 'graph',
          name: graph,
          triples: rewriteTriples([ item ], graph),
        }];
      });
    };

    // Every triple pattern has to name the document's graph, however deeply it is nested. One left
    // outside matches nothing, so an OPTIONAL silently leaves its variables unbound.
    const rewritePattern = (pattern: any, insideGraph = false): any => {
      const nested = (patterns?: any[]): any[] =>
        (patterns ?? []).map((item: any): any => rewritePattern(item, insideGraph));
      switch (pattern?.type) {
        case 'bgp': {
          const bgp = { ...pattern, triples: rewriteTriples(pattern.triples, graph) };
          return insideGraph ? bgp : { type: 'graph', name: graph, patterns: [ bgp ]};
        }
        case 'graph':
          assertGraphAllowed(pattern.name);
          return {
            ...pattern,
            name: pattern.name ?? graph,
            patterns: (pattern.patterns ?? []).map((item: any): any => rewritePattern(item, true)),
          };
        case 'group':
        case 'optional':
        case 'union':
        case 'minus':
        case 'service':
          return { ...pattern, patterns: nested(pattern.patterns) };
        case 'filter':
          // FILTER only holds triples inside [NOT] EXISTS.
          return [ 'exists', 'notexists' ].includes(pattern.expression?.operator) ?
            { ...pattern, expression: { ...pattern.expression, args: nested(pattern.expression.args) }} :
            pattern;
        default:
          // BIND and VALUES don't contain triples.
          return pattern;
      }
    };

    const rewriteWherePatterns = (patterns?: any[]): any[] =>
      (patterns ?? []).map((pattern: any): any => rewritePattern(pattern));

    const toGraphQuads = (items?: any[]): GraphQuads[] | undefined =>
      rewriteQuadBlocks(items) as GraphQuads[] | undefined;

    try {
      // Relative IRIs belong to the patched document. The engine only knows its container, so a WHERE
      // left relative matches nothing and the update succeeds without changing anything.
      const parsed = new SparqlParser({ baseIRI: identifier.path }).parse(updateText) as unknown as SparqlUpdate;

      // Explicitly reject SPARQL Queries (SELECT, ASK, CONSTRUCT) in PATCH
      if ((parsed as any).type === 'query') {
        this.logger.warn(`Received SPARQL Query in PATCH request for ${identifier.path}. SPARQL PATCH only supports UPDATE operations.`);
        return undefined;
      }

      const collect = (ops: any[], key: 'delete' | 'insert'): any[] =>
        ops.flatMap((op): any[] => {
          const entries = op[key];
          if (!entries) return [];
          if (Array.isArray(entries)) {
            return entries.flatMap((entry: any): any[] => {
              if (entry?.type === 'graph') {
                assertGraphAllowed(entry.name);
                return (entry.triples ?? []).map((triple: any): any => ({
                  ...triple,
                  graph: entry.name ?? graph,
                }));
              }
              return entry.triples ? entry.triples : (entry.quads ?? []);
            });
          }
          return [];
        });
    const deleteTriples = collect(parsed.updates as any[], 'delete');
    const insertTriples = collect(parsed.updates as any[], 'insert');
    const hasVariables = [...deleteTriples, ...insertTriples].some((t: any): boolean =>
      t.subject?.termType === 'Variable' || t.predicate?.termType === 'Variable' || t.object?.termType === 'Variable');

      const simpleOps = parsed.updates.every((op: any): boolean =>
        [ 'delete', 'insert', 'insertdelete', 'deleteinsert' ].includes(op.updateType) &&
        (!op.where || op.where.length === 0) &&
        !hasVariables);

      this.logger.debug(`[normalizeGraphs] simpleOps=${simpleOps}, hasVariables=${hasVariables}, deleteTriples=${deleteTriples.length}, insertTriples=${insertTriples.length}`);
      this.logger.debug(`[normalizeGraphs] updateTypes: ${parsed.updates.map((op: any) => op.updateType).join(', ')}`);

      if (simpleOps && deleteTriples.length + insertTriples.length > 0) {
        const termToString = (term: any): string => {
          if (term.termType === 'NamedNode') {
            return `<${term.value}>`;
          }
          if (term.termType === 'Literal') {
            // Escape special characters in literal values
            const hasQuotes = term.value.includes('"');
            const hasNewlines = term.value.includes('\n') || term.value.includes('\r');

            let escaped: string;
            let useTripleQuotes = false;

            if (hasQuotes || hasNewlines) {
              // Use triple-quoted strings for values with quotes or newlines
              useTripleQuotes = true;
              escaped = term.value;
              // Escape triple-quote sequences
              escaped = escaped.replace(/"""/g, '"\\"\\""');
              // Escape trailing quotes to avoid """content"""" sequences
              if (escaped.endsWith('"')) {
                const match = escaped.match(/"*$/);
                const trailingQuotes = match ? match[0].length : 0;
                if (trailingQuotes > 0) {
                  escaped = escaped.slice(0, -trailingQuotes) + '\\"'.repeat(trailingQuotes);
                }
              }
            } else {
              // Regular escaping for simple strings
              escaped = term.value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
            }

            const quote = useTripleQuotes ? '"""' : '"';

            // Handle language tags and datatypes
            if (term.language) {
              return `${quote}${escaped}${quote}@${term.language}`;
            }
            if (term.datatype && term.datatype.value !== 'http://www.w3.org/2001/XMLSchema#string') {
              return `${quote}${escaped}${quote}^^<${term.datatype.value}>`;
            }
            return `${quote}${escaped}${quote}`;
          }
          if (term.termType === 'BlankNode') {
            return `_:${term.value}`;
          }
          // Fallback for unknown term types
          return `<${term.value}>`;
        };
        const toTripleStr = (triples: any[]): string =>
          triples.map((t): string => `${termToString(t.subject)} ${termToString(t.predicate)} ${termToString(t.object)} .`).join(' ');
        let parts: string[] = [];
        if (deleteTriples.length > 0) {
          parts.push(`DELETE DATA { GRAPH <${graph.value}> { ${toTripleStr(deleteTriples)} } }`);
        }
        if (insertTriples.length > 0) {
          parts.push(`INSERT DATA { GRAPH <${graph.value}> { ${toTripleStr(insertTriples)} } }`);
        }
        const normalizedSimple = parts.join(';\n');
        this.logger.verbose(`Normalized SPARQL UPDATE for ${identifier.path}: ${normalizedSimple}`);
        return normalizedSimple;
      }

      parsed.updates = parsed.updates.map((op: any): UpdateOperation => {
        switch (op.updateType) {
          case 'deletewhere':
            return {
              ...op,
              delete: toGraphQuads(op.delete),
            };
          case 'deleteinsert':
          case 'insertdelete':
            return {
              ...op,
              delete: toGraphQuads(op.delete),
              insert: toGraphQuads(op.insert),
              where: rewriteWherePatterns(op.where),
            };
          case 'delete':
            return {
              ...op,
              delete: toGraphQuads(op.delete),
            };
          case 'insert':
            return {
              ...op,
              insert: toGraphQuads(op.insert),
            };
          default:
            return op;
        }
      });
      const normalized = this.generator.stringify(parsed);
      this.logger.verbose(`Normalized SPARQL UPDATE for ${identifier.path}: ${normalized}`);
      return normalized;
    } catch (error: unknown) {
      if (HttpError.isInstance(error)) {
        throw error;
      }
      this.logger.debug(`Could not parse SPARQL UPDATE for ${identifier.path}; applying default graph text fallback: ${error}`);
      const fallbackResult = wrapDefaultGraph(updateText);
      return fallbackResult;
    }
  }

  private isSparqlUpdatePatch(patch: Patch): patch is SparqlUpdatePatch {
    return typeof (patch as SparqlUpdatePatch).algebra === 'object';
  }

  private isSparqlCapable(accessor: unknown): accessor is {
    executeSparqlUpdate: (
      query: string,
      baseIri?: string,
      accessScope?: unknown,
      options?: { timeoutMs?: number; signal?: AbortSignal },
    ) => Promise<void>;
    supportsSparqlUpdate?: (identifier: ResourceIdentifier) => boolean | Promise<boolean>;
    getMetadata: (identifier: ResourceIdentifier) => Promise<RepresentationMetadata>;
  } {
    return typeof accessor === 'object' &&
      accessor !== null &&
      typeof (accessor as { executeSparqlUpdate?: unknown }).executeSparqlUpdate === 'function' &&
      typeof (accessor as { getMetadata?: unknown }).getMetadata === 'function';
  }

  public override async setRepresentation(identifier: ResourceIdentifier, representation: Representation, conditions?: Conditions): Promise<ChangeMap> {
    return this.writeLock.withLock(identifier.path, () => super.setRepresentation(identifier, representation, conditions));
  }
}
