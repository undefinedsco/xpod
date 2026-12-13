import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { drizzle, podTable, string, type SolidAuthSession } from '@undefineds.co/drizzle-solid';
import { Parser } from 'n3';
import { describe, expect, it } from 'vitest';
import { XpodTestStack } from '../helpers/XpodTestStack';
import { fallbackPatcherCssRunner } from '../helpers/fallbackPatcherCssRunner';
import { setupAccount, loginWithClientCredentials } from './helpers/solidAccount';

describe.skipIf(process.env.XPOD_RUN_INTEGRATION_TESTS !== 'true')('CSS SPARQL UPDATE fallback with no original query engine', () => {
  it('roundtrips ORM setup and BGP updates through the real get/patch/set chain', async () => {
    const base = path.resolve('.test-data/pf');
    await mkdir(base, { recursive: true });
    const root = await mkdtemp(path.join(base, 's-'));
    const stack = new XpodTestStack();
    try {
      await stack.start('local', { runtimeRoot: root, cssRunner: fallbackPatcherCssRunner, transport: 'port' });
      const account = await setupAccount(stack.baseUrl, 'css-patch');
      if (!account) throw new Error('Failed to create isolated patcher test account');
      const session = await loginWithClientCredentials(account);
      const document = new URL('.data/patcher/index.ttl', account.podUrl).href;
      const resource = podTable('PatcherProbe', {
        id: string('id').primaryKey().predicate('urn:xpod:patcher:id'),
        name: string('name').predicate('urn:xpod:patcher:name'),
      }, { type: 'urn:xpod:patcher:Thing', base: document, subjectTemplate: '#{id}' });
      const db = drizzle({ info: session.info, fetch: session.fetch } as SolidAuthSession,
        { podUrl: account.podUrl, disableInteropDiscovery: true });
      await db.init(resource);
      await db.insert(resource).values({ id: 'a', name: 'before' }).execute();
      expect(await db.findByIri(resource, `${document}#a`)).toMatchObject({ name: 'before' });
      // Exact HTTP PATCH syntax is the protocol input under test; ORM owns setup/readback.
      const update = `DELETE { <${document}#a> <urn:xpod:patcher:name> ?old } INSERT { <${document}#a> <urn:xpod:patcher:name> "after" } WHERE { <${document}#a> <urn:xpod:patcher:name> ?old }`;
      const changed = await session.fetch(document, { method: 'PATCH', headers: { 'content-type': 'application/sparql-update' }, body: update });
      expect(changed.ok, `PATCH status ${changed.status}`).toBe(true);
      expect(await db.findByIri(resource, `${document}#a`)).toMatchObject({ name: 'after' });
      const inserted = await session.fetch(document, { method: 'PATCH', headers: { 'content-type': 'application/sparql-update' },
        body: 'INSERT { _:fresh <urn:xpod:patcher:owner> ?s } WHERE { ?s <urn:xpod:patcher:name> ?name }' });
      expect(inserted.ok).toBe(true);
      const read = await session.fetch(document, { headers: { Accept: 'text/turtle' } });
      expect(read.ok).toBe(true);
      const quads = new Parser({ baseIRI: document }).parse(await read.text());
      const owner = quads.filter(quad => quad.predicate.value === 'urn:xpod:patcher:owner');
      expect(owner).toHaveLength(1);
      expect(owner[0].subject.termType).toBe('BlankNode');
      expect(owner[0].object.value).toBe(`${document}#a`);
    } finally { await stack.stop(); await rm(root, { recursive: true, force: true }); }
  }, 60_000);
});
