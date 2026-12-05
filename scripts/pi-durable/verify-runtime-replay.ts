import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { collectJavascriptNotices } from '../../packages/xpod-cli/src/javascript-notices';
import { registryLegalLockEntries } from '../lib/independent-admission/legal-registry-originals';
import { buildPiDurableEsbuildRuntime } from './build-esbuild-runtime';
import { retainPiDurableEsbuildNotices } from './esbuild-bundle-notices';
import {
  loadPiDurableEsbuildCompiler, piDurableEsbuildCompilerBinding, PI_DURABLE_ESBUILD_BANNER,
} from './esbuild-compiler-originals';
import { buildPiDurableRuntime } from './build-runtime';
import { removePiDurableBuildDebugId } from './emitted-source-map';
import { PI_DURABLE_DEVICE_ENTRY, PI_DURABLE_EMITTED_MAP_LIMIT } from './product-contract';

const loads = JSON.parse(readFileSync('replay-loads.json', 'utf8')) as string[];
const expected = new Set(loads);
const observed = new Set<string>();
const root = process.cwd();
const onLoad = (file: string) => {
  if (!expected.has(file)) throw Error('Unexpected replay compiler input: ' + file);
  observed.add(file);
};
const { sourceSha, target, version, lockSha256, compiler } = JSON.parse(readFileSync('replay-identity.json', 'utf8'));
const originalMetafile = readFileSync('replay-metafile.json');
const graph = JSON.parse(originalMetafile.toString('utf8'));
const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
if (!originalMetafile.equals(Buffer.from(JSON.stringify(graph)))) throw Error('Exact compact compiler graph required');

async function compileEsbuild() {
  const lock = readFileSync('bun.lock');
  if (hash(lock) !== lockSha256) throw Error('Immutable compiler lock differs');
  const tool = loadPiDurableEsbuildCompiler(root, registryLegalLockEntries(lock));
  const built = await buildPiDurableEsbuildRuntime(root, tool.compiler, PI_DURABLE_ESBUILD_BANNER, onLoad)
    .finally(() => tool.compiler.stop());
  tool.verifyUnchanged();
  return { bytes: built.entry, mapSha256: hash(built.emittedMap), metafile: built.metafile, debugId: undefined };
}

async function compileBun() {
  const built = await buildPiDurableRuntime(root, { sourcemap: 'external', onLoad });
  const entry = built.outputs.find(row => row.kind === 'entry-point');
  const map = built.outputs.find(row => row.kind === 'sourcemap');
  if (!built.success || observed.size !== expected.size || built.outputs.length !== 2
    || !entry || !map || entry.size > PI_DURABLE_EMITTED_MAP_LIMIT || map.size > PI_DURABLE_EMITTED_MAP_LIMIT) {
    throw Error('Exact bounded Pi Durable replay did not finish');
  }
  const { entry: bytes, debugId } = removePiDurableBuildDebugId(Buffer.from(await entry.arrayBuffer()));
  observed.clear();
  const normal = await buildPiDurableRuntime(root, { onLoad });
  const normalEntry = normal.outputs[0];
  if (!normal.success || normal.outputs.length !== 1 || !normalEntry || normalEntry.size !== bytes.length
    || normalEntry.size > PI_DURABLE_EMITTED_MAP_LIMIT || !Buffer.from(await normalEntry.arrayBuffer()).equals(bytes)) {
    throw Error('Exact normal Bun bundle differs');
  }
  return { bytes, mapSha256: hash(Buffer.from(await map.arrayBuffer())), metafile: normal.metafile!, debugId };
}

if (compiler !== undefined && compiler !== 'esbuild') throw Error('Unsupported replay compiler');
const { bytes, mapSha256, metafile, debugId } = compiler === 'esbuild' ? await compileEsbuild() : await compileBun();
if (observed.size !== expected.size || !isDeepStrictEqual(graph, metafile)) throw Error('Exact normal compiler graph differs');
const entrySha256 = hash(bytes);
const noticeRoot = path.join(root, 'packages/xpod-cli/licenses/javascript');
const resultRoot = path.join(root, 'replay-output');
mkdirSync(resultRoot, { mode: 0o700 });
const replayEntry = path.join(resultRoot, 'entry.mjs');
const replayNotices = path.join(resultRoot, 'licenses');
writeFileSync(replayEntry, bytes, { flag: 'wx', mode: 0o400 });
collectJavascriptNotices({
  repoRoot: root, stageRoot: root, metafile: 'replay-metafile.json', destination: replayNotices,
  cli: replayEntry, target, bunVersion: Bun.version, supplements: noticeRoot,
  ...(compiler === 'esbuild' ? {} : { generated: path.join(noticeRoot, 'generated/1.4.2'), generatedProfile: 'pi-durable' as const }),
});
if (compiler === 'esbuild') retainPiDurableEsbuildNotices(root, replayNotices, bytes);
const noticeSha256 = hash(readFileSync(path.join(replayNotices, 'index.json')));
const inputs = metafile.inputs;
const contributions = Object.values(metafile.outputs)[0]!.inputs;
const resolutionInputs = [...observed].filter(file => !Object.hasOwnProperty.call(inputs, file)).sort().map(file => {
  const original = readFileSync(file);
  return { path: file, bytes: original.length, sha256: hash(original) };
});
const sdkRoots = new Set(Object.entries(contributions)
  .filter(([file, material]) => file.startsWith('node_modules/@earendil-works/') && material.bytesInOutput > 0)
  .map(([file]) => file.split('/').slice(1, 3).join('/')));
const packages = [...sdkRoots].sort().map(name => ({
  name, version: JSON.parse(readFileSync(path.join('node_modules', name, 'package.json'), 'utf8')).version,
}));
const harness = 'node_modules/@earendil-works/pi-durable/dist/harness/agent.js';
const buildSha256 = hash(JSON.stringify({
  entry: PI_DURABLE_DEVICE_ENTRY, target, bun: Bun.version, sha256: entrySha256, version, sourceCommit: sourceSha,
  lockSha256, inputsSha256: hash(originalMetafile), noticeIndexSha256: noticeSha256,
  ...(compiler === 'esbuild' ? { compiler: piDurableEsbuildCompilerBinding(target) } : {}),
  emittedSourceMap: { sha256: mapSha256, debugId }, resolutionInputs,
  sdk: { packages, harness, harnessSha256: hash(readFileSync(harness)), harnessBytesInOutput: contributions[harness]?.bytesInOutput },
}));
console.log(JSON.stringify({
  bytes: bytes.length,
  entrySha256, mapSha256, noticeSha256, buildSha256,
}));
