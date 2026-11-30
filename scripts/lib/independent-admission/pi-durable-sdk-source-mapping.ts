import { createHash } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { PiDurableSdkNoticePlan } from './pi-durable-sdk-notice-plan';
import type { RegistryLegalOriginalView } from './legal-registry-originals';

type OriginalPackage = Pick<RegistryLegalOriginalView, 'members' | 'readMember'>;
const METADATA_LIMIT = 1024 * 1024;
const canonicalPath = (value: string) => Boolean(value) && !/[\u0000-\u001f\u007f\\:]/u.test(value)
  && value.split('/').every(part => part && part !== '.' && part !== '..');

function fail(message: string): never {
  throw new Error('Pi SDK source mapping: ' + message);
}

function readPackageJson(original: OriginalPackage, name: string): unknown {
  const member = original.members.find(row => row.path === name);
  if (!member || member.bytes > METADATA_LIMIT) fail('bounded original metadata required: ' + name);
  const bytes = original.readMember(name);
  if (bytes.length !== member.bytes || createHash('sha256').update(bytes).digest('hex') !== member.sha256) {
    fail('original metadata bytes differ: ' + name);
  }
  return JSON.parse(bytes.toString('utf8'));
}

/** Verify the package-directory declaration on both sides of the signed
 * archive/source relationship before applying its repository license. */
export function verifyPiDurableSdkSourceManifest(
  original: OriginalPackage,
  sourceFiles: ReadonlyMap<string, Buffer>,
  plan: PiDurableSdkNoticePlan,
): void {
  const sourcePath = plan.packageDirectory + '/package.json';
  const source = sourceFiles.get(sourcePath);
  if (!source || source.length > METADATA_LIMIT) fail('bounded exact source manifest required');
  const registry = readPackageJson(original, 'package.json') as {
    name?: unknown; version?: unknown; license?: unknown; repository?: { url?: unknown; directory?: unknown };
  } | null;
  if (registry?.name !== plan.policy.packageName || registry.version !== plan.policy.packageVersion || registry.license !== 'MIT'
    || registry.repository?.url !== 'git+https://github.com/' + plan.policy.repository + '.git'
    || registry.repository.directory !== plan.packageDirectory
    || !isDeepStrictEqual(JSON.parse(source.toString('utf8')), registry)) {
    fail('published and immutable source package manifests differ');
  }
}

/** Match an original npm source-map record against independent Git source
 * bytes. The issuer separately establishes custody and checks the applicable
 * original notice. A source map alone grants neither. */
export function readPiDurableSdkInputSource(
  original: OriginalPackage,
  sourceFiles: ReadonlyMap<string, Buffer>,
  plan: PiDurableSdkNoticePlan,
  relative: string,
): { path: string; bytes: Buffer } {
  if (relative === 'package.json') {
    verifyPiDurableSdkSourceManifest(original, sourceFiles, plan);
    const manifest = plan.packageDirectory + '/package.json';
    return { path: manifest, bytes: Buffer.from(sourceFiles.get(manifest)!) };
  }
  if (!canonicalPath(relative) || !relative.startsWith('dist/') || !relative.endsWith('.js')) {
    fail('unreviewed compiled input layout: ' + relative);
  }
  const map = readPackageJson(original, relative + '.map') as {
    version?: unknown; file?: unknown; sourceRoot?: unknown; sources?: unknown; sourcesContent?: unknown; mappings?: unknown;
  } | null;
  if (map?.version !== 3 || map.file !== path.posix.basename(relative) || map.sourceRoot !== ''
    || !Array.isArray(map.sources) || map.sources.length !== 1 || typeof map.sources[0] !== 'string'
    || !Array.isArray(map.sourcesContent) || map.sourcesContent.length !== 1 || typeof map.sourcesContent[0] !== 'string'
    || typeof map.mappings !== 'string' || !map.mappings.length) {
    fail('unsupported exact npm source map: ' + relative);
  }
  const offset = map.sources[0];
  if (!offset || offset.startsWith('/') || /[\u0000-\u001f\u007f\\:]/u.test(offset)) fail('unsafe source-map path: ' + relative);
  const sourcePath = path.posix.normalize(path.posix.join(plan.packageDirectory, path.posix.dirname(relative), offset));
  if (!canonicalPath(sourcePath) || !sourcePath.startsWith(plan.packageDirectory + '/src/')) fail('source-map scope differs: ' + relative);
  const bytes = sourceFiles.get(sourcePath);
  if (!bytes || !bytes.equals(Buffer.from(map.sourcesContent[0], 'utf8'))) fail('source-map content differs from immutable source: ' + relative);
  return { path: sourcePath, bytes: Buffer.from(bytes) };
}
