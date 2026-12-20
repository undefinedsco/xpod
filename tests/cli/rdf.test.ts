import { readFileSync } from 'fs';
import { spawnSync } from 'child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  buildSparqlPatch,
  documentResourceInput,
  executeRdfSparqlCommand,
  resolveSparqlEndpoint,
  type PodSparqlLiveSchemaSummary,
} from '../../src/cli/commands/rdf';
import { executeRdfTextRebuildCommand } from '../../src/cli/commands/rdf-text-rebuild';
import { RdfTextIndex } from '../../src/storage/rdf';

function runXpodCli(args: string[]) {
  return spawnSync('bun', [ 'src/cli/index.ts', ...args ], {
    cwd: process.cwd(),
    encoding: 'utf-8',
  });
}

describe('rdf command helpers', () => {
  it('strips fragments before fetching or patching the RDF document', () => {
    expect(documentResourceInput('settings/credentials.ttl#cred-openai')).toBe('settings/credentials.ttl');
    expect(documentResourceInput('https://pod.example/alice/settings/credentials.ttl#cred-openai'))
      .toBe('https://pod.example/alice/settings/credentials.ttl');
  });

  it('wraps triple snippets in SPARQL Update operations', () => {
    const sparql = buildSparqlPatch({
      delete: '<s> <p> "old" .',
      insert: '<s> <p> "new" .',
    });

    expect(sparql).toContain('DELETE DATA');
    expect(sparql).toContain('<s> <p> "old" .');
    expect(sparql).toContain('INSERT DATA');
    expect(sparql).toContain('<s> <p> "new" .');
  });

  it('passes through full SPARQL Update text', () => {
    const update = 'PREFIX ex: <https://example.com/> INSERT DATA { ex:s ex:p "v" }';

    expect(buildSparqlPatch({ insert: update })).toBe(update);
  });

  it('resolves Pod-root and scoped SPARQL sidecar endpoints', () => {
    expect(resolveSparqlEndpoint('https://pod.example/alice/'))
      .toBe('https://pod.example/alice/-/sparql');
    expect(resolveSparqlEndpoint('https://pod.example/alice/', 'photos/'))
      .toBe('https://pod.example/alice/photos/-/sparql');
  });

  it('documents rdf query as a --sparql option rather than a positional query', () => {
    const help = runXpodCli([ 'rdf', 'query', '--help' ]);
    const output = `${help.stdout}\n${help.stderr}`;

    expect(help.status).toBe(0);
    expect(output).toContain('--sparql');
    expect(output).toMatch(/not as a p\s*ositional argument/u);
  });

  it('keeps xpod-cli agent skill aligned with rdf query syntax', () => {
    const skill = readFileSync('plugins/xpod-cli/skills/xpod-cli/SKILL.md', 'utf-8');

    expect(skill).toContain('xpod rdf query --sparql');
    expect(skill).toContain('not');
    expect(skill).toContain('positional');
  });

  it('rebuilds a local workspace text index through the RDF ops path', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xpod-rdf-cli-'));
    try {
      const workspace = path.join(root, 'workspace');
      const textIndexPath = path.join(root, 'rdf-text.sqlite');
      await mkdir(workspace, { recursive: true });
      await writeFile(path.join(workspace, 'note.md'), '# Alpha\n\nneedle term', 'utf-8');
      await writeFile(path.join(workspace, 'profile.ttl'), '<#me> <https://schema.org/name> "Alice" .', 'utf-8');

      const result = await executeRdfTextRebuildCommand({
        workspace,
        textIndex: textIndexPath,
        reset: true,
      });

      expect(result).toMatchObject({
        scanned: 2,
        indexedTextSources: 2,
        failed: 0,
        resetDerivedIndexes: true,
      });

      const index = new RdfTextIndex({ path: textIndexPath });
      index.open();
      try {
        expect(index.search({ query: 'needle', workspace, limit: 10 }).map((row) => row.localPath))
          .toContain('note.md');
        expect(index.search({ query: 'Alice', workspace, limit: 10 }).map((row) => row.localPath))
          .toContain('profile.ttl');
      } finally {
        index.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('runs custom-table follow-up query with FILTER(?type NOT IN (...)) when primary --schema introspection is truncated', async () => {
    const receivedUrls: string[] = [];
    const receivedQueries: string[] = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      receivedUrls.push(String(url));
      receivedQueries.push(String(init?.body ?? ''));
      if (receivedQueries.length === 1) {
        return new Response(JSON.stringify({
          head: { vars: ['type', 'p'] },
          results: {
            bindings: [
              {
                type: { type: 'uri', value: 'https://undefineds.co/ns#Task' },
                p: { type: 'uri', value: 'https://undefineds.co/ns#status' },
              },
            ],
          },
        }), {
          status: 200,
          headers: {
            'content-type': 'application/sparql-results+json',
            'x-xpod-sparql-truncated': 'true',
          },
        });
      }
      return new Response(JSON.stringify({
        head: { vars: ['type', 'p'] },
        results: {
          bindings: [
            {
              type: { type: 'uri', value: 'https://example.org/ns#CustomOrder' },
              p: { type: 'uri', value: 'https://example.org/ns#orderTotal' },
            },
            {
              type: { type: 'uri', value: 'https://example.org/ns#CustomOrder' },
              p: { type: 'uri', value: 'https://example.org/ns#buyer' },
            },
          ],
        },
      }), {
        status: 200,
        headers: { 'content-type': 'application/sparql-results+json' },
      });
    });

    const summary = await executeRdfSparqlCommand(
      { schema: true },
      {
        env: { XPOD_POD_URL: 'http://127.0.0.1:3000/alice/', XPOD_INVOCATION_TOKEN: 'xpod_inv_v1.test' },
        fetchImpl: fetchImpl as unknown as typeof fetch,
      },
    ) as PodSparqlLiveSchemaSummary;

    expect(receivedUrls).toEqual([
      'http://127.0.0.1:3000/alice/.data/-/sparql',
      'http://127.0.0.1:3000/alice/.data/-/sparql',
    ]);
    expect(receivedQueries).toHaveLength(2);
    expect(receivedQueries[1]).toContain('FILTER(?type NOT IN (');
    expect(receivedQueries[1]).toContain('<https://undefineds.co/ns#Task>');
    expect(summary.liveIntrospection.succeeded).toBe(true);
    expect(summary.liveIntrospection.truncated).toBe(false);
    expect(summary.liveIntrospectionError).toBeUndefined();
    expect(summary.resources.some((r) => r.name === 'task')).toBe(true);
    const customOrder = summary.customResources.find((r) => r.classUri === 'https://example.org/ns#CustomOrder');
    expect(customOrder).toBeDefined();
    expect(customOrder?.predicates.map((p) => p.predicate)).toEqual([
      'https://example.org/ns#buyer',
      'https://example.org/ns#orderTotal',
    ]);
  });

  it('preserves primary discovered custom tables and succeeded=true when truncated follow-up fails', async () => {
    let call = 0;
    const fetchImpl = vi.fn(async () => {
      call += 1;
      if (call === 1) {
        return new Response(JSON.stringify({
          head: { vars: ['type', 'p'] },
          results: {
            bindings: [
              {
                type: { type: 'uri', value: 'https://example.org/ns#PartialTable' },
                p: { type: 'uri', value: 'https://example.org/ns#code' },
              },
            ],
          },
        }), {
          status: 200,
          headers: {
            'content-type': 'application/sparql-results+json',
            'x-xpod-sparql-truncated': 'true',
          },
        });
      }
      return new Response(JSON.stringify({ error: { code: 'UPSTREAM_ERROR', message: 'follow-up timeout' } }), {
        status: 504,
        headers: { 'content-type': 'application/json' },
      });
    });

    const summary = await executeRdfSparqlCommand(
      { schema: true },
      {
        env: { XPOD_POD_URL: 'http://127.0.0.1:3000/alice/', XPOD_INVOCATION_TOKEN: 'xpod_inv_v1.test' },
        fetchImpl: fetchImpl as unknown as typeof fetch,
      },
    ) as PodSparqlLiveSchemaSummary;

    expect(call).toBe(2);
    expect(summary.liveIntrospection.succeeded).toBe(true);
    expect(summary.liveIntrospectionError).toContain('follow-up timeout');
    expect(summary.customResources.map((r) => r.classUri)).toContain('https://example.org/ns#PartialTable');
  });

  it('rejects non-JSON / HTML 200 OK responses instead of silently returning 0 rows', async () => {
    const fetchImpl = vi.fn(async () => new Response('<html><body>Not SPARQL</body></html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    }));

    await expect(executeRdfSparqlCommand(
      { scope: '.data/', query: 'SELECT ?s WHERE { ?s ?p ?o } LIMIT 5' },
      {
        env: { XPOD_POD_URL: 'http://127.0.0.1:3000/alice/', XPOD_INVOCATION_TOKEN: 'xpod_inv_v1.test' },
        fetchImpl: fetchImpl as unknown as typeof fetch,
      },
    )).rejects.toMatchObject({ code: 'invalid_sparql_response' });
  });
});

describe('rdf postgres models benchmark script helpers', () => {
  it('parses fusion benchmark baseline and threshold files', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xpod-rdf-benchmark-cli-'));
    try {
      const configPath = path.join(root, 'fusion-gates.json');
      await writeFile(configPath, JSON.stringify({
        fusionBenchmarkBaselines: {
          'broad agent context text vector fusion query': {
            label: 'p0-p1-p2-physical-source-baseline',
            scannedRows: 10000,
            p95DurationMs: 10000,
          },
        },
        fusionBenchmarkThresholds: {
          maxScannedRows: 500,
          maxP95DurationMs: 250,
        },
        servingRegressionThresholds: {
          maxScannedRows: 1000,
          maxP95DurationMs: 100,
        },
      }), 'utf-8');

      const { parseArgs } = await import('../../scripts/rdf-postgres-models-benchmark');
      const options = parseArgs([
        '--scale=small',
        '--caseProfile=fusion',
        `--benchmarkGateConfig=${configPath}`,
      ]);

      expect(options.fusionBenchmarkBaselines).toEqual({
        'broad agent context text vector fusion query': {
          label: 'p0-p1-p2-physical-source-baseline',
          scannedRows: 10000,
          p95DurationMs: 10000,
        },
      });
      expect(options.fusionBenchmarkThresholds).toEqual({
        maxScannedRows: 500,
        maxP95DurationMs: 250,
      });
      expect(options.servingRegressionThresholds).toEqual({
        maxScannedRows: 1000,
        maxP95DurationMs: 100,
      });
      expect(options.benchmarkGateConfigSources).toEqual([
        {
          kind: 'config',
          path: path.resolve(configPath),
        },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('calibrates per-case benchmark thresholds from a benchmark report artifact', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xpod-rdf-benchmark-threshold-cli-'));
    try {
      const reportPath = path.join(root, 'threshold-report.json');
      await writeFile(reportPath, JSON.stringify({
        report: {
          queryCases: [
            {
              name: 'modeled thread message page query',
              scannedRows: 80,
              p95DurationMs: 10,
              durationsMs: [8, 9, 10, 200],
            },
            {
              name: 'broad agent context text vector fusion query',
              scannedRows: 160,
              p95DurationMs: 20,
              durationsMs: [18, 19, 20, 400],
            },
          ],
          servingRegressionGate: {
            enabled: true,
            cases: [
              { name: 'modeled thread message page query' },
            ],
          },
          fusionBenchmarkGate: {
            enabled: true,
            cases: [
              { name: 'broad agent context text vector fusion query' },
            ],
          },
        },
      }), 'utf-8');

      const { parseArgs } = await import('../../scripts/rdf-postgres-models-benchmark');
      const options = parseArgs([
        '--scale=small',
        '--caseProfile=all',
        `--benchmarkGateConfigFromReport=${reportPath}`,
      ]);

      expect(options.servingRegressionThresholds).toEqual({
        cases: {
          'modeled thread message page query': {
            maxScannedRows: 100,
            maxP95DurationMs: 35,
            maxDurationMs: 300,
          },
        },
      });
      expect(options.fusionBenchmarkThresholds).toEqual({
        cases: {
          'broad agent context text vector fusion query': {
            maxScannedRows: 200,
            maxP95DurationMs: 45,
            maxDurationMs: 600,
          },
        },
      });
      expect(options.fusionBenchmarkBaselines).toEqual({
        'broad agent context text vector fusion query': {
          label: `baseline-report:${path.basename(reportPath)}`,
          scannedRows: 160,
          p95DurationMs: 20,
          maxScannedRows: 200,
          maxP95DurationMs: 45,
          maxDurationMs: 600,
        },
      });
      expect(options.benchmarkGateConfigSources).toEqual([
        {
          kind: 'report-config',
          path: path.resolve(reportPath),
          calibratedLimits: true,
        },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects report-derived benchmark gates from a different benchmark shape', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xpod-rdf-benchmark-shape-cli-'));
    try {
      const reportPath = path.join(root, 'small-report.json');
      await writeFile(reportPath, JSON.stringify({
        seed: {
          driver: 'pglite',
          scale: 'small',
          targetQuads: 48,
          caseProfile: 'all',
        },
        report: {
          queryCases: [
            {
              name: 'broad agent context text vector fusion query',
              scannedRows: 160,
              p95DurationMs: 20,
            },
          ],
          fusionBenchmarkGate: {
            enabled: true,
            cases: [
              { name: 'broad agent context text vector fusion query' },
            ],
          },
        },
      }), 'utf-8');

      const { parseArgs } = await import('../../scripts/rdf-postgres-models-benchmark');

      expect(() => parseArgs([
        '--driver=pglite',
        '--scale=large',
        '--caseProfile=all',
        `--benchmarkGateConfigFromReport=${reportPath}`,
      ])).toThrow(/benchmark gate report shape mismatch: scale expected large, got small; targetQuads expected 1000000, got 48/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('parses fusion benchmark baselines from a benchmark report artifact', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xpod-rdf-benchmark-baseline-cli-'));
    try {
      const reportPath = path.join(root, 'baseline-report.json');
      await writeFile(reportPath, JSON.stringify({
        seed: {
          driver: 'pglite',
          scale: 'small',
          targetQuads: 48,
          caseProfile: 'fusion',
          rdfAccelerationProfile: 'baseline',
        },
        report: {
          queryCases: [
            {
              name: 'broad agent context text vector fusion query',
              scannedRows: 4096,
              p95DurationMs: 512,
            },
            {
              name: 'serving query that should not become a fusion baseline',
              scannedRows: 10,
              p95DurationMs: 1,
            },
          ],
          fusionBenchmarkGate: {
            enabled: true,
            cases: [
              {
                name: 'broad agent context text vector fusion query',
              },
            ],
          },
        },
      }), 'utf-8');

      const { parseArgs } = await import('../../scripts/rdf-postgres-models-benchmark');
      const options = parseArgs([
        '--scale=small',
        '--caseProfile=fusion',
        `--benchmarkGateBaselineReport=${reportPath}`,
      ]);

      expect(options.fusionBenchmarkBaselines).toEqual({
        'broad agent context text vector fusion query': {
          label: `baseline-report:${path.basename(reportPath)}`,
          scannedRows: 4096,
          p95DurationMs: 512,
        },
      });
      expect(options.benchmarkGateConfigSources).toEqual([
        {
          kind: 'baseline-report',
          path: path.resolve(reportPath),
          seed: {
            driver: 'pglite',
            scale: 'small',
            targetQuads: 48,
            caseProfile: 'fusion',
            rdfAccelerationProfile: 'baseline',
          },
        },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('uses PostgreSQL-native search indexes for PG fusion benchmark runs', async () => {
    const { benchmarkSearchIndexOptions } = await import('../../scripts/rdf-postgres-models-benchmark');
    const connectionString = 'postgres://benchmark:benchmark@localhost:5432/xpod_benchmark';

    const options = benchmarkSearchIndexOptions({
      driver: 'pg',
      connectionString,
      caseProfile: 'fusion',
      textSearchBackend: 'pg-native-fts',
    });

    expect(options).toEqual({
      textIndex: {
        driver: 'pg',
        connectionString,
        textSearchBackend: 'pg-native-fts',
      },
      vectorIndex: {
        driver: 'pg',
        connectionString,
      },
    });
  });
});

describe('rdf benchmark report gate script helpers', () => {
  it('parses required serving and fusion gate flags', async () => {
    const { parseArgs } = await import('../../scripts/assert-rdf-benchmark-report-gate');

    const options = parseArgs([
      '--scale=large',
      '--driver=pg',
      '--requireServingRegressionGate',
      '--requireFusionBenchmarkGate',
      '--requireFusionBaselineComparison',
    ]);

    expect(options).toMatchObject({
      requiredScale: 'large',
      requiredDriver: 'pg',
      requireServingRegressionGate: true,
      requireFusionBenchmarkGate: true,
      requireFusionBaselineComparison: true,
    });
  });

  it('parses strict P3 fusion gate as all-profile serving, fusion, and baseline requirements', async () => {
    const { parseArgs } = await import('../../scripts/assert-rdf-benchmark-report-gate');

    const options = parseArgs([
      '--strictP3FusionGate',
    ]);

    expect(options).toMatchObject({
      requiredCaseProfile: 'all',
      minIterations: 3,
      minWarmupIterations: 1,
      requireServingRegressionGate: true,
      requireServingRegressionThresholds: true,
      requireFusionBenchmarkThresholds: true,
      requireFusionBenchmarkGate: true,
      requireFusionBaselineComparison: true,
      requireBenchmarkGateConfigSources: true,
      requireFusionBaselineReportSource: true,
      requireFusionBaselineSourceBaselineProfile: true,
      requireFusionHardFilterEvidence: true,
    });
  });

  it('parses product P3 fusion gate as large PG strict gate with batched broad candidate evidence', async () => {
    const { parseArgs } = await import('../../scripts/assert-rdf-benchmark-report-gate');

    const options = parseArgs([
      '--productP3FusionGate',
    ]);

    expect(options).toMatchObject({
      requiredScale: 'large',
      requiredDriver: 'pg',
      requiredCaseProfile: 'all',
      minTargetQuadCount: 1_000_000,
      minSeedQuadCount: 1_000_000,
      minIterations: 3,
      minWarmupIterations: 1,
      minConcurrency: 4,
      requireFullScale: true,
      requireCopyIngest: true,
      requireServingRegressionGate: true,
      requireServingRegressionThresholds: true,
      requireFusionBenchmarkThresholds: true,
      requireFusionBenchmarkGate: true,
      requireFusionBaselineComparison: true,
      requireBenchmarkGateConfigSources: true,
      requireFusionBaselineReportSource: true,
      requireFusionBaselineSourceBaselineProfile: true,
      requireFusionHardFilterEvidence: true,
      requireFusionBatchedBroadCandidateJoinEvidence: true,
    });
  });

  it('parses product native planner gate as product P3 plus native search evidence', async () => {
    const { parseArgs } = await import('../../scripts/assert-rdf-benchmark-report-gate');

    const options = parseArgs([
      '--productNativePlannerGate',
    ]);

    expect(options).toMatchObject({
      requiredScale: 'large',
      requiredDriver: 'pg',
      requiredCaseProfile: 'all',
      requiredTextSearchBackend: 'pg-native-fts',
      minTargetQuadCount: 1_000_000,
      minSeedQuadCount: 1_000_000,
      minIterations: 3,
      minWarmupIterations: 1,
      minConcurrency: 4,
      requireFullScale: true,
      requireCopyIngest: true,
      requireServingRegressionGate: true,
      requireServingRegressionThresholds: true,
      requireFusionBenchmarkThresholds: true,
      requireFusionBenchmarkGate: true,
      requireFusionBaselineComparison: true,
      requireBenchmarkGateConfigSources: true,
      requireFusionBaselineReportSource: true,
      requireFusionBaselineSourceBaselineProfile: true,
      requireFusionHardFilterEvidence: true,
      requireFusionBatchedBroadCandidateJoinEvidence: true,
      requireNativeTextFtsEvidence: true,
      requireNativeVectorEvidence: true,
    });
  });
});
