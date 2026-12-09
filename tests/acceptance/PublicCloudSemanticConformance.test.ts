import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { PostgresRdfEngine } from '../../src/storage/rdf/PostgresRdfEngine';
import {
  runLocalEmbeddedSemanticConformance,
  runEmbeddedRdfQuerySemanticCase,
  runPostgresPublicSemanticConformance,
} from '../../src/acceptance/PublicCloudSemanticConformance';
import type { SemanticFixtureCase } from '../../src/acceptance/RdfSemanticConformance';

const repoRoot = path.resolve(__dirname, '../..');
const fixturePath = path.join(repoRoot, 'qlever/tests/fixtures/qlever-semantic-conformance.cjs');

it('conforms to the shared public16 fixture through SQLite RDF-3X', async () => {
  const testRoot = path.join(repoRoot, '.test-data', 'embedded-semantic');
  await mkdir(testRoot, { recursive: true });
  const directory = await mkdtemp(path.join(testRoot, 'case-'));
  try {
    const report = await runLocalEmbeddedSemanticConformance({
      fixturePath, tempRoot: directory, artifactPath: path.join(directory, 'result.json'),
    });
    expect(report).toMatchObject({ engine: 'local-embedded-rdf3x-authority', status: 'ok', failed: [] });
    expect(report.results.map(({ caseId }) => caseId)).toEqual(fixtureCases().map(({ id }) => id));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

describe('PublicCloudSemanticConformance', () => {
  it('keeps the public Cloud RDF query authority out of the QLever native module', () => {
    const qlever = require('node:fs').readFileSync(path.join(repoRoot, 'src/acceptance/QleverSemanticConformance.ts'), 'utf8');
    const publicCloud = require('node:fs').readFileSync(path.join(repoRoot, 'src/acceptance/PublicCloudSemanticConformance.ts'), 'utf8');

    expect(qlever).not.toContain('RdfSparqlAdapter');
    expect(qlever).not.toContain('compileUpdateDelta');
    expect(qlever).not.toContain('runPostgresPublicSemanticConformance');
    expect(publicCloud).toContain('RdfSparqlAdapter');
    expect(publicCloud).toContain('compileUpdateDelta');
    expect(publicCloud).toContain('new EmbeddedRdfSparqlEngine(engine)');
    expect(publicCloud).not.toContain('RdfQuerySparqlEngine');
  });

  it('exposes a public PostgreSQL semantic conformance entry point', () => {
    expect(runPostgresPublicSemanticConformance).toBeTypeOf('function');
  });

  it('grants fixture resources explicitly without treating empty allow-lists as unrestricted', () => {
    for (const testCase of fixtureCases()) {
      expect(testCase.accessScope.allowedGraphs.length).toBeGreaterThan(0);
      expect(testCase.accessScope.allowedSources.length).toBeGreaterThan(0);
    }
    expect(fixtureCase('scope/graph-denied').accessScope.allowedGraphs)
      .toEqual(['urn:xpod:semantic:g:allowed']);
    expect(fixtureCase('scope/source-denied').accessScope.allowedSources)
      .toEqual(['urn:xpod:semantic:source:allowed']);
  });

  it.each(fixtureCases())('conforms to $id through PostgreSQL RDF-3X using PGlite', async (testCase) => {
    await expect(expectPublicCase(testCase.id)).resolves.toMatchObject({
      caseId: testCase.id,
      status: 'ok',
      canonical: testCase.expectedCanonical,
    });
  }, 240_000);
});

function fixtureCases(): SemanticFixtureCase[] {
  return (require(fixturePath) as {
    semanticConformanceCases: SemanticFixtureCase[];
  }).semanticConformanceCases;
}

function fixtureCase(id: string): SemanticFixtureCase {
  const testCase = fixtureCases().find((candidate) => candidate.id === id);
  if (!testCase) {
    throw new Error(`missing semantic fixture case ${id}`);
  }
  return testCase;
}

async function expectPublicCase(id: string) {
  const testCase = fixtureCase(id);
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'xpod-public-semantic-'));
  try {
    const engine = new PostgresRdfEngine({
      driver: 'pglite',
      dataDir: path.join(tempRoot, testCase.id.replaceAll('/', '-')),
      rdfAccelerationProfile: 'pg-hot-operators',
      maintenanceIntervalMs: 0,
    });
    expect(engine.sparqlQuery).toBeUndefined();
    return await runEmbeddedRdfQuerySemanticCase(
      engine,
      testCase,
      120_000,
      `pglite:${testCase.id}`,
    );
  } finally {
    await rm(tempRoot, { force: true, recursive: true });
  }
}
