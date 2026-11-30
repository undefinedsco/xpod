/**
 * Byte verification for the two metadata files a Pi durable release candidate
 * owns itself. Expected bytes are reconstructed from the collected artifact and
 * the immutable source revision; actual bytes must match exactly.
 *
 * This is a pure observation. It grants no license, capability or publication
 * authority, and it never writes to the artifact or source.
 */
import { MODULE_API_VERSION, MODULE_TARGETS } from '../../../packages/xpod-cli/src/module-catalog';
import type { CollectedArtifactView, DerivedSourceView } from './artifact-contract';

const PACKAGE = 'package.json';
const PUBLICATION = 'provenance/publication.json';
const ENTRY = 'entry.mjs';
const MAX_METADATA_BYTES = 8 * 1024 ** 2;

/** Lexical (UTF-16 code unit) path order, matching the physical packer. */
function lexical(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function readMetadata(
  artifact: Pick<CollectedArtifactView, 'readMember'>,
  path: string,
): Buffer | undefined {
  try {
    return artifact.readMember(path, MAX_METADATA_BYTES);
  } catch {
    return undefined;
  }
}

/** Compare one exact byte string. Parsing only classifies the failure; the
 * accepted form is always the canonical serialization below. */
function exact(
  path: string,
  actual: Buffer | undefined,
  expected: Buffer,
  keys: readonly string[],
  nested?: { key: string; keys: readonly string[] },
): string | undefined {
  if (!actual) return path + ': missing or unreadable';
  let parsed: unknown;
  try {
    parsed = JSON.parse(actual.toString('utf8'));
  } catch {
    return path + ': invalid JSON';
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return path + ': invalid manifest object';
  const record = parsed as Record<string, unknown>;
  const sameFields = (value: object, expected: readonly string[]) => {
    const actual = Object.keys(value);
    return actual.length === expected.length && actual.every(key => expected.includes(key));
  };
  if (!sameFields(record, keys)) return path + ': unexpected or missing fields';
  if (nested) {
    const value = record[nested.key];
    if (!value || typeof value !== 'object' || Array.isArray(value)
      || !sameFields(value, nested.keys)) return path + ': unexpected or missing fields';
  }
  return actual.equals(expected) ? undefined : path + ': differs from expected bytes';
}

/** The pack-preview stage copied the root engine contract from the exact source
 * revision it built. A working-tree read is not an acceptable substitute. */
function immutableRootEngines(
  source: Pick<DerivedSourceView, 'readTracked'>,
): Record<string, string> | undefined {
  try {
    const root = JSON.parse(source.readTracked(PACKAGE).toString('utf8')) as { engines?: unknown };
    const engines = root?.engines;
    if (!engines || typeof engines !== 'object' || Array.isArray(engines)) return undefined;
    const rows = Object.entries(engines);
    if (!rows.length || rows.some(([, version]) => typeof version !== 'string')) return undefined;
    return engines as Record<string, string>;
  } catch {
    return undefined;
  }
}

function expectedPackageJson(
  artifact: Pick<CollectedArtifactView, 'identity' | 'members'>,
  source: Pick<DerivedSourceView, 'readTracked'>,
): { bytes: Buffer } | { reason: string } {
  const { identity } = artifact;
  const target = MODULE_TARGETS.find(row => `${row.platform}-${row.arch}` === identity.target);
  if (!target) return { reason: 'unknown module target identity' };
  const engines = immutableRootEngines(source);
  if (!engines) return { reason: 'immutable root engines unavailable' };
  const files = artifact.members.filter(member => member.path !== PACKAGE)
    .map(({ path, bytes, sha256, mode }) => ({ path, size: bytes, sha256, mode }))
    .sort((left, right) => lexical(left.path, right.path));
  if (files.length === artifact.members.length) return { reason: 'package.json member missing' };
  if (!files.some(member => member.path === ENTRY)) return { reason: 'entry member missing' };
  // Key order is part of the contract: pack-preview writes the identity fields
  // first and appends xpodModule afterwards, and physical-module-archive rewrites
  // that same manifest before packing.
  const expected = {
    name: identity.package,
    version: identity.version,
    private: false,
    license: 'MIT',
    type: 'module',
    engines,
    xpodModule: {
      schemaVersion: 1,
      id: 'pi-durable',
      cliApiVersion: MODULE_API_VERSION,
      platform: target.platform,
      arch: target.arch,
      entry: ENTRY,
      files,
    },
  };
  return { bytes: Buffer.from(JSON.stringify(expected, null, 2) + '\n') };
}

function expectedPublication(version: string, sourceSha: string): Buffer {
  return Buffer.from(JSON.stringify({
    schemaVersion: 1,
    mode: 'release',
    version,
    sourceCommit: sourceSha,
    status: 'candidate',
    declaredSourceClean: true,
    gateStatus: 'material-build-only',
  }, null, 2) + '\n');
}

export function inspectPiDurableOwnedMetadata(
  artifact: Pick<CollectedArtifactView, 'identity' | 'members' | 'readMember'>,
  source: Pick<DerivedSourceView, 'sourceSha' | 'readTracked'>,
): { verified: string[]; pending: string[] } {
  const verified: string[] = [];
  const pending: string[] = [];
  const { identity } = artifact;
  if (source.sourceSha !== identity.sourceSha) {
    return { verified, pending: [PACKAGE, PUBLICATION].map(path => path + ': artifact/source revision mismatch') };
  }
  const expected = expectedPackageJson(artifact, source);
  if ('reason' in expected) {
    pending.push(PACKAGE + ': ' + expected.reason);
  } else {
    const failure = exact(PACKAGE, readMetadata(artifact, PACKAGE), expected.bytes,
      ['name', 'version', 'private', 'license', 'type', 'engines', 'xpodModule'],
      { key: 'xpodModule', keys: ['schemaVersion', 'id', 'cliApiVersion', 'platform', 'arch', 'entry', 'files'] });
    if (failure) pending.push(failure); else verified.push(PACKAGE);
  }
  const publicationFailure = exact(PUBLICATION, readMetadata(artifact, PUBLICATION),
    expectedPublication(identity.version, source.sourceSha),
    ['schemaVersion', 'mode', 'version', 'sourceCommit', 'status', 'declaredSourceClean', 'gateStatus']);
  if (publicationFailure) pending.push(publicationFailure); else verified.push(PUBLICATION);
  return { verified, pending };
}
