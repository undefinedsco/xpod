import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import type { PiDurableSdkNoticePlan } from '../../scripts/lib/independent-admission/pi-durable-sdk-notice-plan';
import { readPiDurableSdkInputSource, verifyPiDurableSdkSourceManifest } from '../../scripts/lib/independent-admission/pi-durable-sdk-source-mapping';
import { assertPiDurableSdkOriginalCustody, observePiDurableSdkNoticeOriginals } from '../../scripts/lib/independent-admission/pi-durable-sdk-signed-originals';

const plan: PiDurableSdkNoticePlan = {
  policy: { packageName: '@earendil-works/example', packageVersion: '1.0.0',
    repository: 'earendil-works/pi', commit: 'a'.repeat(40), ref: 'refs/tags/v1.0.0', workflow: '.github/workflows/build-binaries.yml' },
  packageDirectory: 'packages/example', sourceArchiveUrl: '', manifestUrl: '', licenseUrl: '', attestationUrl: '',
  noticeSha256: '', noticeBytes: 0,
};
const manifest = { name: plan.policy.packageName, version: plan.policy.packageVersion, license: 'MIT',
  repository: { url: 'git+https://github.com/earendil-works/pi.git', directory: plan.packageDirectory } };
const code = 'export const value = 1;';
const sourceMap = { version: 3, file: 'example.js', sourceRoot: '', sources: ['../src/example.ts'],
  sourcesContent: [code], mappings: 'AAAA' };
const source = new Map([
  ['packages/example/package.json', Buffer.from(JSON.stringify(manifest))],
  ['packages/example/src/example.ts', Buffer.from(code)],
]);

function registry(map = sourceMap, metadata = manifest) {
  const files = new Map([
    ['package.json', Buffer.from(JSON.stringify(metadata))],
    ['dist/example.js.map', Buffer.from(JSON.stringify(map))],
  ]);
  return {
    members: [...files].map(([path, bytes]) => ({ path, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), mode: 0o644 })),
    readMember: (name: string) => Buffer.from(files.get(name)!),
  };
}

test('exact signed-package scope can match independent Git source and manifest', () => {
  const original = registry();
  verifyPiDurableSdkSourceManifest(original, source, plan);
  expect(readPiDurableSdkInputSource(original, source, plan, 'dist/example.js')).toEqual({
    path: 'packages/example/src/example.ts', bytes: Buffer.from(code),
  });
  expect(readPiDurableSdkInputSource(original, source, plan, 'package.json').path).toBe('packages/example/package.json');
});

test('source path projections, changed manifest ownership and altered original source are refused', () => {
  expect(() => readPiDurableSdkInputSource(registry({ ...sourceMap, sources: ['../../other/src/example.ts'] }),
    source, plan, 'dist/example.js')).toThrow('source-map scope differs');
  const edited = new Map(source).set('packages/example/src/example.ts', Buffer.from('changed original'));
  expect(() => readPiDurableSdkInputSource(registry(), edited, plan, 'dist/example.js')).toThrow('content differs');
  expect(() => verifyPiDurableSdkSourceManifest(registry(sourceMap, { ...manifest, license: 'ISC' }), source, plan)).toThrow('manifests differ');
});

test('detached JSON cannot issue a signed SDK original', async () => {
  expect(assertPiDurableSdkOriginalCustody({})).toBe(false);
  await expect(observePiDurableSdkNoticeOriginals({ artifact: {}, source: {}, registryOriginals: [] })).rejects.toThrow('bound Pi product and source');
});
