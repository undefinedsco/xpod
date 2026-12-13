import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import type { Quad } from '@rdfjs/types';
import { connectionStringWithSearchPath, quoteIdentifier } from '../../src/acceptance/RdfSemanticConformance';
import { closeSharedPostgresPools } from '../../src/storage/database/PostgresPoolManager';
import { LocalQleverNativeSparqlClient } from '../../src/storage/rdf/LocalQleverNativeSparqlClient';
import { PostgresRdfEngine } from '../../src/storage/rdf/PostgresRdfEngine';
import { SolidRdfEngine } from '../../src/storage/rdf/SolidRdfEngine';
import type { RdfEngineLike, RdfNativeSparqlQueryOptions, RdfNativeSparqlResult } from '../../src/storage/rdf/types';

export interface FixtureQuery {
  text: string;
  basePath: string;
  sourceIri: string;
  queryType: 'SELECT' | 'ASK' | 'CONSTRUCT';
  documents: Quad[][];
}

export interface NativeEvaluation {
  query(fixture: FixtureQuery, sqlitePath: string): Promise<RdfNativeSparqlResult>;
  close?(): Promise<void>;
}

export async function openPostgresEvaluation(connectionString: string): Promise<NativeEvaluation> {
  const admin = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 5_000 });
  try {
    const { rows } = await admin.query<{ installed: boolean }>(
      "SELECT to_regprocedure('xpod_rdf.native_sparql_query(text,jsonb)') IS NOT NULL AS installed",
    );
    if (!rows[0]?.installed) throw new Error('The W3C PostgreSQL database needs the Xpod native SPARQL extension');
    const { rows: capability } = await admin.query<{ native: { abiVersion?: number; ready?: boolean } | null }>(
      'SELECT xpod_rdf.native_sparql_capabilities() AS native',
    );
    if (capability[0]?.native?.abiVersion !== 1 || capability[0]?.native?.ready !== true) {
      throw new Error('The W3C PostgreSQL database must report native SPARQL ABI 1 as ready');
    }
  } catch (error) {
    await admin.end();
    throw error;
  }

  return {
    async query(fixture) {
      const schema = `xpod_w3c_${randomUUID().replaceAll('-', '')}`;
      const identifier = quoteIdentifier(schema);
      await admin.query(`CREATE SCHEMA ${identifier}`);
      const engine = new PostgresRdfEngine({
        driver: 'pg',
        connectionString: connectionStringWithSearchPath(connectionString, schema),
        rdfAccelerationProfile: 'pg-hot-operators',
        nativeSparqlEnabled: true,
        maintenanceIntervalMs: 0,
      });
      try {
        await engine.open();
        const { rows } = await admin.query<{ isolated: boolean }>(
          'SELECT to_regclass($1) IS NOT NULL AS isolated', [schema + '.rdf_quads'],
        );
        if (!rows[0]?.isolated) throw new Error('W3C fixture facts table was not created inside its isolated schema');
        await seedFixture(engine, fixture);
        if (!engine.sparqlQuery) throw new Error('QLever native PostgreSQL query is unavailable');
        return await engine.sparqlQuery(nativeQueryText(fixture), queryOptions(fixture));
      } finally {
        try {
          await engine.close();
        } finally {
          try {
            // Each case has its own pool key. Drain this evaluator's pools
            // before the next case starts instead of retaining idle sessions.
            await closeSharedPostgresPools();
          } finally {
            await admin.query(`DROP SCHEMA ${identifier} CASCADE`);
          }
        }
      }
    },
    close: () => admin.end(),
  };
}

export function openNativeSqliteEvaluation(command: string): NativeEvaluation {
  return {
    async query(fixture, path) {
      const engine = new SolidRdfEngine({ index: { path } });
      try {
        await engine.open();
        await seedFixture(engine, fixture);
      } finally {
        await engine.close();
      }
      const client = new LocalQleverNativeSparqlClient({ command, args: ['--sqlite-path', path] });
      try {
        return await client.query(nativeQueryText(fixture), queryOptions(fixture));
      } finally {
        await client.close();
      }
    },
  };
}

async function seedFixture(engine: RdfEngineLike, fixture: FixtureQuery): Promise<void> {
  for (const [index, quads] of fixture.documents.entries()) {
    await engine.put(quads, { source: {
      source: new URL(`./.xpod-w3c-document-${index}`, fixture.basePath).href,
      workspace: fixture.basePath,
      contentType: 'text/turtle',
    } });
  }
}

function nativeQueryText(fixture: FixtureQuery): string {
  return `BASE <${fixture.sourceIri}>\n${fixture.text}`;
}

function queryOptions(fixture: FixtureQuery): RdfNativeSparqlQueryOptions {
  return {
    basePath: fixture.basePath,
    defaultDataset: 'physical',
    operation: fixture.queryType === 'CONSTRUCT' ? 'queryQuads' : fixture.queryType === 'ASK' ? 'queryBoolean' : 'queryBindings',
    acceptMediaType: fixture.queryType === 'CONSTRUCT' ? 'application/n-triples' : 'application/sparql-results+json',
    timeoutMs: 15_000,
    accessScope: { basePath: fixture.basePath, mode: 'read', resolved: true },
  };
}
