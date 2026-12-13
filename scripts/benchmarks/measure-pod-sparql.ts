/** Compare actual client bundles and installed parser/legacy-engine dependency closures. */
import { build } from 'esbuild';
import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { collectPhysicalDependencies, installedPackageRoot } from '../lib/physical-module-stage';

const root = path.resolve(import.meta.dirname, '../..');
function bytes(directory: string): number {
  return readdirSync(directory).filter(name => name !== 'node_modules').reduce((sum, name) => {
    const file = path.join(directory, name), stat = lstatSync(file);
    return sum + (stat.isSymbolicLink() ? 0 : stat.isDirectory() ? bytes(file) : stat.size);
  }, 0);
}
for (const [name, source, seeds] of [
  ['legacy', 'tests/helpers/legacyPodSparql.ts', ['@comunica/query-sparql-solid']],
  ['replacement', 'src/pod-sparql/PodSparqlEngine.ts', ['n3', 'sparqljs', 'jsonld']],
] as const) {
  const output = await build({ entryPoints: [path.join(root, source)], bundle: true, write: false,
    platform: 'node', format: 'esm', external: ['bun:sqlite'], metafile: true, logLevel: 'silent' });
  const packages = collectPhysicalDependencies(seeds.map(seed => realpathSync(installedPackageRoot(path.join(root, 'package.json'), seed))));
  console.log(JSON.stringify({ name, bundleBytes: output.outputFiles[0].contents.byteLength,
    inputCount: Object.keys(output.metafile!.inputs).length,
    comunicaInputs: Object.keys(output.metafile!.inputs).filter(file => file.includes('node_modules/@comunica/')).length,
    serverDatabaseInputs: Object.keys(output.metafile!.inputs).filter(file => /node_modules\/(?:pg\/|@electric-sql\/pglite\/)/.test(file)).length,
    installedSeedPackages: packages.size,
    installedSeedBytes: [...packages.keys()].reduce((sum, directory) => sum + bytes(directory), 0),
    note: name === 'replacement' ? 'Parser dependencies only; SQLite implementation is included in bundleBytes from the AFS standalone public entry.' : 'Full legacy engine dependency closure.',
  }));
}
