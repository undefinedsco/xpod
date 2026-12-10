import { randomUUID } from 'node:crypto';
import { Session } from '@inrupt/solid-client-authn-node';
import { drizzle, podTable, string, type SolidAuthSession } from '@undefineds.co/drizzle-solid';
import { config as loadEnv } from 'dotenv';
import { describe, expect, it } from 'vitest';
import { PodSparqlEngine } from '../../src/pod-sparql/PodSparqlEngine';
import { resolveSolidIntegrationConfig } from '../http/utils/integrationEnv';
import { resolvePodBase } from '../http/utils/pod';

loadEnv({ path: process.env.SOLID_ENV_FILE ?? '.env.local' });
const config = resolveSolidIntegrationConfig();
const clientId = process.env.TEST_SOLID_CLIENT_ID;
const clientSecret = process.env.TEST_SOLID_CLIENT_SECRET;
const enabled = process.env.XPOD_RUN_INTEGRATION_TESTS === 'true' && clientId && clientSecret && config.webId;

describe.skipIf(!enabled)('Pod client engine against the integration Xpod', () => {
  it('reads authenticated documents, invalidates ORM writes and pushes endpoint SELECT/ASK', async () => {
    const session = new Session();
    await session.login({ clientId: clientId!, clientSecret: clientSecret!, oidcIssuer: config.oidcIssuer,
      tokenType: process.env.SOLID_TOKEN_TYPE === 'Bearer' ? 'Bearer' : 'DPoP' });
    const fetch = session.fetch.bind(session);
    const podUrl = await resolvePodBase(fetch, config.webId!, async (response, step) => {
      if (!response.ok) throw new Error(`${step}: HTTP ${response.status}`);
    }, config.oidcIssuer);
    const document = new URL('.data/pod-engine/index.ttl', podUrl).href;
    const resource = podTable('PodEngineProbe', {
      id: string('id').primaryKey().predicate('urn:xpod:probe:id'),
      name: string('name').predicate('urn:xpod:probe:name'),
    }, { type: 'urn:xpod:probe:Thing', base: document, subjectTemplate: '#{id}' });
    const engine = new PodSparqlEngine();
    const db = drizzle({ info: session.info, fetch } as SolidAuthSession, {
      podUrl, disableInteropDiscovery: true, sparql: { createQueryEngine: async () => engine },
    });
    const id = randomUUID();
    const iri = `${document}#${id}`;
    try {
      await db.init(resource);
      await db.insert(resource).values({ id, name: 'before' }).execute();
      expect(await db.findByIri(resource, iri)).toMatchObject({ name: 'before' });
      await db.updateByIri(resource, iri, { name: 'after' });
      expect(await db.findByIri(resource, iri)).toMatchObject({ name: 'after' });
      const context = { sources: [{ type: 'sparql' as const, value: new URL('.data/pod-engine/-/sparql', podUrl).href }], fetch };
      const rows = await (await engine.queryBindings(`SELECT ?name WHERE { <${iri}> <urn:xpod:probe:name> ?name }`, context)).toArray();
      expect(rows.map(row => [...row.values()][0].value)).toEqual(['after']);
      expect(await engine.queryBoolean(`ASK { <${iri}> <urn:xpod:probe:name> "after" }`, context)).toBe(true);
    } finally {
      await db.deleteByIri(resource, iri);
      await session.logout();
    }
  }, 30_000);
});
