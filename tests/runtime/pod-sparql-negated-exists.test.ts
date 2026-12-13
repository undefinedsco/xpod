import { describe, expect, it } from 'vitest';
import { PodSparqlEngine } from '../../src/pod-sparql/PodSparqlEngine';
import { createLegacyPodSparql } from '../helpers/legacyPodSparql';
import { canonicalPodBindings, serializePodBindings } from '../helpers/podSparqlBindings';
import { usePodSparqlTestTemp } from '../helpers/podSparqlTemp';

const url = 'https://pod.example/people.ttl';
const rdf = `@prefix ex: <https://example.org/>.
ex:alice a ex:Person; ex:manager ex:boss.
ex:bob a ex:Person.`;
const body = '{ ?subject <https://example.org/manager> ?manager }';

describe('correlated EXISTS syntax aliases', () => {
  it.each([
    [`EXISTS ${body}`, 'alice'],
    [`NOT EXISTS ${body}`, 'bob'],
    [`!(EXISTS ${body})`, 'bob'],
    [`!(NOT EXISTS ${body})`, 'alice'],
    [`!(!(EXISTS ${body}))`, 'alice'],
  ])('preserves existing semi/anti-join semantics for %s', async (expression, subject) => {
    const query = `SELECT ?subject WHERE {
      ?subject a <https://example.org/Person>.
      FILTER(${expression})
    }`;
    const fetch: typeof globalThis.fetch = async () => new Response(rdf, { headers: { 'content-type': 'text/turtle' } });
    const context = { sources: [url], fetch, httpRetryCount: 0 };
    const actual = serializePodBindings(await (await new PodSparqlEngine().queryBindings(query, context)).toArray());
    const reference = serializePodBindings(await (await createLegacyPodSparql().queryBindings(query, context)).toArray());
    expect(actual).toHaveLength(1);
    expect(actual[0].subject.value).toBe(`https://example.org/${subject}`);
    expect(await canonicalPodBindings(actual)).toEqual(await canonicalPodBindings(reference));
  });
});
usePodSparqlTestTemp();
