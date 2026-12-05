import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { build, Metafile } from 'esbuild';
import { piDurableFileOrigin, piDurableTransportSource } from './build-source-contract';
import { verifyPiDurableEsbuildBuildSources } from './emitted-source-map';
import { PI_DURABLE_ESBUILD_VERSION } from './esbuild-compiler-originals';
import { normalizePiDurableEsbuildMap, omitEsbuildLinkedInputMap } from './esbuild-source-map';
import { PI_DURABLE_DEVICE_ENTRY, PI_DURABLE_EMITTED_MAP_LIMIT } from './product-contract';

const OUTPUT_DIRECTORY = '.xpod-pi-durable-build';
const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

interface Compiler {
  readonly build: typeof build;
  readonly version: string;
}

interface InputSnapshot {
  readonly path: string;
  readonly original: string;
  readonly compilerInput: string;
}

/**
 * Both the producer and its original-source replay supply their independently
 * selected compiler. This adapter does not resolve a compiler or inherit a
 * fallback from the tool environment.
 */
export async function buildPiDurableEsbuildRuntime(
  root: string,
  compiler: Compiler,
  banner: string,
  onLoad?: (file: string) => void,
): Promise<{ entry: Buffer; emittedMap: Buffer; metafile: Metafile }> {
  if (compiler.version !== PI_DURABLE_ESBUILD_VERSION) throw Error('Unsupported Pi Durable esbuild version');
  const buildRoot = await realpath(root);
  const tsconfig = path.join(buildRoot, 'tsconfig.json');
  onLoad?.(piDurableFileOrigin(buildRoot, tsconfig));
  const entryPath = path.join(buildRoot, OUTPUT_DIRECTORY, 'entry.mjs');
  const snapshots = new Map<string, InputSnapshot>();
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const result = await compiler.build({
    absWorkingDir: buildRoot, tsconfig, entryPoints: [PI_DURABLE_DEVICE_ENTRY],
    platform: 'node', format: 'esm', target: 'node22', bundle: true, write: false, metafile: true,
    outfile: entryPath, sourcemap: 'external', legalComments: 'inline',
    define: { __XPOD_PACKAGED_CAPABILITIES__: 'true' }, banner: { js: banner },
    plugins: [{
      name: 'pi-durable-canonical-source',
      setup(plugin) {
        plugin.onResolve({ filter: /^@undefineds\.co\// }, request => {
          const canonical = piDurableTransportSource(request.path);
          return canonical ? { path: path.join(buildRoot, canonical) } : undefined;
        });
        plugin.onLoad({ filter: /./, namespace: 'file' }, async input => {
          const file = piDurableFileOrigin(buildRoot, input.path);
          onLoad?.(file);
          const bytes = await readFile(input.path);
          if (bytes.length > PI_DURABLE_EMITTED_MAP_LIMIT || snapshots.has(file)) {
            throw Error('Unexpected Pi Durable compile input ' + file);
          }
          const original = decoder.decode(bytes);
          // Published JS is the bounded authority. Its link to an earlier map
          // often refers to files unavailable in the same immutable archive.
          const compilerInput = file.startsWith('node_modules/') && /\.[cm]?js$/u.test(file)
            ? omitEsbuildLinkedInputMap(original).text : original;
          snapshots.set(file, { path: file, original, compilerInput });
          if (compilerInput !== original) return { contents: compilerInput, loader: 'js', resolveDir: path.dirname(input.path) };
          return undefined;
        });
      },
    }],
  });

  const entryFile = result.outputFiles?.find(row => row.path === entryPath);
  const mapFile = result.outputFiles?.find(row => row.path === entryPath + '.map');
  const graph = result.metafile;
  const output = graph?.outputs[OUTPUT_DIRECTORY + '/entry.mjs'];
  if (!entryFile || !mapFile || result.outputFiles?.length !== 2 || !graph || !output
    || Object.keys(graph.outputs).length !== 2 || !graph.outputs[OUTPUT_DIRECTORY + '/entry.mjs.map']
    || output.entryPoint !== PI_DURABLE_DEVICE_ENTRY || output.bytes !== entryFile.contents.byteLength
    || Object.keys(graph.inputs).length !== snapshots.size) throw Error('Exact Pi Durable compiler graph required');

  const entry = Buffer.from(entryFile.contents);
  const contributing: InputSnapshot[] = [];
  const contributions: typeof output.inputs = {};
  const verified = [];
  for (const [file, input] of Object.entries(graph.inputs)) {
    const captured = snapshots.get(file);
    if (!captured) throw Error('Missing Pi Durable compiler input snapshot ' + file);
    const finalBytes = await readFile(path.join(buildRoot, file));
    if (!finalBytes.equals(Buffer.from(captured.original)) || input.bytes !== finalBytes.length) {
      throw Error('Pi Durable compiler input changed during build ' + file);
    }
    const bytesInOutput = output.inputs[file]?.bytesInOutput ?? 0;
    if (!Number.isSafeInteger(bytesInOutput) || bytesInOutput < 0) throw Error('Invalid output contribution for ' + file);
    if (bytesInOutput > 0) contributing.push(captured);
    contributions[file] = { bytesInOutput };
    verified.push({ path: file, bytes: input.bytes, sha256: sha256(finalBytes), bytesInOutput });
  }
  if (Object.keys(output.inputs).some(file => !snapshots.has(file)) || !contributions[PI_DURABLE_DEVICE_ENTRY]?.bytesInOutput) {
    throw Error('Pi Durable output contribution does not belong to the graph');
  }

  const emittedMap = normalizePiDurableEsbuildMap(Buffer.from(mapFile.contents), entry, OUTPUT_DIRECTORY, contributing);
  verifyPiDurableEsbuildBuildSources(emittedMap, verified);
  return { entry, emittedMap, metafile: { inputs: graph.inputs, outputs: { 'entry.mjs': { ...output, inputs: contributions } } } };
}
