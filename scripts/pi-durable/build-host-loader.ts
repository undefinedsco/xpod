// The legacy unbundled service package omits the CLI. Compile its small
// admission library into dist, leaving third-party packages as declared edges.
import { writeFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { resolve } from 'node:path';

const result = await Bun.build({
  entrypoints: ['packages/xpod-cli/src/module-library.ts'],
  target: 'node', format: 'cjs', packages: 'external', metafile: true,
});
const output = Object.values(result.metafile?.outputs ?? {})[0];
if (!output || result.outputs.length !== 1) throw new Error('Expected one module admission library');
for (const file of Object.keys(output.inputs)) {
  if (!file.startsWith('packages/xpod-cli/src/module-') && file !== 'packages/xpod-cli/src/lib/output.ts') {
    throw new Error('Unexpected module admission source: ' + file);
  }
}
for (const dependency of output.imports) {
  if (!dependency.external || (!isBuiltin(dependency.path) && !['tar', '@undefineds.co/xpod-client'].includes(dependency.path))) {
    throw new Error('Unexpected module admission dependency: ' + dependency.path);
  }
}
writeFileSync(resolve('dist/runtime/capability-library.js'), await result.outputs[0].text());
