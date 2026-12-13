import moduleArtifactLimits from './module-artifact-limits.json';
import registryOriginalLimits from './registry-legal-original-limits.json';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';

/**
 * Registry package original parsing shared by module packaging and, until it is
 * removed, the source-registration admission (docs/retire-source-registration.md
 * §8). Pure format and identity checks over bytes the caller already holds.
 */
const { inspectTarballBuffer } = createRequire(import.meta.url)('../workspace-package-payload.cjs');
function fail(message: string): never { throw Error('Legal registry originals: ' + message); }
const digest = (bytes: Buffer, algorithm = 'sha256') => createHash(algorithm).update(bytes).digest();
export const REGISTRY_LEGAL_ORIGINAL_LIMITS = Object.freeze(registryOriginalLimits);
/** Held build originals use existing module bounds; online legal acquisition
 * retains its original smaller package/group policy without a caller override. */
export const ORIGINAL_REPRESENTATIONS=Object.freeze({
  online:Object.freeze({packed:registryOriginalLimits.packagePackedBytes,expanded:registryOriginalLimits.packageExpandedBytes,members:20000}),
  'retained-build':Object.freeze({packed:moduleArtifactLimits.shardBytes,expanded:moduleArtifactLimits.shardBytes,members:moduleArtifactLimits.members}),
});
export type OriginalRepresentation=keyof typeof ORIGINAL_REPRESENTATIONS;
type ImmutableBunLock = { lockfileVersion?: unknown; packages?: unknown; workspaces?: unknown };
/** Sole immutable lock parse (Bun JSONC trailing commas, never evaluation). */
export function parseImmutableBunLock(bytes: Buffer): { lockfileVersion: 1; packages: Record<string, unknown>; workspaces?: Record<string, unknown> } {
  const text = bytes.toString('utf8');
  // Bun lock files contain trailing commas. Remove them only outside strings.
  let clean = '', quoted = false, escaped = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (quoted) { clean += char; if (escaped) escaped = false; else if (char === '\\') escaped = true; else if (char === '"') quoted = false; continue; }
    if (char === '"') quoted = true;
    if (char === ',' && /^\s*[}\]]/u.test(text.slice(i + 1))) continue;
    clean += char;
  }
  const lock = JSON.parse(clean) as ImmutableBunLock;
  if (lock.lockfileVersion !== 1 || !lock.packages || typeof lock.packages !== 'object') fail('unsupported immutable Bun lock');
  return lock as { lockfileVersion: 1; packages: Record<string, unknown>; workspaces?: Record<string, unknown> };
}
export const REGISTRY_INTEGRITY = /^sha512-[A-Za-z0-9+/]{86}==$/u;
/** Parse Bun's JSONC data, never evaluate the immutable candidate lock. */
export function registryLegalLockEntries(bytes: Buffer): Map<string, string> {
  const lock = parseImmutableBunLock(bytes), entries = new Map<string, string>();
  for (const row of Object.values(lock.packages)) {
    if (!Array.isArray(row) || typeof row[0] !== 'string') continue;
    const integrity = row[row.length - 1];
    if (typeof integrity !== 'string' || !REGISTRY_INTEGRITY.test(integrity)) continue;
    if (entries.has(row[0]) && entries.get(row[0]) !== integrity) fail('conflicting lock identities');
    entries.set(row[0], integrity);
  }
  return entries;
}
/** Pure original-format validation. Returning these bytes never issues the
 * operational registry capability; only the fixed transport below can do so. */
export function inspectRegistryLegalArchive(identity: { name: string; version: string; integrity: string }, metadataBytes: Buffer, archive: Buffer, maximumExpanded = 32 * 1024 ** 2): { entries: any[]; manifest: any } {
  return inspectOriginalArchive(identity,metadataBytes,archive,maximumExpanded,'online');
}
export function inspectOriginalArchive(identity:{name:string;version:string;integrity:string},metadataBytes:Buffer,archive:Buffer,maximumExpanded:number,role:OriginalRepresentation):{entries:any[];manifest:any}{
  const bounds=ORIGINAL_REPRESENTATIONS[role];
  if(archive.length>bounds.packed||metadataBytes.length>registryOriginalLimits.metadataBytes||!Number.isSafeInteger(maximumExpanded)||maximumExpanded<1||maximumExpanded>bounds.expanded)fail('original parser byte budget exceeded');
  const metadata = JSON.parse(metadataBytes.toString());
  if (metadata.name !== identity.name || metadata.version !== identity.version || metadata.dist?.integrity !== identity.integrity) fail('original metadata identity differs');
  if ('sha512-' + digest(archive, 'sha512').toString('base64') !== identity.integrity) fail('original archive SRI differs');
  const inspected = inspectTarballBuffer(archive, { expandedBytes: maximumExpanded, members: bounds.members, gnuLongNames: true });
  if (inspected.manifest.name !== identity.name || inspected.manifest.version !== identity.version) fail('original archive identity differs');
  for (const row of inspected.entries) if (!row.path.startsWith('package/')) fail('registry original outside package');
  return inspected;
}
