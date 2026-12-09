import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { gunzipSync } from 'node:zlib';
import limits from './registry-legal-original-limits.json';

const { parseTar } = createRequire(import.meta.url)('../workspace-package-payload.cjs');
export const NOTICE_SOURCE_ARCHIVE_PACKED_BYTES = 16 * 1024 ** 2;
// The exact Pi 1.7 GitHub archive is larger than the general source limit.
// Only the fixed Earendil Pi source route uses this bound.
export const PI_DURABLE_NOTICE_SOURCE_ARCHIVE_PACKED_BYTES = 20 * 1024 ** 2;

/** Parse a bounded GitHub source archive and require its immutable Git
 * comment and root. This parser does not establish transport custody. */
export function inspectNoticeSourceArchive(archive: Buffer, commit: string, prefix: string, maximumExpanded: number) {
  return inspectSourceArchive(archive, commit, prefix, maximumExpanded, NOTICE_SOURCE_ARCHIVE_PACKED_BYTES);
}

export function inspectPiDurableNoticeSourceArchive(archive: Buffer, commit: string, maximumExpanded: number) {
  return inspectSourceArchive(archive, commit, 'pi-' + commit + '/', maximumExpanded,
    PI_DURABLE_NOTICE_SOURCE_ARCHIVE_PACKED_BYTES);
}

function inspectSourceArchive(
  archive: Buffer, commit: string, prefix: string, maximumExpanded: number, maximumPacked: number,
) {
  if (!/^[a-f0-9]{40}$/u.test(commit) || !new RegExp('^[A-Za-z0-9_.-]+-' + commit + '/$', 'u').test(prefix)) {
    throw new Error('Notice source archive identity differs');
  }
  if (archive.length < 1 || archive.length > maximumPacked || !Number.isSafeInteger(maximumExpanded)
    || maximumExpanded < 1 || maximumExpanded > limits.groupExpandedBytes) {
    throw new Error('Notice source archive byte budget exceeded');
  }
  const raw = gunzipSync(archive, { maxOutputLength: maximumExpanded });
  const entries = parseTar(raw, { expandedBytes: raw.length, members: 20000, gnuLongNames: true, gitArchiveCommit: commit }) as
    { path: string; content: Buffer; type: string }[];
  const members = new Map<string, Buffer>();
  for (const row of entries) {
    if (row.path === prefix.slice(0, -1) && row.type === 'directory') continue;
    if (!row.path.startsWith(prefix)) throw new Error('Notice source archive root differs');
    if (row.type === 'file') members.set(row.path.slice(prefix.length), Buffer.from(row.content));
  }
  return { members, expandedBytes: raw.length };
}


/** Verify selected regular blobs through the exact commit named in a verified publisher attestation. */
export function inspectNoticeGitObjectPaths(archive: Buffer, commit: string, maximumExpanded: number) {
  if (!/^[a-f0-9]{40}$/u.test(commit) || archive.length < 1 || archive.length > NOTICE_SOURCE_ARCHIVE_PACKED_BYTES ||
    !Number.isSafeInteger(maximumExpanded) || maximumExpanded < 1 || maximumExpanded > limits.groupExpandedBytes) {
    throw new Error('Notice Git object proof identity or byte budget differs');
  }
  const raw = gunzipSync(archive, { maxOutputLength: maximumExpanded });
  const entries = parseTar(raw, { expandedBytes: raw.length, members: 512, gnuLongNames: false }) as
    { path: string; content: Buffer; type: string }[];
  const objects = new Map(entries.map(row => [row.path, row]));
  const manifest = objects.get('manifest.json');
  if (manifest?.type !== 'file' || manifest.content.length > 64 * 1024) throw new Error('Invalid notice Git object manifest');
  const proof = JSON.parse(manifest.content.toString('utf8')) as {
    commit?: string; root?: string; paths?: Record<string, { gitBlob?: string; bytes?: number; sha256?: string }>;
  };
  if (proof?.commit !== commit || !proof.paths || typeof proof.paths !== 'object' || Array.isArray(proof.paths)) {
    throw new Error('Invalid notice Git object manifest');
  }

  const opened = new Set(['manifest.json']);
  const readObject = (id: string, type: 'commit' | 'tree' | 'blob') => {
    const name = 'objects/' + id;
    const object = objects.get(name);
    if (object?.type !== 'file' || !/^[a-f0-9]{40}$/u.test(id) ||
      createHash('sha1').update(type + ' ' + object.content.length + '\0').update(object.content).digest('hex') !== id) {
      throw new Error('Notice Git object hash differs');
    }
    opened.add(name);
    return object.content;
  };
  const commitBody = readObject(commit, 'commit');
  const root = /^tree ([a-f0-9]{40})\n/u.exec(commitBody.toString('utf8'))?.[1];
  if (!root || root !== proof.root) throw new Error('Notice Git commit root differs');

  const trees = new Map<string, Map<string, { mode: string; id: string }>>();
  const readTree = (id: string) => {
    const cached = trees.get(id);
    if (cached) return cached;
    const data = readObject(id, 'tree');
    const result = new Map<string, { mode: string; id: string }>();
    for (let cursor = 0; cursor < data.length;) {
      const space = data.indexOf(32, cursor);
      const end = space < 0 ? -1 : data.indexOf(0, space + 1);
      if (end < 0 || end + 21 > data.length) throw new Error('Invalid notice Git tree entry');
      const mode = data.subarray(cursor, space).toString('ascii');
      const bytes = data.subarray(space + 1, end);
      const name = bytes.toString('utf8');
      if (!name || name === '.' || name === '..' || name.includes('/') || !Buffer.from(name).equals(bytes) || result.has(name)) {
        throw new Error('Invalid notice Git tree path');
      }
      result.set(name, { mode, id: data.subarray(end + 1, end + 21).toString('hex') });
      cursor = end + 21;
    }
    trees.set(id, result);
    return result;
  };
  const members = new Map<string, Buffer>();
  for (const [relative, claim] of Object.entries(proof.paths)) {
    const parts = relative.split('/');
    if (parts.length > 32 || parts.some(part => !part || part === '.' || part === '..' || /[\\\x00-\x1f]/u.test(part))) {
      throw new Error('Invalid notice Git proof path');
    }
    let tree = root;
    for (const part of parts.slice(0, -1)) {
      const child = readTree(tree).get(part);
      if (child?.mode !== '40000') throw new Error('Notice Git proof directory differs');
      tree = child.id;
    }
    const blob = readTree(tree).get(parts[parts.length - 1]!);
    if (blob?.mode !== '100644' && blob?.mode !== '100755') throw new Error('Notice Git proof requires a regular blob');
    const bytes = readObject(blob.id, 'blob');
    if (claim?.gitBlob !== blob.id || claim.bytes !== bytes.length ||
      claim.sha256 !== createHash('sha256').update(bytes).digest('hex')) throw new Error('Notice Git proof blob differs');
    members.set(relative, bytes);
  }
  if (!members.size || opened.size !== entries.length) throw new Error('Unexpected notice Git proof members');
  return { members, expandedBytes: raw.length };
}
