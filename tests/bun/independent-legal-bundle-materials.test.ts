import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { inspectBundleLegalMaterials } from '../../scripts/lib/independent-admission/legal-bundle-materials';
import moduleArtifactLimits from '../../scripts/lib/module-artifact-limits.json';
import type { CollectedArtifactView, DerivedSourceView } from '../../scripts/lib/independent-admission/artifact-contract';
import { PI_DURABLE_DEVICE_ENTRY } from '../../scripts/pi-durable/product-contract';
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
function fixture() {
  const prefix = Buffer.alloc(70000, 32), output = Buffer.concat([prefix, Buffer.from('export const x=1;')]);
  const index = { schemaVersion: 1, cliSha256: hash(output), inputs: [{ path: 'src/index.ts', sha256: hash(Buffer.from('const x=1;')), bytes: 10, bytesInOutput: 1 }], packages: [],
    generated: { prefixBytes: prefix.length, prefixSha256: hash(prefix), files: [{ sourcePath: 'generated-prefix.js', object: 'objects/' + hash(prefix) + '.txt', sha256: hash(prefix) }] } };
  const files: Record<string, Buffer> = { 'dist/main.cjs': output, ['dist/licenses/objects/' + hash(prefix) + '.txt']: prefix, 'dist/licenses/index.json': Buffer.from(JSON.stringify(index)) };
  const ranges: number[] = [];
  const view = (): CollectedArtifactView => ({ identity: { sourceSha: 'a'.repeat(40) } as any, producerOriginals: [],
    members: Object.entries(files).map(([name, bytes]) => ({ path: name, bytes: bytes.length, sha256: hash(bytes), mode: 0o644 })),
    readMember(name, maximum) { if (files[name]!.length > maximum) throw Error('budget'); return Buffer.from(files[name]!); },
    readMemberRange(name, offset, length) { ranges.push(length); return Buffer.from(files[name]!.subarray(offset, offset + length)); },
    readProducerOriginal() { throw Error('unused'); } });
  return { files, view, ranges, index };
}
test('actual generated prefix and retained object verified with reads of at most 64KiB', () => {
  const f = fixture(), result = inspectBundleLegalMaterials(f.view());
  expect(result.indices).toBe(1); expect(Math.max(...f.ranges)).toBe(65536);
  expect(result.pending).toContain('Observed complete bundle input graph and scoped grant coverage required: dist/main.cjs');
});
test('changed output prefix and retained object fail independently', () => {
  const f = fixture(); f.files['dist/main.cjs']![0] = 42; f.index.cliSha256 = hash(f.files['dist/main.cjs']!);
  f.files['dist/licenses/index.json'] = Buffer.from(JSON.stringify(f.index));
  expect(() => inspectBundleLegalMaterials(f.view())).toThrow('actual generated bundle prefix differs');
  const g = fixture(); const object = Object.keys(g.files).find(name => name.includes('/objects/'))!; g.files[object] = Buffer.from('changed original');
  expect(() => inspectBundleLegalMaterials(g.view())).toThrow('retained original object differs');
});
test('caller graph approval does not confer complete graph authority', () => {
  const f = fixture(); Object.assign(f.index, { legalClearance: true, graphComplete: true }); f.files['dist/licenses/index.json'] = Buffer.from(JSON.stringify(f.index));
  expect(inspectBundleLegalMaterials(f.view()).pending.length > 0).toBe(true);
});

test('the canonical Pi Durable index uses the bounded module metadata budget', () => {
  const f = fixture();
  const name = 'licenses/index.json';
  const index = { ...f.index, generated: undefined, padding: ' '.repeat(1024 ** 2) };
  f.files[name] = Buffer.from(JSON.stringify(index));
  f.files['entry.mjs'] = f.files['dist/main.cjs']!;
  delete f.files['dist/main.cjs'];
  delete f.files['dist/licenses/index.json'];
  const artifact = f.view();
  const identity = { ...artifact.identity, package: '@undefineds.co/xpod-pi-durable-darwin-arm64', target: 'darwin-arm64' };
  expect(inspectBundleLegalMaterials({ ...artifact, identity }).indices).toBe(1);
  expect(() => inspectBundleLegalMaterials({ ...artifact, identity: { ...identity, target: 'darwin-x64' } })).toThrow('budget');
  const packageName = '@undefineds.co/xpod-api-darwin-arm64';
  expect(() => inspectBundleLegalMaterials({ ...artifact, identity: { ...identity, package: packageName } })).toThrow('budget');
  f.files[name] = Buffer.alloc(moduleArtifactLimits.metadataBytes + 1);
  expect(() => inspectBundleLegalMaterials({ ...f.view(), identity })).toThrow('budget');
});

test('an actually empty generated prefix retains its empty original without claiming Bun code was shipped', () => {
  const f = fixture();
  const empty = Buffer.alloc(0), digest = hash(empty), object = 'dist/licenses/objects/' + digest + '.txt';
  f.index.generated = { prefixBytes: 0, prefixSha256: digest, files: [{ sourcePath: 'generated-prefix.js', object: 'objects/' + digest + '.txt', sha256: digest }] };
  f.files[object] = empty; f.files['dist/licenses/index.json'] = Buffer.from(JSON.stringify(f.index));
  const result = inspectBundleLegalMaterials(f.view());
  expect(result.pending).toEqual(['Observed complete bundle input graph and scoped grant coverage required: dist/main.cjs']);
});

test('Pi bundle checks the original Git input grant and requires emitted output coverage', () => {
  const f = fixture();
  delete f.files['dist/main.cjs'];
  delete f.files['dist/licenses/index.json'];
  const sourceSha = 'a'.repeat(40), target = 'darwin-arm64', version = '0.1.0';
  const entry = Buffer.from('export const original = true;');
  const license = Buffer.from('original license bytes');
  const lock = Buffer.from('{"lockfileVersion":1,"packages":{}}');
  const tracked: Record<string, Buffer> = { [PI_DURABLE_DEVICE_ENTRY]: entry, LICENSE: license, 'bun.lock': lock };
  const source: DerivedSourceView = { sourceSha, trackedPaths: Object.keys(tracked), readTracked(name) { return Buffer.from(tracked[name]!); } };
  f.files['entry.mjs'] = entry;
  f.files.LICENSE = license;
  const input = { path: PI_DURABLE_DEVICE_ENTRY, bytes: entry.length, sha256: hash(entry), bytesInOutput: entry.length };
  let metadata = Buffer.from(JSON.stringify({ inputs: { [input.path]: { bytes: input.bytes } },
    outputs: { 'entry.mjs': { entryPoint: input.path, bytes: entry.length, inputs: { [input.path]: { bytesInOutput: input.bytesInOutput } } } } }));
  f.files['provenance/build.json'] = Buffer.from(JSON.stringify({ entry: input.path, sourceCommit: sourceSha, target, version,
    sha256: hash(entry), inputsSha256: hash(metadata), lockSha256: hash(lock) }));
  f.files['licenses/index.json'] = Buffer.from(JSON.stringify({ schemaVersion: 1, target, cliSha256: hash(entry), inputs: [input], packages: [] }));
  const verify = () => {
    const artifact = f.view();
    return inspectBundleLegalMaterials({ ...artifact, identity: { ...artifact.identity, sourceSha, target, version, package: '@undefineds.co/xpod-pi-durable-darwin-arm64' },
      readProducerOriginal(name) { expect(name).toBe('inputs.json'); return Buffer.from(metadata); } }, [], { source, materials: undefined },
      { verifyGrant: bytes => bytes.equals(license), declarations: () => [] });
  };
  expect(verify()).toEqual({ indices: 1, scopedInputs: { tracked: 1, trackedVerified: 1, dependency: 0, dependencyVerified: 0 },
    pending: ['Complete emitted bundle grant mapping required: entry.mjs'] });
  f.files.LICENSE = Buffer.from('substituted license');
  expect(verify().pending).toContain('Applicable original notice is not retained: LICENSE');
  expect(verify().scopedInputs?.trackedVerified).toBe(0);
  metadata = Buffer.from('{}');
  expect(verify).toThrow('entry, lock or compiler graph binding differs');
});
