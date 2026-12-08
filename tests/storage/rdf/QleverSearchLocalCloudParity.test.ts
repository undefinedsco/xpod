import { join } from 'node:path';
import { rmSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  createAcceptanceTempDir,
  createLocalNativeSearchEngine,
  createPostgresSearchEngine,
  qleverAcceptanceGateEnabled,
  requireAcceptanceEnv,
  runEmbeddedSparqlSearchFusionAcceptance,
  runLocalSearchFusionAcceptance,
  runNativeSearchFusionAcceptance,
  runPostgresNativeSearchFusionAcceptance,
} from '../../../src/acceptance/QleverSearchConformance';

const expectedCanonical = [{
  source: 'https://pod.example/alice/projects/demo/moved-card.md',
  sourceKey: 'entity:card:fusion-stable',
  retrievalPointKey: 'point:intro',
  textSnippet: 'alpha late vector canonical card',
  vectorSnippet: 'alpha late vector canonical card',
}];

describe('QLever local/cloud search parity acceptance', () => {
  it('enables native SPARQL only for private PG QLever search', () => {
    const nativeEngine = createPostgresSearchEngine('postgres://postgres@localhost/xpod', true);
    const publicEngine = createPostgresSearchEngine('postgres://postgres@localhost/xpod', false);

    expect(nativeEngine.sparqlQuery).toBeTypeOf('function');
    expect(publicEngine.sparqlQuery).toBeUndefined();
  });

  it('keeps Local FTS-only sources empty until late VEC arrives, then fuses by stable key through moves and scope denial', async () => {
    await expect(runLocalSearchFusionAcceptance()).resolves.toEqual(expectedCanonical);
  });

  it('runs the native SPARQL search corpus through the embedded SQLite compiler', async () => {
    const report = await runEmbeddedSparqlSearchFusionAcceptance();
    expect(report.fusedBeforeVector).toEqual([]);
    expect(report.fusedDuringMoveExact).toEqual(report.fusedAfterMove);
    expect(report.fusedDuringMoveExact[0].source).toMatch(/moved-card\.md$/);
    expect(report.deniedSource).toEqual([]);

    const runtime = process.env.XPOD_QLEVER_SQLITE_RUNTIME_COMMAND;
    if (runtime) {
      const tempRoot = createAcceptanceTempDir('embedded-sparql-search-parity');
      try {
        const native = await runNativeSearchFusionAcceptance(
          createLocalNativeSearchEngine(runtime, join(tempRoot, 'search.sqlite')),
        );
        expect(native).toEqual(report);
      } finally {
        rmSync(tempRoot, { recursive: true, force: true });
      }
    }
  });

  it('runs the same native QLever search corpus through Local SQLite and Cloud PG', async () => {
    const localCanonical = await runLocalSearchFusionAcceptance();
    expect(localCanonical).toEqual(expectedCanonical);

    if (!qleverAcceptanceGateEnabled()) {
      expect(process.env.XPOD_QLEVER_ACCEPTANCE_GATE).not.toBe('1');
      return;
    }

    const runtimeCommand = requireAcceptanceEnv('XPOD_QLEVER_SQLITE_RUNTIME_COMMAND');
    const pgDsn = requireAcceptanceEnv('XPOD_QLEVER_PG_DSN');
    const tempRoot = createAcceptanceTempDir('qlever-native-search-parity');
    try {
      const [local, cloud] = await Promise.all([
        runNativeSearchFusionAcceptance(
          createLocalNativeSearchEngine(runtimeCommand, join(tempRoot, 'search.sqlite')),
        ),
        runPostgresNativeSearchFusionAcceptance(pgDsn),
      ]);
      expect(cloud).toEqual(local);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
