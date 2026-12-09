import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { gunzipSync } from 'node:zlib';
import type { NoticeSourceAttestationPolicy } from './notice-source-attestation';

const { parseTar } = createRequire(import.meta.url)('../workspace-package-payload.cjs');

export const PI_TUI_HISTORY_PACKED_BYTES = 2 * 1024 ** 2;
const EXPANDED_BYTES = 4 * 1024 ** 2;
const RELEASE = 'fb0fe823539f6d04850f6e34748c01f01f212e1f';
const DARWIN = 'fd889a2741891ee45116cb6131052d7fad220886';
const LINUX_WINDOWS = 'caf6dfe7310c2860b152ed286f83eeb19ca6631c';
const WORKFLOW = '.github/workflows/build-binaries.yml';
const PACKAGE_ROOT = 'packages/tui/';
const HISTORICAL_LICENSE_SHA256 = '0457f5bcec3b3b211605dfb5d1a49042fd638f3686a410fe099c24a25af13c48';
const GIT_ID = /^[a-f0-9]{40}$/u;

type ObjectKind = 'commit' | 'tree' | 'blob';
type FileProof = { commit: string; path: string; blob: string; bytes: number; sha256: string };
type Manifest = {
  schemaVersion: number;
  release: string;
  histories: Record<string, string[]>;
  files: FileProof[];
  objects: Record<string, ObjectKind>;
};
type ArchiveMember = { path: string; content: Buffer; type: string };

function requireProof(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error('Pi TUI native notice history: ' + reason);
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Retains originals for the exact reviewed Pi TUI release. Does not decide
 * coverage of runtime redistributables or grant release clearance. */
export function verifyPiTuiNativeNoticeHistory(
  archive: Buffer,
  policy: NoticeSourceAttestationPolicy | undefined,
  publisher: ReadonlyMap<string, Buffer>,
  signedSource: ReadonlyMap<string, Buffer>,
  availableExpandedBytes: number,
) {
  requireProof(policy?.repository === 'earendil-works/pi' && policy.commit === RELEASE &&
    policy.workflow === WORKFLOW && (policy.signingWorkflow ?? WORKFLOW) === WORKFLOW &&
    policy.ref === 'refs/tags/v1.7.0' && policy.packageName === '@earendil-works/pi-tui' &&
    policy.packageVersion === '1.7.0', 'exact verified publisher policy required');
  requireProof(archive.length > 0 && archive.length <= PI_TUI_HISTORY_PACKED_BYTES &&
    Number.isSafeInteger(availableExpandedBytes) && availableExpandedBytes > 0, 'archive budget');
  const raw = gunzipSync(archive, { maxOutputLength: Math.min(availableExpandedBytes, EXPANDED_BYTES) });
  const entries: ArchiveMember[] = parseTar(raw, { expandedBytes: raw.length, members: 2500 });
  const members = new Map(entries.map(member => [member.path, member.content]));
  requireProof(entries.every(member => member.type === 'file' && member.content.length > 0) &&
    members.size === entries.length && members.has('manifest.json'), 'bounded ordinary files required');
  const manifest = JSON.parse(members.get('manifest.json')!.toString('utf8')) as Manifest;
  members.delete('manifest.json');
  requireProof(manifest.schemaVersion === 1 && manifest.release === RELEASE &&
    manifest.objects && manifest.histories && Array.isArray(manifest.files), 'release binding');
  requireProof(members.size === Object.keys(manifest.objects).length &&
    [...members.keys()].every(name => /^objects\/[a-f0-9]{40}$/u.test(name) &&
      Object.prototype.hasOwnProperty.call(manifest.objects, name.slice('objects/'.length))), 'object inventory');

  const verified = new Set<string>();
  const object = (kind: ObjectKind, id: string) => {
    requireProof(GIT_ID.test(id) && manifest.objects[id] === kind, 'object kind');
    const bytes = members.get('objects/' + id);
    requireProof(bytes, 'object missing');
    if (!verified.has(id)) {
      const hash = createHash('sha1').update(kind + ' ' + bytes.length + '\0').update(bytes).digest('hex');
      requireProof(hash === id, 'Git object digest');
      verified.add(id);
    }
    return bytes;
  };
  const commitFields = (id: string) => object('commit', id).toString('utf8').split('\n\n', 1)[0].split('\n');
  requireProof(Object.keys(manifest.histories).length === 2, 'generation inventory');
  for (const origin of [DARWIN, LINUX_WINDOWS]) {
    const chain = manifest.histories[origin];
    requireProof(Array.isArray(chain) && chain[0] === RELEASE && chain.at(-1) === origin &&
      chain.length > 1 && chain.length === new Set(chain).size && chain.every(id => GIT_ID.test(id)), 'ancestry chain');
    for (let i = 1; i < chain.length; i++) {
      requireProof(commitFields(chain[i - 1]!).includes('parent ' + chain[i]), 'ancestry parent link');
    }
  }

  const nativeFiles = [...publisher.keys()].filter(path => path.startsWith('native/'));
  const prebuilds = nativeFiles.filter(path => path.endsWith('.node'));
  requireProof(prebuilds.length === 6 &&
    prebuilds.every(path => /^native\/(darwin|linux|win32)\/prebuilds\/\1-(arm64|x64)\/[a-z0-9-]+\.node$/u.test(path)),
  'publisher prebuild set');
  const scope = new Map<string, Set<string>>([
    [RELEASE, new Set(['LICENSE', ...nativeFiles.map(path => PACKAGE_ROOT + path)])],
    [DARWIN, new Set(['LICENSE', PACKAGE_ROOT + 'native/napi.h', PACKAGE_ROOT + 'native/clipboard.h'])],
    [LINUX_WINDOWS, new Set(['LICENSE', PACKAGE_ROOT + 'native/napi.h', PACKAGE_ROOT + 'native/clipboard.h'])],
  ]);
  for (const path of nativeFiles) {
    if (path.startsWith('native/darwin/')) scope.get(DARWIN)!.add(PACKAGE_ROOT + path);
    if (path.startsWith('native/linux/') || path.startsWith('native/win32/')) scope.get(LINUX_WINDOWS)!.add(PACKAGE_ROOT + path);
  }

  const licenseOriginals = new Map<string, Buffer>();
  for (const file of manifest.files) {
    requireProof(scope.get(file.commit)?.delete(file.path), 'file outside exact generation scope');
    const commitTree = commitFields(file.commit)[0];
    requireProof(commitTree?.startsWith('tree '), 'commit tree binding');
    let id = commitTree.slice(5);
    const parts = file.path.split('/');
    for (const [index, part] of parts.entries()) {
      const tree = object('tree', id);
      let next = 0;
      let mode: string | undefined;
      let selected: string | undefined;
      while (next < tree.length) {
        const end = tree.indexOf(0, next);
        const space = tree.indexOf(32, next);
        requireProof(space > next && end > space && end + 21 <= tree.length, 'malformed tree entry');
        if (tree.subarray(space + 1, end).equals(Buffer.from(part))) {
          requireProof(selected === undefined, 'duplicate tree path');
          mode = tree.toString('ascii', next, space);
          selected = tree.toString('hex', end + 1, end + 21);
        }
        next = end + 21;
      }
      requireProof(selected && (index === parts.length - 1 ? mode === '100644' || mode === '100755' : mode === '40000'),
        'ordinary Git path required');
      id = selected;
    }
    const bytes = object('blob', id);
    requireProof(id === file.blob && bytes.length === file.bytes && sha256(bytes) === file.sha256, 'file identity');
    const relative = file.path.slice(PACKAGE_ROOT.length);
    if (file.path === 'LICENSE') licenseOriginals.set(file.commit, bytes);
    if (file.commit === RELEASE) requireProof(signedSource.get(file.path)?.equals(bytes), 'signed release member differs');
    if (file.path !== 'LICENSE' && (file.commit === RELEASE || prebuilds.includes(relative))) {
      requireProof(publisher.get(relative)?.equals(bytes), 'publisher member differs');
    }
  }
  const historical = licenseOriginals.get(LINUX_WINDOWS);
  requireProof(historical && licenseOriginals.get(DARWIN)?.equals(historical) &&
    sha256(historical) === HISTORICAL_LICENSE_SHA256, 'original historical attribution differs');
  requireProof([...scope.values()].every(remaining => remaining.size === 0) && verified.size === members.size,
    'incomplete or extra originals');
  return { license: historical, commits: [LINUX_WINDOWS, DARWIN], expandedBytes: raw.length };
}
