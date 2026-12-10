import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { buildScopedCssComponents } from './scoped-components';
import { cssPublicationOptions, verifyCssReleaseMaterials } from './publication';
import { cssProducerConfig } from './producer-config';
// One producer owns physical source/dependency staging for CSS and API.
import { packPhysicalModule } from '../../../scripts/lib/physical-module-archive';
import { stagePhysicalService } from '../../../scripts/lib/physical-module-stage';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const index = process.argv.indexOf('--out');
if (index < 0 || !process.argv[index + 1] || process.argv[index + 1].startsWith('--')) throw new Error('Explicit fresh --out required');
const output = path.resolve(process.argv[index + 1]);
const target = process.platform + '-' + process.arch;
const producerManifest = JSON.parse(readFileSync(path.join(repoRoot, 'packages/xpod-css/package.json'), 'utf8'));
const publication = cssPublicationOptions(process.argv.slice(2), producerManifest.version);
if (existsSync(output)) throw new Error('Physical stage output already exists');
const componentBase = path.join(repoRoot, '.test-data/css-components-build');
mkdirSync(componentBase, { recursive: true });
const componentWork = mkdtempSync(path.join(componentBase, 'owned-'));
try {
  const generated = await buildScopedCssComponents(repoRoot, path.join(componentWork, 'package'));
  const config = cssProducerConfig(repoRoot, target, generated);
  const facts = stagePhysicalService(repoRoot, output, [config.entry], {
    publication: publication.publication,
    sourceResources: ['vendor/models-without-comunica-0.2.65.tgz', 'vendor/models-0.2.65.upstream.json', 'vendor/models-0.2.65.files.json', 'vendor/repack-models.ts', 'vendor/MODELS-PACKAGING.md', 'vendor/comunica-query-sparql-stub.tgz', 'vendor/comunica-query-sparql-stub/package.json', 'vendor/comunica-query-sparql-stub/index.cjs', 'vendor/comunica-query-sparql-stub/index.mjs', 'vendor/comunica-query-sparql-stub/index.d.ts', 'vendor/comunica-query-sparql-stub/LICENSE', 'vendor/comunica-query-sparql-stub/README.md', 'vendor/comunica-query-sparql-stub/build.ts', 'scripts/module-release/stamp-repository.ts', 'scripts/module-release/local-resolutions.ts', 'package.json', 'bun.lock', 'LICENSE', 'tsconfig.json', '.componentsjs-generator-config.json', 'packages/xpod-css/package.json', 'packages/xpod-css/scripts/build-components.ts', 'packages/xpod-css/scripts/scoped-components.ts', 'packages/xpod-css/scripts/build-package.ts', 'packages/xpod-css/scripts/publication.ts', 'scripts/release-gate-evidence.cjs', 'scripts/workspace-package-consumer.cjs', 'scripts/workspace-package-pack.cjs', 'packages/xpod-css/scripts/producer-config.ts', 'packages/xpod-css/scripts/component-resources.ts', 'scripts/lib/physical-module-stage.ts', 'scripts/lib/executable-boundary.cjs', 'scripts/lib/physical-module-archive.ts', 'scripts/lib/physical-module-bins.ts', 'scripts/lib/physical-module-native.ts', 'scripts/lib/physical-module-notices.ts', 'packages/xpod-cli/src/module-catalog.ts', 'packages/xpod-cli/src/source-materials.ts', 'packages/xpod-cli/src/manifest.ts'],
    entry: config.entry, moduleId: config.moduleId, extraSourceRoots: config.extraSourceRoots,
    runtimePackages: ['@solid/community-server', '@undefineds.co/xpod-afs'],
    materializeResources: config.materializeResources,
    manifestFields: config.manifest,
    validateInputs: (inputs: string[]) => {
      const forbidden = inputs.filter(input => /^(?:src\/(?:cli\/|main\.ts|api\/main\.ts|runtime\/(?:service-entry|XpodRuntime)\.ts)|ui\/|desktop\/)/.test(input));
      if (forbidden.length) throw new Error('CSS producer contains service host/UI entry: ' + forbidden.join(','));
    },
  });
  copyFileSync(path.join(generated.metadataRoot, 'scoped-components.json'), path.join(output, 'provenance/css-scoped-components.json'));
  writeFileSync(path.join(output, 'provenance/css-resource-plan.json'), JSON.stringify({ ...config.resourcePlan, ...facts, producerVersion: producerManifest.version, installable: false,
    pending: ['Source and notices admission', 'Actual Node/Bun ModuleStore HTTP startup and cleanup'] }, null, 2) + '\n');

  // Controlled preview packaging uses the same inventory/tar authority as API.
  // Release admission remains separate and fails until original materials close.
  const archiveIndex = process.argv.indexOf('--archive');
  if (archiveIndex >= 0) {
    const archive = process.argv[archiveIndex + 1];
    if (!archive || archive.startsWith('--')) throw new Error('Explicit fresh --archive required');
    const packed = packPhysicalModule(output, path.resolve(archive), { moduleId: config.moduleId, entry: 'entry.mjs', sourceRoot: repoRoot,
      verifyReleaseMaterials: stage => verifyCssReleaseMaterials(stage, publication) });
    process.stdout.write(JSON.stringify({ ...packed, publicationMode: publication.publication.mode, status: publication.publication.mode === 'release' ? 'candidate' : 'controlled-preview', externalAdmission: 'pending', releaseAccepted: false }) + '\n');
  }

} finally {
  rmSync(componentWork, { recursive: true, force: true });
}
