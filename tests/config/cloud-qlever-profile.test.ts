import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { communitySolidServerCssRunner } from '../../src/runtime/runner/node/CommunitySolidServerCssRunner';
import { cloudReferencePgCssRunner } from '../helpers/cloudReferencePgCssRunner';

const RDF_ENGINE = 'urn:undefineds:xpod:SolidRdfEngine';
const SPARQL_ENGINE = 'urn:undefineds:xpod:DefaultSparqlEngine';
const root = path.resolve(__dirname, '../..');

async function config(file: string) {
  return JSON.parse(await readFile(path.join(root, 'config', file), 'utf8'));
}

describe('Cloud RDF profile', () => {
  it('enables native SPARQL in the default profile while preserving PG storage settings', async () => {
    const cloud = await config('cloud.json');
    expect(cloud['@graph'].find((entry: Record<string, unknown>) => entry['@id'] === RDF_ENGINE)).toMatchObject({
      '@type': 'PostgresRdfEngine',
      options_driver: 'pg',
      options_connectionString: { '@id': 'urn:solid-server:default:variable:sparqlEndpoint' },
      options_textIndex: { '@id': 'urn:undefineds:xpod:PostgresRdfTextIndex' },
      options_vectorIndex: { '@id': 'urn:undefineds:xpod:PostgresRdfVectorIndex' },
      options_rdfAccelerationProfile: 'pg-hot-operators',
      options_maintenanceIntervalMs: 60000,
      options_maintenanceSourceBatchSize: 256,
      options_autoOpen: true,
      options_nativeSparqlEnabled: true,
    });
    expect(cloud['@graph'].find((entry: Record<string, unknown>) => entry['@id'] === SPARQL_ENGINE)).toMatchObject({
      '@type': 'QleverSparqlEngine',
      rdfEngine: { '@id': RDF_ENGINE },
    });
    expect(JSON.stringify(cloud)).not.toMatch(/Comunica|RdfQuerySparqlEngine/u);
    expect(await config('cloud.qlever.json')).toEqual({ import: ['./cloud.json'] });
  });

  it('selects the stock PostgreSQL reference authority only in its test runner', async () => {
    const scratch = path.join(root, '.test-data');
    await mkdir(scratch, { recursive: true });
    const temp = await mkdtemp(path.join(scratch, 'xpod-reference-cloud-'));
    const configPath = path.join(temp, 'css-runtime.config.json');
    const runtimeConfig = { import: [path.join(root, 'config/cloud.json')] };
    const start = vi.spyOn(communitySolidServerCssRunner, 'start');
    start.mockImplementation(async options => {
      const configured = JSON.parse(await readFile(options.configPath, 'utf8'));
      expect(configured.import).toEqual(runtimeConfig.import);
      expect(configured['@graph']).toMatchObject([
        {
          '@type': 'Override',
          overrideInstance: { '@id': RDF_ENGINE },
          overrideParameters: { '@type': 'PostgresRdfEngine', options_nativeSparqlEnabled: false },
        },
        {
          '@type': 'Override',
          overrideInstance: { '@id': SPARQL_ENGINE },
          overrideParameters: { '@type': 'EmbeddedRdfSparqlEngine', rdfEngine: { '@id': RDF_ENGINE } },
        },
      ]);
      throw new Error('checked reference config');
    });
    try {
      await writeFile(configPath, JSON.stringify(runtimeConfig));
      await expect(cloudReferencePgCssRunner.start({
        configPath, packageRoot: root, logLevel: 'off', shorthand: {},
      })).rejects.toThrow('checked reference config');
      expect(start).toHaveBeenCalledOnce();
    } finally {
      start.mockRestore();
      await rm(temp, { recursive: true, force: true });
    }
  });
});
