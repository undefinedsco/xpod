import { afterEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { MODULE_API_VERSION } from '../../packages/xpod-cli/src/module-catalog';
import { acquireIndependentProductInput } from '../../scripts/acquire-independent-product-input';
import { writePhysicalModuleArchive } from '../../scripts/lib/physical-module-archive';
import {
  PI_DURABLE_DEVICE_ENTRY, PI_DURABLE_EMITTED_MAP, PI_DURABLE_PRODUCER_KIND, PI_DURABLE_PRODUCT_MATERIAL_ROLE,
  PI_DURABLE_PRODUCT_WORKFLOW, piDurableProductArtifactName,
} from '../../scripts/pi-durable/product-contract';
import { projectPiDurableProductInput } from '../../scripts/project-pi-durable-product-input';
import { isCandidateVersion } from '../../scripts/pi-durable/product-version';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const sha256 = (body: Buffer) => createHash('sha256').update(body).digest('hex');
const json = (value: unknown) => Buffer.from(JSON.stringify(value) + '\n');
const sourceSha = 'a'.repeat(40);
const target = 'darwin-arm64';
const version = '0.1.0';
const packageName = '@undefineds.co/xpod-pi-durable-darwin-arm64';

test('Pi Durable version must be accepted by both the registry and ModuleStore', () => {
  for (const value of ['0.1.0', '0.1.0-rc.1']) expect(isCandidateVersion(value)).toBe(true);
  for (const value of [undefined, 'latest', 'v0.1.0', '00.1.0', '0.1.0+meta', '0.1.0-01', '0.1.0-rc--a']) {
    expect(isCandidateVersion(value)).toBe(false);
  }
});

async function fixture(options: {
  event?: string; artifactName?: string; sourceClaim?: string; logMismatch?: boolean; inputsMismatch?: boolean;
  emittedMap?: 'bound' | 'missing' | 'build-drift' | 'receipt-drift';
} = {}) {
  const event = options.event ?? 'workflow_dispatch';
  const parent = path.resolve('.test-data/pi-product-projection');
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(path.join(parent, 'case-'));
  roots.push(root);
  const stage = path.join(root, 'stage');
  mkdirSync(path.join(stage, 'licenses'), { recursive: true });
  mkdirSync(path.join(stage, 'provenance'));
  const inputs = json({ inputs: {} });
  const entry = Buffer.from('export const mock = true;\n');
  const notices = json({ packages: [] });
  const emittedMap = json({ version: 3, sources: [], mappings: '' });
  const files = {
    'entry.mjs': entry,
    'licenses/index.json': notices,
    'provenance/publication.json': json({ schemaVersion: 1, mode: 'release', status: 'candidate',
      declaredSourceClean: true, sourceCommit: options.sourceClaim ?? sourceSha, version }),
    'provenance/build.json': json({ sourceCommit: options.sourceClaim ?? sourceSha, version, target,
      sha256: sha256(entry), noticeIndexSha256: sha256(notices),
      inputsSha256: options.inputsMismatch ? '0'.repeat(64) : sha256(inputs),
      ...(options.emittedMap && { emittedSourceMap: {
        sha256: options.emittedMap === 'build-drift' ? '0'.repeat(64) : sha256(emittedMap), debugId: 'A'.repeat(32),
      } }),
    }),
  };
  for (const [name, bytes] of Object.entries(files)) writeFileSync(path.join(stage, name), bytes);
  writeFileSync(path.join(stage, 'package.json'), json({ name: packageName, version, private: false,
    xpodModule: { id: 'pi-durable', cliApiVersion: MODULE_API_VERSION, schemaVersion: 1, platform: 'darwin', arch: 'arm64',
      entry: 'entry.mjs', files: Object.entries(files).map(([path, value]) => ({
        path, size: value.length, sha256: sha256(value), mode: 0o644,
      })) } }));
  const packed = path.join(root, 'physical.tgz');
  writePhysicalModuleArchive(stage, packed);
  const archive = readFileSync(packed);
  const integrity = 'sha512-' + createHash('sha512').update(archive).digest('base64');
  const pack = { archive: '/owned/build/product.tgz', sha256: sha256(archive), integrity, members: Object.keys(files).length + 1 };
  const retained = {
    archive: { path: 'product.tgz', bytes: archive },
    inputs: { path: 'inputs.json', bytes: inputs },
    ...(options.emittedMap && options.emittedMap !== 'missing' && {
      emittedSourceMap: { path: PI_DURABLE_EMITTED_MAP, bytes: emittedMap },
    }),
    packRaw: { path: 'evidence/pack.raw.log', bytes: json(pack) },
    bunConsumer: { path: 'evidence/bun-consumer.raw.log', bytes: Buffer.from('fixture Bun consumer output\n') },
    nodeConsumer: { path: 'evidence/node-consumer.raw.log', bytes: Buffer.from('fixture Node consumer output\n') },
  };
  const references = Object.fromEntries(Object.entries(retained).map(([key, row]) => [
    key, { path: row.path, bytes: row.bytes.length, sha256: sha256(row.bytes) },
  ]));
  if (options.logMismatch) references.nodeConsumer.sha256 = '0'.repeat(64);
  if (options.emittedMap === 'receipt-drift') references.emittedSourceMap.sha256 = '0'.repeat(64);
  const repository = 'undefinedsco/xpod', runId = 42, runAttempt = 2;
  const producer = json({ schemaVersion: 1, kind: PI_DURABLE_PRODUCER_KIND, status: PI_DURABLE_PRODUCT_MATERIAL_ROLE,
    context: { repository, workflowPath: PI_DURABLE_PRODUCT_WORKFLOW,
      workflowRef: `${repository}/${PI_DURABLE_PRODUCT_WORKFLOW}@refs/heads/staging`, workflowSha: sourceSha,
      runId, runAttempt, runHeadSha: sourceSha, githubSha: sourceSha, event, actualCheckoutSha: sourceSha, target, version },
    sourceBefore: { sha: sourceSha, status: '' }, sourceAfter: { sha: sourceSha, status: '' },
    ...references, archive: { ...references.archive, integrity, members: pack.members },
    published: false, releaseQualified: false, consumerValidated: false, legalClearance: false, nativeAdmission: false,
  });
  const payload = [...Object.values(retained), { path: 'producer.receipt.json', bytes: producer }];
  const zip = path.join(root, 'original.zip');
  const made = spawnSync('python3', ['-c', [
    'import json,zipfile,base64,sys',
    "with zipfile.ZipFile(sys.argv[1],'w',zipfile.ZIP_DEFLATED) as out:",
    " for name,body in json.load(sys.stdin):out.writestr(name,base64.b64decode(body))",
  ].join('\n'), zip], { input: JSON.stringify(payload.map(item => [item.path, item.bytes.toString('base64')])) });
  if (made.status !== 0) throw new Error('Unable to construct candidate ZIP fixture');
  const bytes = readFileSync(zip), digest = sha256(bytes);
  const run = { id: runId, run_attempt: runAttempt, head_sha: sourceSha, repository: { full_name: repository },
    head_repository: { full_name: repository }, status: 'completed', conclusion: 'success', event, workflow_id: 7,
    path: PI_DURABLE_PRODUCT_WORKFLOW, run_started_at: '2026-11-15T00:00:00Z', updated_at: '2026-11-15T00:02:00Z' };
  const artifact = { id: 91, name: options.artifactName ?? piDurableProductArtifactName(target, { sourceSha, runId, runAttempt }),
    size_in_bytes: bytes.length, digest: 'sha256:' + digest, expired: false, workflow_run: { id: runId, head_sha: sourceSha },
    created_at: '2026-11-15T00:01:00Z' };
  const acquisitionRoot = path.join(root, 'acquired');
  const acquire = async () => {
    await acquireIndependentProductInput({
      schemaVersion: 1, sourceSha, runHeadSha: sourceSha, runId, runAttempt, artifactId: 91, artifactSha256: digest,
    }, acquisitionRoot, { fetch: (async input => {
      const address = String(input);
      if (address.endsWith('/attempts/2')) return Response.json(run);
      if (address.endsWith('/workflows/7')) return Response.json({ id: 7, path: PI_DURABLE_PRODUCT_WORKFLOW });
      if (address.endsWith('/artifacts/91')) return Response.json(artifact);
      if (address.endsWith('/zip')) return new Response(bytes);
      throw new Error('Unexpected fixture endpoint');
    }) as typeof fetch });
    return { acquisitionRoot, custodyReceiptSha256: sha256(readFileSync(path.join(acquisitionRoot, 'receipt.json'))) };
  };
  return { acquire, archive, emittedMap, output: path.join(root, 'projected') };
}

test('retains exact Pi library candidate bytes and leaves release admission pending', async () => {
  const f = await fixture();
  const result = await projectPiDurableProductInput(await f.acquire(), f.output);
  expect(result.identity).toEqual({
    sourceSha, package: packageName, version, target, archiveSha256: sha256(f.archive),
    integrity: 'sha512-' + createHash('sha512').update(f.archive).digest('base64'), archiveBytes: f.archive.length,
  });
  expect(result.status).toBe('projected-blocked');
  expect(result.releaseQualified).toBe(false);
  expect(result.consumerValidated).toBe(false);
  expect(readFileSync(path.join(f.output, 'product.tgz')).equals(f.archive)).toBe(true);
});

test('projects the detached map only from the exact producer ZIP member and build binding', async () => {
  const f = await fixture({ emittedMap: 'bound' });
  const result = await projectPiDurableProductInput(await f.acquire(), f.output);
  expect(readFileSync(path.join(f.output, PI_DURABLE_EMITTED_MAP))).toEqual(f.emittedMap);
  expect(result.legalClearance).toBe(false);
});

for (const [options, reason] of [
  [{ sourceClaim: 'b'.repeat(40) }, 'physical candidate provenance'],
  [{ logMismatch: true }, 'retained ZIP member: nodeConsumer'],
  [{ inputsMismatch: true }, 'physical candidate provenance'],
  [{ emittedMap: 'missing' }, 'physical candidate emitted source map differs'],
  [{ emittedMap: 'build-drift' }, 'physical candidate emitted source map differs'],
  [{ emittedMap: 'receipt-drift' }, 'retained ZIP member: emittedSourceMap'],
] as const) {
  test(`refuses changed candidate evidence ${Object.keys(options)[0]}`, async () => {
    const f = await fixture(options);
    await expect(projectPiDurableProductInput(await f.acquire(), f.output)).rejects.toThrow(reason);
    expect(existsSync(f.output)).toBe(false);
  });
}

test('refuses a pull request or an artifact name without the exact source coordinate', async () => {
  for (const options of [{ event: 'pull_request' }, { artifactName: 'pi-durable-module-products-darwin-arm64-42-2' }]) {
    const f = await fixture(options);
    await expect(f.acquire()).rejects.toThrow();
  }
});

test('candidate metadata on its own cannot issue publication material', async () => {
  const { collectModuleAdmissionArtifact } = await import('../../scripts/lib/independent-admission/artifact-collector');
  const f = await fixture();
  const input = await f.acquire();
  await expect(collectModuleAdmissionArtifact({
    module: 'pi-durable', githubOrigin: { workflowPath: PI_DURABLE_PRODUCT_WORKFLOW, sourceSha, target },
    acquisitionRoot: input.acquisitionRoot, projectionOutput: f.output,
  })).rejects.toThrow('controlled Pi Durable platform origin');
  expect(existsSync(f.output)).toBe(false);
});

interface SourceInputPlacement {
  key: string; logicalPath: string; name: string; version: string; files: Record<string, Buffer>;
}
const lockIntegrity = (name: string, version: string) =>
  'sha512-' + createHash('sha512').update(name + '@' + version).digest('base64');

function sourceInputFixture(placements: readonly SourceInputPlacement[]) {
  const packages: Record<string, unknown[]> = {};
  for (const pkg of placements) {
    packages[pkg.key] = [pkg.name + '@' + pkg.version, '', {}, lockIntegrity(pkg.name, pkg.version)];
  }
  const trackedSources = new Map<string, Buffer>([
    ['bun.lock', json({ lockfileVersion: 1, packages })],
    [PI_DURABLE_DEVICE_ENTRY, Buffer.from('export const runtime = true;')],
  ]);
  const entry = Buffer.from('bundled candidate');
  const notices: { path: string; sha256: string; bytes: number; bytesInOutput: number; packageRoot?: string }[] = [];
  // bun.lock is tracked source but never a bundler input; only real inputs
  // reach the compiler and notice graph.
  const deviceEntry = trackedSources.get(PI_DURABLE_DEVICE_ENTRY)!;
  notices.push({ path: PI_DURABLE_DEVICE_ENTRY, bytes: deviceEntry.length,
    sha256: sha256(deviceEntry), bytesInOutput: 1 });
  const packagesNotice: { root: string; name: string; version: string; inputCount: number; packageJsonSha256?: string }[] = [];
  for (const pkg of placements) {
    const rows = Object.entries(pkg.files);
    for (const [relative, bytes] of rows) {
      notices.push({ path: pkg.logicalPath + '/' + relative, bytes: bytes.length, sha256: sha256(bytes),
        bytesInOutput: 1, packageRoot: pkg.logicalPath });
    }
    packagesNotice.push({ root: pkg.logicalPath, name: pkg.name, version: pkg.version, inputCount: rows.length,
      packageJsonSha256: sha256(pkg.files['package.json']!) });
  }
  const materialize = () => {
    const graph = json({
      inputs: Object.fromEntries(notices.map(row => [row.path, { bytes: row.bytes }])),
      outputs: { 'entry.mjs': { bytes: entry.length, entryPoint: PI_DURABLE_DEVICE_ENTRY,
        inputs: Object.fromEntries(notices.map(row => [row.path, { bytesInOutput: row.bytesInOutput }])) } },
    });
    const metadata = new Map([
      ['provenance/build.json', json({ sourceCommit: sourceSha, entry: PI_DURABLE_DEVICE_ENTRY, version, target,
        sha256: sha256(entry), lockSha256: sha256(trackedSources.get('bun.lock')!), inputsSha256: sha256(graph) })],
      ['licenses/index.json', json({ target, cliSha256: sha256(entry), inputs: notices, packages: packagesNotice })],
    ]);
    const artifact = {
      identity: { sourceSha, package: packageName, version, target, archiveSha256: sha256(entry),
        integrity: 'fixture', archiveBytes: entry.length },
      members: [{ path: 'entry.mjs', bytes: entry.length, mode: 0o644, sha256: sha256(entry) }],
      readMember: (name: string) => metadata.get(name)!,
      readProducerOriginal: () => graph,
    };
    const source = { sourceSha, trackedPaths: [...trackedSources.keys()],
      readTracked: (name: string) => trackedSources.get(name)! };
    return { artifact, source };
  };
  return { materialize, materializeArgs: () => {
    const { artifact, source } = materialize();
    return [artifact, source] as const;
  }, notices, packagesNotice };
}

test('derives registry identities and exact relative input requirements', async () => {
  const { collectPiDurableSourceInputs, verifyPiDurableSourceInputs } =
    await import('../../scripts/lib/independent-admission/pi-durable-source-inputs');
  const manifest = Buffer.from('{"name":"@scope/pkg","version":"1.2.3"}\n');
  const input = Buffer.from('export const scoped = true;');
  const f = sourceInputFixture([{ key: '@scope/pkg', logicalPath: 'node_modules/@scope/pkg',
    name: '@scope/pkg', version: '1.2.3', files: { 'package.json': manifest, 'lib/index.js': input } }]);
  const { artifact, source } = f.materialize();
  expect(collectPiDurableSourceInputs(artifact, source)).toEqual({
    trackedInputs: 1, dependencyInputs: 2, lockedPackages: 1,
    registryOriginals: [{
      name: '@scope/pkg', version: '1.2.3', integrity: lockIntegrity('@scope/pkg', '1.2.3'),
      placements: [{ logicalPath: 'node_modules/@scope/pkg', manifestSha256: sha256(manifest), files: [
        { path: 'lib/index.js', bytes: input.length, sha256: sha256(input) },
        { path: 'package.json', bytes: manifest.length, sha256: sha256(manifest) },
      ] }],
    }],
  });
  // The legacy verifier shape stays exactly the three existing summary counts.
  expect(verifyPiDurableSourceInputs(artifact, source)).toEqual({
    trackedInputs: 1, dependencyInputs: 2, lockedPackages: 1,
  });
  expect(() => collectPiDurableSourceInputs(artifact, {
    ...source,
    readTracked(name) {
      return name === PI_DURABLE_DEVICE_ENTRY ? Buffer.from('changed source') : source.readTracked(name);
    },
  })).toThrow('tracked input differs');
});

test('rejects a node_modules input placed under the wrong parent or nested lock owner', async () => {
  const { collectPiDurableSourceInputs } = await import('../../scripts/lib/independent-admission/pi-durable-source-inputs');
  const files = (body: string) => ({ 'package.json': Buffer.from('{"name":"example","version":"1.0.0"}\n'),
    'index.js': Buffer.from(body) });
  const f = sourceInputFixture([
    { key: 'parent', logicalPath: 'node_modules/parent', name: 'parent', version: '2.0.0', files: files('parent') },
    { key: 'parent/example', logicalPath: 'node_modules/parent/node_modules/example',
      name: 'example', version: '1.0.0', files: files('nested') },
  ]);
  const nested = f.notices.find(row => row.path === 'node_modules/parent/node_modules/example/index.js')!;
  nested.packageRoot = 'node_modules/parent';
  expect(() => collectPiDurableSourceInputs(...f.materializeArgs())).toThrow('dependency input package placement differs');
  nested.packageRoot = 'node_modules/other';
  expect(() => collectPiDurableSourceInputs(...f.materializeArgs())).toThrow('dependency input package placement differs');
});

test('rejects a missing or malformed placement manifest SHA', async () => {
  const { collectPiDurableSourceInputs } = await import('../../scripts/lib/independent-admission/pi-durable-source-inputs');
  const build = () => sourceInputFixture([{ key: 'example', logicalPath: 'node_modules/example',
    name: 'example', version: '1.0.0', files: { 'package.json': Buffer.from('{"name":"example"}\n'),
      'index.js': Buffer.from('export const example = true;') } }]);
  for (const value of [undefined, 'f'.repeat(63), 'not-a-digest']) {
    const f = build();
    f.packagesNotice[0]!.packageJsonSha256 = value as string | undefined;
    expect(() => collectPiDurableSourceInputs(...f.materializeArgs())).toThrow('dependency package differs from exact lock placement');
  }
  const drifted = build();
  drifted.packagesNotice[0]!.packageJsonSha256 = '0'.repeat(64);
  expect(() => collectPiDurableSourceInputs(...drifted.materializeArgs()))
    .toThrow('dependency package manifest differs from exact placement');
  const omitted = build();
  omitted.packagesNotice.length = 0;
  expect(() => collectPiDurableSourceInputs(...omitted.materializeArgs()))
    .toThrow('complete dependency placements required');
});

test('keeps separate logical placements of the same registry original distinct', async () => {
  const { collectPiDurableSourceInputs } = await import('../../scripts/lib/independent-admission/pi-durable-source-inputs');
  const topManifest = Buffer.from('{"name":"example","version":"1.0.0"}\n');
  const nestedManifest = Buffer.from('{"name":"example","version":"1.0.0","installed":true}\n');
  const topFile = Buffer.from('top placement');
  const nestedFile = Buffer.from('nested placement');
  const f = sourceInputFixture([
    { key: 'example', logicalPath: 'node_modules/example', name: 'example', version: '1.0.0',
      files: { 'package.json': topManifest, 'index.js': topFile } },
    { key: 'parent', logicalPath: 'node_modules/parent', name: 'parent', version: '2.0.0',
      files: { 'package.json': Buffer.from('{"name":"parent","version":"2.0.0"}\n') } },
    { key: 'parent/example', logicalPath: 'node_modules/parent/node_modules/example',
      name: 'example', version: '1.0.0', files: { 'package.json': nestedManifest, 'index.js': nestedFile } },
  ]);
  const { artifact, source } = f.materialize();
  const result = collectPiDurableSourceInputs(artifact, source);
  const original = result.registryOriginals.find(row => row.name === 'example')!;
  expect(result.registryOriginals).toHaveLength(2);
  expect(original.integrity).toBe(lockIntegrity('example', '1.0.0'));
  expect(original.placements.map(row => row.logicalPath)).toEqual([
    'node_modules/example', 'node_modules/parent/node_modules/example',
  ]);
  expect(original.placements[0]!.manifestSha256).toBe(sha256(topManifest));
  expect(original.placements[1]!.manifestSha256).toBe(sha256(nestedManifest));
  expect(original.placements[0]!.files.find(row => row.path === 'index.js')!.sha256).toBe(sha256(topFile));
  expect(original.placements[1]!.files.find(row => row.path === 'index.js')!.sha256).toBe(sha256(nestedFile));
});

test('derives an exact locked placement for a resolver-only package', async () => {
  const { collectPiDurableReplayInputs } = await import('../../scripts/lib/independent-admission/pi-durable-source-inputs');
  const { artifact, source } = sourceInputFixture([]).materialize();
  const bytes = source.readTracked(PI_DURABLE_DEVICE_ENTRY);
  const lock = json({ lockfileVersion: 1, packages: {
    'only-resolves': ['only-resolves@1.0.0', '', {}, lockIntegrity('only-resolves', '1.0.0')],
  } });
  const debugId = 'A'.repeat(32);
  const map = json({ version: 3, sources: [PI_DURABLE_DEVICE_ENTRY], sourcesContent: [bytes.toString()],
    mappings: 'AAAA', debugId, names: [] });
  const path = 'node_modules/only-resolves/index.js';
  const resolver = { path, bytes: 4, sha256: sha256(Buffer.from('void')) };
  const scoped = { ...source, readTracked: (name: string) => name === 'bun.lock' ? lock : source.readTracked(name) };
  const recollect = (resolutionInputs: unknown) => collectPiDurableReplayInputs({
    ...artifact,
    readMember(name: string) {
      const value = artifact.readMember(name);
      if (name !== 'provenance/build.json') return value;
      return json({ ...JSON.parse(value.toString()), lockSha256: sha256(lock),
        emittedSourceMap: { sha256: sha256(map), debugId }, resolutionInputs });
    },
    readProducerOriginal(name: string) {
      return name === PI_DURABLE_EMITTED_MAP ? map : artifact.readProducerOriginal();
    },
  }, scoped);
  expect(recollect([resolver])?.registry).toEqual([{
    name: 'only-resolves', version: '1.0.0', integrity: lockIntegrity('only-resolves', '1.0.0'),
    placements: [{ logicalPath: 'node_modules/only-resolves', files: [{ ...resolver, path: 'index.js' }] }],
  }]);
  expect(recollect(undefined)).toBeUndefined();
  expect(() => recollect([resolver, resolver])).toThrow('invalid resolver-only input inventory');
  expect(() => recollect([{ ...resolver, path: 'node_modules/unlocked/index.js' }])).toThrow('resolver-only package placement differs');
  expect(() => recollect([{ ...resolver, path: 'node_modules/only-resolves/../index.js' }])).toThrow('invalid resolver-only input inventory');
  expect(() => recollect([{ ...resolver, path: PI_DURABLE_DEVICE_ENTRY }])).toThrow('invalid resolver-only input inventory');
});

test('observed Pi producer workflow and fixed source bindings match reviewed bytes', async () => {
  const { PI_DURABLE_ORIGIN_POLICY } = await import('../../scripts/lib/independent-admission/pi-durable-origin-policy');
  // The registered workflow digest is history; editing the workflow is not a test failure
  // (docs/retire-source-registration.md).
  const packer = 'scripts/pi-durable/pack-preview.ts';
  const emittedMap = 'scripts/pi-durable/emitted-source-map.ts';
  const currentPackerSha = sha256(readFileSync(packer));
  const [legacy, mapped, replay, esbuild, previous, current] = PI_DURABLE_ORIGIN_POLICY.sourceBindingGroups;
  expect(legacy.selectors[0].sha256).not.toBe(currentPackerSha);
  expect(legacy.sourceBindings.map<string>(row => row.path)).not.toContain(emittedMap);
  expect(mapped.sourceBindings.map<string>(row => row.path)).not.toContain('scripts/pi-durable/build-runtime.ts');
  expect(current.selectors).toEqual([{ path: packer, sha256: currentPackerSha }]);
  const { selectGitHubSourceBindingGroup, sourceBindingKey } =
    await import('../../scripts/lib/independent-admission/github-source-binding-groups');
  const [catalogue] = current.secondarySelectors;
  const historicalCatalogue = esbuild.sourceBindings.find(row => row.path === catalogue.path)!;
  expect(catalogue.sha256).not.toBe(historicalCatalogue.sha256);
  for (const [recipe, original] of [
    [esbuild, historicalCatalogue], [previous, previous.secondarySelectors[0]], [current, catalogue],
  ] as const) {
    const observed = new Map([...recipe.selectors, original].map(row => [sourceBindingKey(row), row.sha256]));
    expect(selectGitHubSourceBindingGroup(PI_DURABLE_ORIGIN_POLICY.sourceBindingGroups, observed)).toBe(recipe);
  }

  expect(current.sourceBindings.map(row => row.path)).toContain(emittedMap);
  expect(replay.sourceBindings.map<string>(row => row.path)).toContain('scripts/pi-durable/build-runtime.ts');
  expect(replay.selectors[0].sha256).not.toBe(currentPackerSha);
  expect(current.sourceBindings.map<string>(row => row.path)).toContain('scripts/pi-durable/build-esbuild-runtime.ts');
  expect(current.sourceBindings.map<string>(row => row.path)).toContain('scripts/pi-durable/esbuild-original/0.28.1/runtime.go');
  expect(current.sourceBindings.map(row => row.path)).toContain('scripts/pi-durable/record-product.ts');
  // Registered bytes no longer have to match the working tree (docs/retire-source-registration.md):
  // the staging commit is the source authority, so editing a bound file is not a test failure.
  const { observeModuleProductGitHubOrigin } = await import('../../scripts/lib/independent-admission/github-origin');
  await expect(observeModuleProductGitHubOrigin({
    schemaVersion: 1, sourceSha, runHeadSha: sourceSha, runId: 42, runAttempt: 2, artifactId: 91, artifactSha256: 'a'.repeat(64),
  }, 'pi-durable', 'win32-x64')).rejects.toThrow('Unsupported Pi Durable product target');
});

test('the pinned replay compiler rejects build-time macros before execution', () => {
  const parent = path.resolve('.test-data/pi-product-projection');
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(path.join(parent, 'macro-'));
  roots.push(root);
  const macro = 'src/api/runs/macro.ts';
  const fixtureEntry = path.join(root, PI_DURABLE_DEVICE_ENTRY);
  mkdirSync(path.dirname(fixtureEntry), { recursive: true });
  writeFileSync(path.join(root, macro), 'export function value() { throw Error("FIXTURE_MACRO_EXECUTED"); }');
  writeFileSync(fixtureEntry, "import { value } from './macro.ts' with { type: 'macro' }; export const result = value();");
  writeFileSync(path.join(root, 'replay-loads.json'), json([PI_DURABLE_DEVICE_ENTRY, macro]));
  writeFileSync(path.join(root, 'replay-identity.json'), json({ sourceSha, target, version, lockSha256: '0'.repeat(64) }));
  writeFileSync(path.join(root, 'replay-metafile.json'), '{}');
  writeFileSync(path.join(root, 'replay-bunfig.toml'), '');
  const replay = path.resolve('scripts/pi-durable/verify-runtime-replay.ts');
  const result = spawnSync(process.execPath, ['--no-env-file', '--no-install', '--config=replay-bunfig.toml', replay], {
    cwd: root, encoding: 'utf8',
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('Macros are disabled');
  expect(result.stderr).not.toContain('FIXTURE_MACRO_EXECUTED');
});

test('acquires exact esbuild originals separately for producer and replay targets', async () => {
  const { piDurableReplayCompilerOriginals } = await import('../../scripts/lib/independent-admission/pi-durable-source-inputs');
  const { piDurableEsbuildCompilerBinding } = await import('../../scripts/pi-durable/esbuild-compiler-originals');
  const hostTarget = process.platform + '-' + process.arch;
  const target = process.platform === 'darwin' ? 'linux-arm64' : 'darwin-arm64';
  const compiler = piDurableEsbuildCompilerBinding(target);
  const emittedSourceMap = { sha256: 'a'.repeat(64) };
  const identity = { sourceSha, package: packageName, version, target, archiveSha256: 'b'.repeat(64),
    integrity: 'fixture', archiveBytes: 1 };
  const view = { identity, readMember: () => json({ target, compiler, emittedSourceMap }) };
  const lock = readFileSync('bun.lock');
  const source = { sourceSha, readTracked: () => lock };

  const plan = piDurableReplayCompilerOriginals(view, source);
  expect(plan?.version).toBe('0.28.1');
  expect(plan?.originals.map(row => row.name)).toEqual(['esbuild', '@esbuild/' + target, '@esbuild/' + hostTarget]);
  expect(piDurableReplayCompilerOriginals({ ...view, readMember: () => json({
    target, emittedSourceMap: { ...emittedSourceMap, debugId: 'A'.repeat(32) },
  }) }, source)).toBeUndefined();
  expect(() => piDurableReplayCompilerOriginals({ ...view, identity: { ...identity, target: hostTarget } }, source))
    .toThrow('compiler target differs from physical package');
  const forged = Buffer.from(lock.toString().replace(compiler.executable.integrity, 'sha512-' + 'A'.repeat(86) + '=='));
  expect(() => piDurableReplayCompilerOriginals(view, { ...source, readTracked: () => forged }))
    .toThrow('Pi Durable compiler lock original differs');
});
