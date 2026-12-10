import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { build } from 'esbuild';

it('runs the injected client factory outside source in Node and Bun without Comunica', async () => {
  const repoRoot = path.resolve(import.meta.dirname, '../..');
  const base = path.join(repoRoot, '.test-data/pod-sparql-runtime');
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(path.join(base, 'suite-'));
  try {
    const outfile = path.join(root, 'runtime.mjs');
    const built = await build({
      stdin: { resolveDir: repoRoot, sourcefile: 'injected-runtime.ts', loader: 'ts', contents: `
        import { createBundledQueryEngine, ensureDrizzleSolidRuntimeConfigured } from './src/runtime/configure-drizzle-solid';
        (async () => {
          ensureDrizzleSolidRuntimeConfigured(); ensureDrizzleSolidRuntimeConfigured();
          const engine = await createBundledQueryEngine();
          if (engine.constructor.name !== 'PodSparqlEngine') throw Error('wrong injected engine');
          const context = {sources:['https://pod.example/data'],fetch:async()=>new Response('<https://ex/s> <https://ex/p> 1 .',{headers:{'content-type':'text/turtle'}})};
          const rows = await (await engine.queryBindings('SELECT ?x WHERE { ?x <https://ex/p> 1 }',context)).toArray();
          if (rows.length !== 1 || rows[0].get('x')?.value !== 'https://ex/s') throw Error('wrong SELECT result');
          if (!await engine.queryBoolean('ASK { ?s ?p ?o }',context)) throw Error('wrong ASK result');
          console.log('INJECTED_POD_ENGINE_OK');
        })().catch(e=>{console.error(e);process.exit(1)});
      ` },
      outfile, bundle: true, platform: 'node', format: 'esm', target: 'node22', external: ['bun:sqlite'], metafile: true, logLevel: 'silent',
      banner: { js: "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);" },
    });
    expect(Object.keys(built.metafile!.inputs).filter(input => input.includes('node_modules/@comunica/'))).toEqual([]);
    const profile = path.join(root, 'deny.sb');
    await writeFile(profile, `(version 1)\n(allow default)\n(deny file-read* (subpath ${JSON.stringify(path.join(repoRoot, 'src'))}) (subpath ${JSON.stringify(path.join(repoRoot, 'node_modules'))}) (subpath ${JSON.stringify(path.join(repoRoot, 'packages'))}))\n`);
    for (const runtime of ['node', 'bun']) {
      const command = process.platform === 'darwin' ? '/usr/bin/sandbox-exec' : runtime;
      const args = process.platform === 'darwin' ? ['-f', profile, runtime, outfile] : [outfile];
      const result = spawnSync(command, args, { cwd: root, encoding: 'utf8', timeout: 20_000,
        env: { ...process.env, NODE_PATH: '', TMPDIR: root } });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout.trim()).toBe('INJECTED_POD_ENGINE_OK');
    }
  } finally { await rm(root, { recursive: true, force: true }); }
}, 50_000);
