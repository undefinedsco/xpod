const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');
const { resolveNativeTarget } = require('./embedded-native-cli.cjs');
const { analyzeExecutableBoundary, assertNoExecutableInputs, assertNoExecutableMaterial } = require('./executable-boundary.cjs');

// These SDKs are loaded with native import() at request time, outside the
// Components.js closure. Preserve ESM and real native-asset package locations.
const RUNTIME_ESM_PACKAGES = [{
  name: '@earendil-works/pi-coding-agent',
  // Pi 1.6 replaced AuthStorage/ModelRegistry with ModelRuntime and pi-ai credentials.
  externals: ['@silvia-odwyer/photon-node'],
  // Xpod embeds the programmatic API, never the upstream interactive CLI.
  entries: {
    // V01 requires the built artifact to report the SDK version it actually loaded.
    'config.js': ['VERSION'],
    'core/model-runtime.js': ['ModelRuntime'],
    'core/session-manager.js': ['SessionManager'],
    'core/settings-manager.js': ['SettingsManager'],
    'core/resource-loader.js': ['DefaultResourceLoader'],
    'core/sdk.js': ['createAgentSession', 'createBashTool', 'createCodingTools', 'createEditTool',
      'createReadOnlyTools', 'createReadTool', 'createWriteTool'],
  },
}];
const RUNTIME_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.json', '.node', '.wasm', '.so', '.dylib', '.dll']);
const RUNTIME_ESM_BUILD_OPTIONS = {
  bundle: true, platform: 'node', format: 'esm', target: 'node24', logLevel: 'silent',
  minify: true, keepNames: true,
  banner: { js: "import { createRequire as __xpodCreateRequire } from 'node:module'; const require = __xpodCreateRequire(import.meta.url);" },
};
const PI_AI_PACKAGE = '@earendil-works/pi-ai';
const GATEWAY_PI_AI_SUBPATHS = ['models', 'api/anthropic-messages', 'api/openai-completions', 'api/openai-responses', 'utils/transcript'];
const GATEWAY_PI_AI_IMPORTS = GATEWAY_PI_AI_SUBPATHS.map(subpath => `${PI_AI_PACKAGE}/${subpath}`);

function copyLicenseFiles(source, target) {
  for (const name of fs.readdirSync(source)) {
    const file = path.join(source, name);
    if (/^(?:licen[cs]e|copying|copyright|notice)/iu.test(name) && fs.statSync(file).isFile()) {
      fs.copyFileSync(file, path.join(target, name));
    }
  }
}

async function stageGatewayPiAi(nodeModulesRoot, stageRoot) {
  const source = path.join(nodeModulesRoot, PI_AI_PACKAGE);
  const target = path.join(stageRoot, 'node_modules', PI_AI_PACKAGE);
  const manifest = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'));
  const entryPoints = GATEWAY_PI_AI_SUBPATHS.map(subpath => ({
    in: path.join(source, 'dist', `${subpath}.js`),
    out: subpath,
  }));
  // Request-time imports bypass the service bundle. Stage only the SDK entries
  // used by the gateway, with the same paths for bare and absolute resolution.
  const result = await esbuild.build({
    ...RUNTIME_ESM_BUILD_OPTIONS,
    entryPoints,
    outdir: path.join(target, 'dist'),
    splitting: true,
    metafile: true,
  });
  // pi-ai's `pi-ai` command is not part of any gateway import; fail the build if a
  // gateway subpath ever reaches it instead of shipping it silently.
  assertNoExecutableInputs(analyzeExecutableBoundary(source), result.metafile, PI_AI_PACKAGE);
  fs.writeFileSync(path.join(target, 'package.json'), JSON.stringify({
    name: manifest.name,
    version: manifest.version,
    license: manifest.license,
    type: 'module',
    exports: Object.fromEntries(GATEWAY_PI_AI_SUBPATHS.map(subpath => [
      `./${subpath}`, `./dist/${subpath}.js`,
    ])),
  }, null, 2));
  copyLicenseFiles(source, target);
}

function copyExternalPackages(names, optionalNames, nodeModulesRoot, stageRoot) {
  const queue = names.map(name => ({ name, optional: optionalNames.has(name) }));
  const visited = new Set();
  while (queue.length) {
    const { name, optional } = queue.shift();
    if (visited.has(name)) continue;
    const directory = path.join(nodeModulesRoot, name);
    const manifest = path.join(directory, 'package.json');
    if (!fs.existsSync(manifest)) {
      if (optional) continue;
      throw new Error(`Runtime ESM external package is missing: ${name}`);
    }
    const metadata = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    fs.cpSync(directory, path.join(stageRoot, 'node_modules', name), {
      recursive: true, dereference: true,
      filter(source) {
        const relative = path.relative(directory, source);
        if (relative.split(path.sep).some(part => ['node_modules', 'test', 'tests', 'docs', 'examples', '.git'].includes(part))) return false;
        return fs.statSync(source).isDirectory() || RUNTIME_EXTENSIONS.has(path.extname(source))
          || /^(?:licen[cs]e|copying|copyright|notice|readme)/iu.test(path.basename(source));
      },
    });
    visited.add(name);
    for (const dependency of Object.keys(metadata.dependencies ?? {})) queue.push({ name: dependency, optional: false });
    for (const dependency of Object.keys(metadata.optionalDependencies ?? {})) queue.push({ name: dependency, optional: true });
  }
}

async function stageRuntimeEsmPackages({ nodeModulesRoot, stageRoot, compileTarget }) {
  // The native runtime supports macOS/Linux only. pi-tui is bundled into the SDK
  // entry, and 1.6 no longer loads Koffi or a clipboard native module from its core.
  resolveNativeTarget(compileTarget);
  for (const declaration of RUNTIME_ESM_PACKAGES) {
    const directory = path.join(nodeModulesRoot, declaration.name);
    const metadata = JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8'));
    const target = path.join(stageRoot, 'node_modules', declaration.name);
    const main = 'dist/index.js';
    fs.mkdirSync(path.join(target, 'dist'), { recursive: true });
    // The declared library is the product. If the manifest's command entries were
    // ever reachable from these exports, the metafile check below fails the build
    // instead of silently shipping an interactive CLI inside the single file.
    const boundary = analyzeExecutableBoundary(directory);
    const result = await esbuild.build({
      stdin: {
        contents: Object.entries(declaration.entries).map(([file, names]) =>
          `export { ${names.join(', ')} } from ${JSON.stringify(path.join(directory, 'dist', file))};`).join('\n'),
        resolveDir: directory, sourcefile: 'xpod-runtime-sdk.js',
      },
      outfile: path.join(target, main),
      ...RUNTIME_ESM_BUILD_OPTIONS,
      metafile: true,
      // 1.6's SDK core imports pi-tui for terminal capability/keybinding metadata; it is
      // bundled into the single staged entry instead of shipping the interactive UI.
      external: [...declaration.externals],
    });
    assertNoExecutableInputs(boundary, result.metafile, declaration.name);
    // Only the SDK entry is shipped. Do not advertise the upstream interactive CLI
    // or non-staged subpaths. piConfig is consumed by the SDK's package discovery.
    fs.writeFileSync(path.join(target, 'package.json'), JSON.stringify({
      name: metadata.name, version: metadata.version, license: metadata.license,
      type: 'module', main, exports: { '.': `./${main}` }, piConfig: metadata.piConfig,
    }, null, 2));
    copyLicenseFiles(directory, target);
    copyExternalPackages(declaration.externals, new Set(Object.keys(metadata.optionalDependencies ?? {})), nodeModulesRoot, stageRoot);
    assertNoExecutableMaterial(target, declaration.name);
  }
  await stageGatewayPiAi(nodeModulesRoot, stageRoot);
  assertNoExecutableMaterial(path.join(stageRoot, 'node_modules', PI_AI_PACKAGE), PI_AI_PACKAGE);
}

module.exports = { GATEWAY_PI_AI_IMPORTS, stageRuntimeEsmPackages };
