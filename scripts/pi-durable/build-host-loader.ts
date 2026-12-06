// The legacy unbundled service package omits the CLI. Compile its small
// admission library into dist, leaving third-party packages as declared edges.
//
// The Pi durable device library also needs its own ESM file in dist: its Pi
// packages (@earendil-works/chord, pi-durable) are ESM-only, so the CommonJS
// that tsc emits cannot require them. InstalledPiDurableModule imports this file
// natively; bundled hosts (the API module, the desktop) bundle the source instead.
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

const device = await Bun.build({
  entrypoints: ['src/api/runs/PiDurableDeviceModule.ts'],
  target: 'node', format: 'esm', packages: 'external', metafile: true,
});
if (!device.success || device.outputs.length !== 1) throw new Error('Expected one Pi durable device library');
// Node's ESM loader requires an attribute on a JSON import; Bun accepts it too.
const deviceSource = await device.outputs[0].text();
const sdkManifest = /^(import \w+ from "@earendil-works\/pi-durable\/package\.json");$/gmu;
if ([...deviceSource.matchAll(sdkManifest)].length !== 1) throw new Error('Expected one Pi durable SDK manifest import');
const deviceFile = resolve('dist/api/runs/pi-durable-device.mjs');
writeFileSync(deviceFile, deviceSource.replace(sdkManifest, '$1 with { type: "json" };'));
// Load it natively once, so a broken ESM build fails here instead of in a live Task.
const loaded = await import(deviceFile);
if (typeof loaded.openPiDurableDevice !== 'function') throw new Error('Pi durable device library does not export openPiDurableDevice');
