import { drizzle } from '@undefineds.co/drizzle-solid';
import { taskResource } from '@undefineds.co/models';
import { Parser } from 'n3';
import { expect, it, vi } from 'vitest';
import { updateConditionalResource } from '../../../src/api/runs/ConditionalResourceDocument';

it('initializes both Task binding properties on one inline node in one conditional write', async () => {
  const podUrl = 'https://pod.example/alice/';
  const id = 'index.ttl#task_binding';
  const webId = new URL('profile/card#me', podUrl).href;
  let body = '<#task_binding> <urn:test:unrelated> "keep".';
  let etag = '"before"';
  const fetch = vi.fn(async (_url: RequestInfo | URL, request?: RequestInit) => {
    if (request?.method === 'PUT') {
      expect(new Headers(request.headers).get('if-match')).toBe(etag);
      body = String(request.body);
      etag = '"after"';
      return new Response(null, { status: 205 });
    }
    return new Response(body, { headers: { 'content-type': 'text/turtle', etag } });
  });
  const database = drizzle({ fetch, info: { isLoggedIn: true, webId } }, {
    podUrl, schema: { taskResource }, autoConnect: false,
  });
  const iri = taskResource.buildIriForDatabase(database, id);
  const document = iri.split('#')[0];
  const metadataPredicate = taskResource.columns.metadata.options.predicate;
  const common = {
    iri, fetch, columns: taskResource.columns, resourceName: 'Task' as const,
    serialize: (values: Record<string, unknown>) => database.insert(taskResource).values({ id, ...values }).toSPARQL().query,
  };
  const authBinding = { id: 'fixture-grant', webId };
  await updateConditionalResource({
    ...common,
    update: () => ({ result: undefined, inline: [
      { column: 'metadata', key: 'xpodExecutionDevice', value: 'fixture-device' },
      { column: 'metadata', key: 'authBinding', value: authBinding },
    ] }),
  });
  const saved = await updateConditionalResource({
    ...common,
    update: (_quads, readInline) => ({ result: {
      device: readInline('metadata', 'xpodExecutionDevice'),
      binding: readInline('metadata', 'authBinding'),
    } }),
  });
  expect(saved.device).toBe('fixture-device');
  expect(JSON.parse(saved.binding!)).toEqual(authBinding);
  expect(fetch.mock.calls.filter(([, options]) => options?.method === 'PUT')).toHaveLength(1);
  const quads = new Parser({ baseIRI: document }).parse(body);
  expect(quads.filter(quad => quad.subject.value === iri && quad.predicate.value === metadataPredicate)).toHaveLength(1);
  expect(quads.some(quad => quad.predicate.value === 'urn:test:unrelated' && quad.object.value === 'keep')).toBe(true);
});
