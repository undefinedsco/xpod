import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const stub = require('@comunica/query-sparql');
it('installs the fail-closed CSS compatibility artifact instead of the upstream engine', () => {
  expect(require('@comunica/query-sparql/package.json').xpodStub).toBe(true);
  const engine = new stub.QueryEngine();
  expect(engine).toBeInstanceOf(stub.QueryEngine);
  expect(engine.then).toBeUndefined();
  const before = stub.getStubStats().invoked;
  expect(() => engine.queryVoid('sensitive-fixture-argument')).toThrow('XPOD_COMUNICA_QUERY_STUB_CALLED');
  expect(stub.getStubStats().invoked).toBe(before + 1);
  expect(() => engine.someFutureExecutionMethod()).toThrow('XPOD_COMUNICA_QUERY_STUB_CALLED');
});
it('rejects caught stub calls at process exit in Node and Bun', async () => {
  const base = path.resolve('.test-data/comunica-stub');
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(path.join(base, 'suite-'));
  const helper = path.resolve('tests/helpers/assertNoComunicaQueryStub.cjs');
  try {
    const script = path.join(root, 'probe.cjs');
    for (const invoke of [false, true]) {
      await writeFile(script, `const {QueryEngine}=require(${JSON.stringify(require.resolve('@comunica/query-sparql'))});\nconst engine=new QueryEngine();\n${invoke ? "try{engine.queryVoid('fixture')}catch{}" : ''}\nprocess.exit(0);\n`);
      for (const runtime of ['node', 'bun']) {
        const result = spawnSync(runtime, [runtime === 'node' ? '--require' : '--preload', helper, script], { encoding: 'utf8', timeout: 10_000, env: { ...process.env, NODE_OPTIONS: '', BUN_OPTIONS: '' } });
        expect(result.status, result.stderr).toBe(invoke ? 1 : 0);
      }
    }
  } finally { await rm(root, { recursive: true, force: true }); }
}, 30_000);
