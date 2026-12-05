import { createHash } from 'node:crypto';
import type { DerivedSourceView } from './artifact-contract';
import {
  noticeAttestationPolicy,
  type NoticeSourceAttestationPolicy,
} from '../notice-source-attestation';
import { canonicalServiceRegistryTarball, registryLegalLockEntries } from './legal-registry-originals';

const CATALOG_ROOT = 'packages/xpod-cli/licenses/javascript';
const CATALOG_PATH = CATALOG_ROOT + '/index.json';
const LOCK_PATH = 'bun.lock';
const REPOSITORY = 'earendil-works/pi';
const WORKFLOW = '.github/workflows/build-binaries.yml';
const CATALOG_MAX_BYTES = 4 * 1024 ** 2;
const LOCK_MAX_BYTES = 16 * 1024 ** 2;
const LICENSE_MAX_BYTES = 4 * 1024 ** 2;
const PACKAGE_NAME = /^@earendil-works\/[a-z0-9][a-z0-9._-]*$/u;
const PACKAGE_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.+-]+)?$/u;
const SOURCE_COMMIT = /^[a-f0-9]{40}$/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const SHA512_SRI = /^sha512-[A-Za-z0-9+/]{86}==$/u;
const PACKAGE_DIRECTORY = /^packages\/[A-Za-z0-9][A-Za-z0-9._-]*$/u;

/** Exact notice coordinates derived from the immutable catalog. This plan
 * carries no capability, authority, authorization or clearance claim. */
export interface PiDurableSdkNoticePlan {
  readonly policy: NoticeSourceAttestationPolicy;
  readonly attestationUrl: string;
  readonly licenseUrl: string;
  readonly sourceArchiveUrl: string;
  readonly packageDirectory: string;
  readonly manifestUrl: string;
  readonly noticeSha256: string;
  readonly noticeBytes: number;
}

function fail(message: string): never {
  throw new Error('Pi Durable SDK notice plan: ' + message);
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value: Record<string, unknown>, key: string, message: string): string {
  const field = value[key];
  if (typeof field !== 'string') fail(message);
  return field;
}

function readTracked(
  source: Pick<DerivedSourceView, 'trackedPaths' | 'readTracked'>,
  tracked: ReadonlySet<string>,
  path: string,
  maximum: number,
  message: string,
): Buffer {
  if (!tracked.has(path)) fail(message + ': not retained');
  const bytes = source.readTracked(path);
  if (!Buffer.isBuffer(bytes) || bytes.length < 1 || bytes.length > maximum) fail(message + ': byte budget');
  return bytes;
}

/** Select one exact `@earendil-works` catalog coordinate, cross-check it with
 * the immutable lock and retained LICENSE original, and return the fixed
 * attestation/license acquisition coordinates. Unrelated or absent packages
 * are not this planner's scope and return undefined. */
export function planPiDurableSdkNotice(
  source: Pick<DerivedSourceView, 'trackedPaths' | 'readTracked'>,
  original: { name: string; version: string; integrity: string },
): PiDurableSdkNoticePlan | undefined {
  if (!record(original)) return undefined;
  const { name } = original;
  // Only this ecosystem's entries are in scope; everything else is unrelated.
  if (typeof name !== 'string' || !name.startsWith('@earendil-works/')) return undefined;
  const { version, integrity } = original;
  if (!PACKAGE_NAME.test(name) || typeof version !== 'string' || !PACKAGE_VERSION.test(version)) {
    return undefined;
  }
  // A malformed SRI can never be the exact lock identity for a matched entry.
  if (typeof integrity !== 'string' || !SHA512_SRI.test(integrity)) fail('Unsafe catalog coordinate');
  const tracked = new Set(source.trackedPaths);

  const catalogBytes = readTracked(source, tracked, CATALOG_PATH, CATALOG_MAX_BYTES, 'Immutable catalog');
  let catalog: unknown;
  try {
    catalog = JSON.parse(catalogBytes.toString('utf8'));
  } catch {
    fail('Immutable catalog JSON invalid');
  }
  if (!record(catalog) || catalog.schemaVersion !== 1 || !Array.isArray(catalog.entries)
    || catalog.entries.length > 512) return fail('Immutable catalog schema differs');

  const matched: Record<string, unknown>[] = [];
  for (const row of catalog.entries) {
    if (record(row) && row.name === name && row.version === version) matched.push(row);
  }
  if (matched.length === 0) return undefined;
  if (matched.length !== 1) return fail('Conflicting matched catalog entries for ' + name + '@' + version);
  const entry = matched[0]!;

  const lock = readTracked(source, tracked, LOCK_PATH, LOCK_MAX_BYTES, 'Immutable lock');
  const coordinate = name + '@' + version;
  const lockIntegrity = registryLegalLockEntries(lock).get(coordinate);
  if (lockIntegrity === undefined) fail('Immutable lock entry missing for ' + coordinate);
  if (integrity !== lockIntegrity) fail('Immutable lock SRI differs for ' + coordinate);

  const provenance = entry.provenance;
  if (!record(provenance)) fail('Catalog provenance missing for ' + coordinate);
  const commit = text(provenance, 'sourceCommit', 'Catalog source commit differs for ' + coordinate);
  if (!SOURCE_COMMIT.test(commit)) fail('Catalog source commit differs for ' + coordinate);
  const packageDirectory = text(provenance, 'packageDirectory', 'Catalog package directory differs for ' + coordinate);
  if (packageDirectory.length > 128 || !PACKAGE_DIRECTORY.test(packageDirectory)) {
    fail('Unsafe catalog package directory for ' + coordinate);
  }

  const manifestUrl = 'https://registry.npmjs.org/' + name + '/' + version;
  const archiveUrl = canonicalServiceRegistryTarball(name, version);
  const attestationUrl = 'https://registry.npmjs.org/-/npm/v1/attestations/'
    + name.replace('/', '%2f') + '@' + version;
  const licenseUrl = 'https://raw.githubusercontent.com/' + REPOSITORY + '/' + commit + '/LICENSE';
  if (text(provenance, 'registryUrl', 'Catalog registry URL differs for ' + coordinate) !== manifestUrl) {
    fail('Catalog registry URL differs for ' + coordinate);
  }
  if (text(provenance, 'archiveUrl', 'Catalog archive URL differs for ' + coordinate) !== archiveUrl) {
    fail('Catalog archive URL differs for ' + coordinate);
  }
  if (text(provenance, 'sourceAttestationUrl', 'Catalog attestation URL differs for ' + coordinate) !== attestationUrl) {
    fail('Catalog attestation URL differs for ' + coordinate);
  }
  if (text(provenance, 'noticeUrl', 'Catalog license URL differs for ' + coordinate) !== licenseUrl) {
    fail('Catalog license URL differs for ' + coordinate);
  }
  const catalogIntegrity = text(provenance, 'archiveIntegrity', 'Catalog archive SRI differs for ' + coordinate);
  if (!SHA512_SRI.test(catalogIntegrity) || catalogIntegrity !== lockIntegrity) {
    fail('Catalog archive SRI differs for ' + coordinate);
  }

  if (!Array.isArray(entry.files)) fail('Retained repository LICENSE object missing for ' + coordinate);
  const licenses = entry.files.filter(row => record(row) && row.sourcePath === 'repository LICENSE');
  if (licenses.length !== 1) fail('Exactly one retained repository LICENSE object required for ' + coordinate);
  const license = licenses[0]!;
  const noticeSha256 = text(license, 'sha256', 'Retained repository LICENSE hash differs for ' + coordinate);
  if (!SHA256.test(noticeSha256)) fail('Retained repository LICENSE hash differs for ' + coordinate);
  if (license.object !== 'objects/' + noticeSha256 + '.txt') {
    fail('Retained repository LICENSE object binding differs for ' + coordinate);
  }
  const notice = readTracked(
    source,
    tracked,
    CATALOG_ROOT + '/' + license.object,
    LICENSE_MAX_BYTES,
    'Retained repository LICENSE original for ' + coordinate,
  );
  if (createHash('sha256').update(notice).digest('hex') !== noticeSha256) {
    fail('Retained repository LICENSE bytes differ for ' + coordinate);
  }

  const policy: NoticeSourceAttestationPolicy = Object.freeze({
    repository: REPOSITORY,
    commit,
    workflow: WORKFLOW,
    ref: 'refs/tags/v' + version,
    packageName: name,
    packageVersion: version,
  });
  noticeAttestationPolicy(policy);

  return Object.freeze({
    policy,
    attestationUrl,
    licenseUrl,
    sourceArchiveUrl: 'https://codeload.github.com/' + REPOSITORY + '/tar.gz/' + commit,
    packageDirectory,
    manifestUrl,
    noticeSha256,
    noticeBytes: notice.length,
  });
}
