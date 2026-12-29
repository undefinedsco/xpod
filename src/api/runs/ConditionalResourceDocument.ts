import { DataFactory, Parser as TurtleParser, Store, Writer } from 'n3';
import type { Quad, Term } from '@rdfjs/types';
import { ormInsertQuads } from '../../shared/orm-insert-quads';

interface ConditionalInlineUpdate { column: string; key: string; value: unknown }

interface ResourceUpdate<T> {
  result: T;
  values?: Record<string, unknown>;
  inline?: ConditionalInlineUpdate | readonly ConditionalInlineUpdate[];
  explicitColumnsOnly?: boolean;
}

interface ResourceColumn {
  dataType: string;
  options: { predicate?: string };
}

/** Temporary exact-write adapter; see docs/issues/2026-10-02-approval-conditional-update.md. */
export async function updateConditionalResource<T>(input: {
  iri: string;
  fetch: typeof fetch;
  columns: Record<string, ResourceColumn>;
  allowCreate?: boolean;
  explicitColumnsOnly?: boolean;
  resourceName?: 'Run' | 'Credential' | 'Thread' | 'Task' | 'Delivery' | 'Evidence';
  serialize(values: Record<string, unknown>): string;
  update(
    quads: Quad[],
    readInline: (column: string, key: string) => string | undefined,
    matches: (values: Record<string, unknown>) => boolean,
  ): ResourceUpdate<T> | Promise<ResourceUpdate<T>>;
}): Promise<T> {
  const name = input.resourceName ?? 'Run';
  const url = new URL(input.iri);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error(`${name} resource must be an HTTP(S) IRI`);
  url.hash = '';
  const documentUrl = url.href;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const response = await input.fetch(documentUrl, {
      headers: { accept: 'text/turtle' }, cache: 'no-store', redirect: 'error',
    });
    const missing = input.allowCreate === true && response.status === 404;
    if (!response.ok && !missing) throw new Error(`${name} document read failed: HTTP ${response.status}`);
    const etag = response.headers.get('etag');
    const text = await response.text();
    if (!missing && (!etag || !/^"[^"\r\n]+"$/.test(etag))) throw new Error(`${name} updates require a strong document ETag`);
    if (!missing && !response.headers.get('content-type')?.toLowerCase().includes('text/turtle')) throw new Error(`${name} updates require a Turtle document`);
    const quads = missing ? [] : new TurtleParser({ baseIRI: documentUrl }).parse(text);
    const inlineSlot = (column: string, key: string, value: unknown, writing: boolean, existing: Quad[] = quads) => {
      const predicate = input.columns[column]?.options.predicate;
      if (!predicate || input.columns[column].dataType !== 'object') throw new Error('Expected an inline object column');
      return resolveInlineSlot({ parentIri: input.iri, predicate, existing, writing,
        serialized: insertQuads(input.serialize({ [column]: { [key]: value } }), documentUrl, input.iri) });
    };
    const matches = (values: Record<string, unknown>): boolean => {
      const expected = insertQuads(input.serialize(values), documentUrl, input.iri);
      return Object.keys(values).every(key => {
        const predicate = input.columns[key]?.options.predicate;
        const filter = (quad: Quad) => quad.subject.value === input.iri && quad.predicate.value === predicate;
        const current = quads.filter(filter);
        const written = expected.filter(filter);
        return current.length === written.length && written.every(value => current.some(other => other.equals(value)));
      });
    };
    const update = await input.update(quads, (column, key) => inlineSlot(column, key, true, false)?.current?.object.value, matches);
    const inlineEdits = !update.inline ? [] : 'column' in update.inline ? [update.inline] : update.inline;
    if (!update.values && inlineEdits.length === 0) return update.result;
    const values = update.values ?? {};
    if (inlineEdits.some(edit => Object.prototype.hasOwnProperty.call(values, edit.column))) {
      throw new Error('Cannot replace and patch the same inline object');
    }
    const changedPredicates = new Set(Object.keys(values).map(key => input.columns[key]?.options.predicate).filter(Boolean));
    const serialized = update.values ? insertQuads(input.serialize(values), documentUrl, input.iri) : [];
    // An INSERT serializer can synthesize defaults, including a new createdAt.
    // Include inline descendants only of columns the caller is replacing.
    const explicitColumnsOnly = update.explicitColumnsOnly ?? input.explicitColumnsOnly;
    const inlinePredicates = new Set(Object.keys(values)
      .filter(key => ['object', 'json', 'array'].includes(input.columns[key]?.dataType))
      .map(key => input.columns[key]?.options.predicate).filter(Boolean));
    const keyOf = (term: Term) => `${term.termType}:${term.value}`;
    const isOwned = (term: Term) => term.termType === 'BlankNode'
      || (term.termType === 'NamedNode' && term.value.startsWith(`${input.iri}/`));
    const ownedInlineSubjects = (source: Quad[]): Set<string> => {
      const subjects = new Set<string>();
      for (const quad of source) {
        if (quad.subject.value === input.iri && inlinePredicates.has(quad.predicate.value) && isOwned(quad.object)) {
          subjects.add(keyOf(quad.object));
        }
      }
      let size = -1;
      while (size !== subjects.size) {
        size = subjects.size;
        for (const quad of source) {
          if (subjects.has(keyOf(quad.subject)) && isOwned(quad.object)) subjects.add(keyOf(quad.object));
        }
      }
      return subjects;
    };
    const serializedInline = explicitColumnsOnly ? ownedInlineSubjects(serialized) : undefined;
    const inserted = serializedInline
      ? serialized.filter(quad => (quad.subject.value === input.iri && changedPredicates.has(quad.predicate.value))
        || serializedInline.has(keyOf(quad.subject)))
      : serialized;
    const owned = ownedInlineSubjects(quads);
    const preserved = quads.filter(quad => !owned.has(keyOf(quad.subject))
      && !(quad.subject.value === input.iri && changedPredicates.has(quad.predicate.value)));
    for (const { column, key, value } of inlineEdits) {
      // A previous edit can create the inline child during this same write.
      const slot = inlineSlot(column, key, value, true, [...preserved, ...inserted]);
      if (!slot) throw new Error('Unable to write inline metadata');
      if (slot.current) {
        const index = preserved.findIndex(quad => quad === slot.current);
        if (index < 0) throw new Error('Inline metadata patch overlaps the document replacement');
        preserved.splice(index, 1);
      }
      if (slot.parent) inserted.push(slot.parent);
      inserted.push(slot.replacement);
    }
    const store = new Store([...preserved, ...inserted]);
    const body = await new Promise<string>((resolve, reject) => {
      const writer = new Writer({ format: 'Turtle' });
      writer.addQuads(store.getQuads(null, null, null, null));
      writer.end((error, output) => error ? reject(error) : resolve(output));
    });
    const result = await input.fetch(documentUrl, {
      method: 'PUT',
      headers: missing
        ? { 'content-type': 'text/turtle', 'if-none-match': '*' }
        : { 'content-type': 'text/turtle', 'if-match': etag! },
      body, redirect: 'error',
    });
    await result.arrayBuffer();
    if (result.status === 412) continue; // Re-read and recompute; never replay stale state.
    if (!result.ok) throw new Error(`${name} document update failed: HTTP ${result.status}`);
    return update.result;
  }
  throw new Error(`${name} document changed repeatedly during conditional update`);
}

/**
 * Discover the property predicate and the default inline child from the ORM's
 * own serialization. Preserve the existing child and its other RDF facts.
 */
function resolveInlineSlot(input: { parentIri: string; predicate: string; existing: Quad[]; serialized: Quad[]; writing: boolean }) {
  const belongsToParent = (quad: Quad): boolean => quad.subject.termType === 'NamedNode'
    && quad.subject.value === input.parentIri && quad.predicate.value === input.predicate;
  const [generatedParent, ...extra] = input.serialized.filter(belongsToParent);
  if (!generatedParent || extra.length || generatedParent.object.termType !== 'NamedNode') {
    throw new Error('Unexpected ORM inline object serialization');
  }
  const generatedEntries = input.serialized.filter(quad => quad.subject.equals(generatedParent.object));
  if (generatedEntries.length !== 1 || generatedEntries[0].object.termType !== 'Literal') {
    throw new Error('Expected a single inline metadata literal');
  }
  const [entry] = generatedEntries;
  const parents = input.existing.filter(belongsToParent);
  if (parents.length > 1) {
    if (!input.writing) return undefined;
    throw new Error('Ambiguous inline metadata object');
  }
  const child = parents[0]?.object ?? generatedParent.object;
  if (!(child.termType === 'BlankNode' || (child.termType === 'NamedNode' && child.value.startsWith(`${input.parentIri}/`)))) {
    if (!input.writing) return undefined;
    throw new Error('Inline metadata is not owned by the resource');
  }
  if (input.writing && input.existing.some(quad => quad.object.equals(child) && !belongsToParent(quad))) {
    throw new Error('Inline metadata is shared by multiple resources');
  }
  const existingEntries = input.existing.filter(quad => quad.subject.equals(child) && quad.predicate.equals(entry.predicate));
  if (existingEntries.length > 1 || existingEntries.some(quad => quad.object.termType !== 'Literal')) {
    throw new Error('Ambiguous inline metadata property');
  }
  return {
    current: existingEntries[0],
    parent: parents.length === 0 ? generatedParent : undefined,
    replacement: DataFactory.quad(child, entry.predicate, entry.object),
  };
}

export function resourceLiteral(quads: Quad[], iri: string, predicate: string): string | undefined {
  const values = quads.filter(quad => quad.subject.termType === 'NamedNode' && quad.subject.value === iri && quad.predicate.value === predicate);
  if (values.length > 1 || values.some(quad => quad.object.termType !== 'Literal')) throw new Error('Ambiguous Run lifecycle state');
  return values[0]?.object.value;
}

function insertQuads(query: string, documentUrl: string, iri: string): Quad[] {
  return ormInsertQuads(query, documentUrl, subject => subject.termType === 'BlankNode'
    || (subject.termType === 'NamedNode' && (subject.value === iri || subject.value.startsWith(`${iri}/`))));
}
