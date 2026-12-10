import { cssPatcherDataset } from '../helpers/cssPatcherDataset';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Parser, Store } from 'n3';
import jsonld from 'jsonld';
import { translate } from 'sparqlalgebrajs';
import { BasicRepresentation } from '@solid/community-server/dist/http/representation/BasicRepresentation';
import { RepresentationMetadata } from '@solid/community-server/dist/http/representation/RepresentationMetadata';
import { guardedStreamFrom } from '@solid/community-server/dist/util/StreamUtil';
import { describe, expect, it } from 'vitest';
import { XpodSparqlUpdatePatcher } from '../../src/storage/patch/XpodSparqlUpdatePatcher';

interface CapturedPatchCase {
  id: number; query: string; initial: string; result: string; sameRepresentation: boolean;
  error?: { name: string; message: string; statusCode?: number };
}
const fixture = JSON.parse(readFileSync(path.resolve('tests/fixtures/pod-sparql/css-patcher.json'), 'utf8')) as {
  base: string; cases: CapturedPatchCase[];
};
async function canonical(nquads: string): Promise<string> {
  return await jsonld.canonize(nquads as unknown as Parameters<typeof jsonld.canonize>[0], {
    algorithm: 'URDNA2015', inputFormat: 'application/n-quads', format: 'application/n-quads',
  });
}
describe('CSS 8 patcher captured differential', () => {
  it.each(fixture.cases)('matches original CSS case $id: $query', async (record) => {
    const representation = new BasicRepresentation() as any;
    representation.dataset = new Store(new Parser({ format: 'TriG', baseIRI: fixture.base }).parse(record.initial));
    const metadata = representation.metadata;
    const input = { identifier: { path: fixture.base }, representation, patch: {
      algebra: translate(record.query, { quads: true, baseIRI: fixture.base }), data: guardedStreamFrom(record.query),
      metadata: new RepresentationMetadata(), binary: true, isEmpty: false,
    } as any };
    let error;
    let sameRepresentation = false;
    try {
      const patcher = new XpodSparqlUpdatePatcher();
      await patcher.canHandle(input);
      sameRepresentation = await patcher.handle(input) === representation;
    } catch (caught: any) { error = { name: caught.name, message: caught.message, statusCode: caught.statusCode }; }
    expect(error).toEqual(record.error);
    expect(sameRepresentation).toBe(record.sameRepresentation);
    expect(representation.metadata).toBe(metadata);
    expect(await canonical(cssPatcherDataset(representation.dataset.getQuads(null, null, null, null))))
      .toBe(await canonical(record.result));
  });
});
