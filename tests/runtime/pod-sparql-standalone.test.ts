import { readFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { build } from 'esbuild';
import { expect, it } from 'vitest';

it('bundles the client entry without Comunica or server database adapters', async () => {
  const base = path.resolve('.test-data/pod-sparql-standalone');
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(path.join(base, 'suite-'));
  try {
    const outfile = path.join(root, 'engine.mjs');
    const result = await build({
      stdin: { resolveDir: process.cwd(), sourcefile: 'pod-client-entry.ts', loader: 'ts', contents: `
        import { PodSparqlEngine } from './src/pod-sparql/PodSparqlEngine';
        (async () => {
          const engine = new PodSparqlEngine();
          const rows = await (await engine.queryBindings('SELECT ?x WHERE { ?x <https://ex/p> 1 }', {
            sources: ['https://pod.example/data'], fetch: async () => new Response('<https://ex/s> <https://ex/p> 1 .', {headers:{'content-type':'text/turtle'}})
          })).toArray();
          if (rows.length !== 1 || rows[0].get('x')?.value !== 'https://ex/s') throw Error('incorrect client result');
          console.log('POD_CLIENT_OK');
        })().catch(e => { console.error(e); process.exit(1); });
      ` },
      outfile, bundle: true, platform: 'node', format: 'esm', banner: { js: "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);" }, target: 'node22', external: ['bun:sqlite'], metafile: true, logLevel: 'silent',
    });
    const inputs = Object.keys(result.metafile!.inputs);
    expect(inputs.filter((input) => /node_modules\/(?:@comunica\/|pg\/|@electric-sql\/pglite\/)/.test(input))).toEqual([]);
    expect(inputs.some((input) => input.endsWith('RdfQueryExecutor.ts'))).toBe(true);
    expect((await readFile(outfile)).byteLength).toBeLessThan(5_000_000);
    for (const runtime of ['bun', 'node']) {
      const run = spawnSync(runtime, [outfile], { cwd: root, encoding: 'utf8', timeout: 15_000, env: { ...process.env, NODE_PATH: '', TMPDIR: root } });
      expect(run.status, run.stdout + run.stderr).toBe(0);
      expect(run.stdout.trim()).toBe('POD_CLIENT_OK');
    }
  } finally { await rm(root, { recursive: true, force: true }); }
}, 40_000);
