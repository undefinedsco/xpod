import type { SolidDatabase } from '@undefineds.co/drizzle-solid';
import {
  aiConnectionModelSelectionEntryResource as entryTable,
  aiConnectionModelSelectionResource as selectionTable,
  aiModelResource,
  credentialDescriptor,
  credentialResource,
} from '@undefineds.co/models';
import { Parser, Writer } from 'n3';
import { ormInsertQuads } from './orm-insert-quads';

type SelectionDatabase = Pick<SolidDatabase, 'select'>;

async function referenceKey(reference: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(reference));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

async function selectionId(connectionRef: string): Promise<string> {
  return selectionTable.buildId({ id: await referenceKey(connectionRef) });
}

function isModelRef(podUrl: string, ref: string): boolean {
  const root = podUrl.endsWith('/') ? podUrl : `${podUrl}/`;
  const base = root + aiModelResource.getResourcePath().replace(/^\/+/, '');
  if (!ref.startsWith(base) || !ref.includes('#') || /[\s<>"{}|^`\\]/u.test(ref)) return false;
  const url = new URL(ref);
  return url.href === ref && Boolean(url.hash) && !url.search
    && aiModelResource.buildIri(podUrl, { id: ref.slice(base.length) }) === ref;
}

function isConnectionRef(podUrl: string, ref: string): boolean {
  if (!/^(?:https?:\/\/|urn:)[^\s<>"{}|^`\\]+$/u.test(ref)) return false;
  if (ref.startsWith('urn:')) return /^urn:xpod:execution-host-connection:[a-f0-9]{64}$/u.test(ref);
  const root = podUrl.endsWith('/') ? podUrl : `${podUrl}/`;
  const document = new URL(credentialDescriptor.storage.base.replace(/^\/+/, ''), root).href;
  const url = new URL(ref);
  if (url.href !== ref || !url.hash || url.search || !ref.startsWith(`${document}#`)) return false;
  const id = credentialResource.buildId({ id: ref.slice(document.length + 1) });
  return credentialResource.buildIri(podUrl, { id }) === ref;
}

function exactSubject(row: Record<string, unknown>, defaultSubject: string): string {
  return ['@id', 'subject', 'uri']
    .map(key => row[key])
    .find((value): value is string => typeof value === 'string') ?? defaultSubject;
}

/** The caller authenticates the Pod and matches keys against its verified connection identity. */
export async function listPodConnectionModelSelections(
  database: SelectionDatabase,
  podUrl: string,
): Promise<ReadonlyMap<string, readonly string[]>> {
  const markers = await database.select().from(selectionTable).execute();
  const selected = new Map<string, string[]>();
  const connectionByDocument = new Map<string, string>();
  for (const marker of markers) {
    const { id, connectionRef } = marker;
    if (typeof id !== 'string' || typeof connectionRef !== 'string' || !isConnectionRef(podUrl, connectionRef)) continue;
    const document = selectionTable.buildIri(podUrl, { id: await selectionId(connectionRef) });
    if (exactSubject(marker, selectionTable.buildIri(podUrl, { id })) !== document) continue;
    selected.set(connectionRef, []);
    connectionByDocument.set(document, connectionRef);
  }
  if (selected.size === 0) return selected;
  const entries = await database.select().from(entryTable).execute();
  for (const entry of entries) {
    const { id, selectionRef, modelRef } = entry;
    if (typeof id !== 'string' || typeof selectionRef !== 'string' || typeof modelRef !== 'string') continue;
    const connection = connectionByDocument.get(selectionRef);
    if (!connection || !isModelRef(podUrl, modelRef)) continue;
    const subject = exactSubject(entry, entryTable.buildIri(podUrl, { id }));
    const fragment = subject.startsWith(`${selectionRef}#`) ? subject.slice(selectionRef.length + 1) : '';
    if (!fragment || fragment.includes('#')) continue;
    const models = selected.get(connection)!;
    if (!models.includes(modelRef)) models.push(modelRef);
  }
  return selected;
}

/**
 * Replace the links in the connection's dedicated document with one conditional
 * write. See docs/issues/2026-11-28-drizzle-solid-atomic-connection-selection.md.
 */
export async function savePodConnectionModelSelection(input: {
  database: Pick<SolidDatabase, 'init' | 'insert'>;
  fetch: typeof fetch;
  podUrl: string;
  connectionRef: string;
  modelRefs: readonly string[];
}): Promise<void> {
  const { connectionRef, database, podUrl } = input;
  if (!isConnectionRef(podUrl, connectionRef)) {
    throw new Error('invalid_model_selection_connection');
  }
  const modelRefs = [...new Set(input.modelRefs)];
  if (!modelRefs.every(ref => isModelRef(podUrl, ref))) throw new Error('invalid_model_selection_resource');

  await database.init?.(selectionTable);
  await database.init?.(entryTable);
  const id = await selectionId(connectionRef);
  const document = selectionTable.buildIri(podUrl, { id });
  const marker = ormInsertQuads(
    database.insert(selectionTable).values({ id, connectionRef }).toSPARQL().query,
    document,
    subject => subject.value === document,
  );
  const entryRows = await Promise.all(modelRefs.map(async modelRef => ({
    id: entryTable.buildId({ id: await referenceKey(modelRef), selectionRef: document }),
    selectionRef: document,
    modelRef,
  })));
  const entries = entryRows.length === 0 ? [] : ormInsertQuads(
    database.insert(entryTable).values(entryRows).toSPARQL().query,
    document,
    subject => subject.termType === 'NamedNode' && subject.value.startsWith(`${document}#`),
  );

  for (let attempt = 0; attempt < 8; ++attempt) {
    const current = await input.fetch(document, {
      headers: { accept: 'text/turtle' },
      cache: 'no-store',
      redirect: 'error',
    });
    const missing = current.status === 404;
    const etag = current.headers.get('etag');
    const currentBody = await current.text();
    if (!missing && (!current.ok || !etag || !/^"[^"\r\n]+"$/u.test(etag))) {
      throw new Error(`model_selection_read_failed:${current.status}`);
    }
    if (!missing && !current.headers.get('content-type')?.toLowerCase().includes('text/turtle')) {
      throw new Error('model_selection_invalid_document');
    }
    const existing = missing ? [] : new Parser({ baseIRI: document }).parse(currentBody);
    const connectionPredicate = selectionTable.connectionRef.options.predicate;
    const selectionPredicate = entryTable.selectionRef.options.predicate;
    if (!missing) {
      const bindings = existing.filter(quad => quad.subject.value === document && quad.predicate.value === connectionPredicate);
      if (bindings.length !== 1 || bindings[0].object.termType !== 'NamedNode' || bindings[0].object.value !== connectionRef) {
        throw new Error('invalid_model_selection_connection');
      }
    }
    const ownedEntries = new Set(existing.filter(quad => quad.subject.termType === 'NamedNode'
      && quad.subject.value.startsWith(`${document}#`)
      && quad.predicate.value === selectionPredicate && quad.object.termType === 'NamedNode'
      && quad.object.value === document).map(quad => quad.subject.value));
    const replacedPredicates = new Set([selectionPredicate, entryTable.modelRef.options.predicate]);
    const rdfType = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
    // Preserve other applications' predicates and subjects in the same RDF document.
    const preserved = existing.filter(quad =>
      !marker.some(fact => fact.equals(quad))
      && !(ownedEntries.has(quad.subject.value) && (
        replacedPredicates.has(quad.predicate.value)
        || (quad.predicate.value === rdfType && quad.object.value === entryTable.getType())
      )));
    const body = new Writer({ format: 'text/turtle' }).quadsToString([...preserved, ...marker, ...entries]);
    const saved = await input.fetch(document, {
      method: 'PUT',
      headers: {
        'content-type': 'text/turtle',
        ...(missing ? { 'if-none-match': '*' } : { 'if-match': etag! }),
      },
      body,
      redirect: 'error',
    });
    await saved.arrayBuffer();
    if (saved.status === 412) continue;
    if (!saved.ok) throw new Error(`model_selection_persist_failed:${saved.status}`);
    return;
  }
  throw new Error('model_selection_conflict');
}
