import path from 'node:path';
import { build } from 'esbuild';
import { expect, it } from 'vitest';

// The API module is bundled on its own. A value import from the root of the CSS package pulls the
// whole server into that bundle, whose dynamic loads then fail `module release`. The one file listed
// here is narrowed by packages/xpod-api/scripts/bundle-runtime.ts; everything else imports the exact file.
it('reaches the CSS package root only through the import its bundler narrows', async () => {
  const root = path.resolve(__dirname, '../..');
  const { metafile } = await build({
    absWorkingDir: root, entryPoints: [ 'src/api/main.ts' ], outdir: '.test-data/unused', bundle: true, platform: 'node',
    packages: 'external', write: false, metafile: true, logLevel: 'silent',
  });
  const importers = Object.entries(metafile.inputs)
    .filter(([ , input ]) => input.imports.some(entry => entry.external && entry.path === '@solid/community-server'))
    .map(([ file ]) => file);
  expect(importers).toEqual([ 'src/storage/ObservableResourceStore.ts' ]);
});
