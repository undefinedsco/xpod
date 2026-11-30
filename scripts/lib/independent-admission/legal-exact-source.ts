import path from 'node:path';
import { createHash } from 'node:crypto';
import type { CollectedArtifactView, DerivedSourceView } from './artifact-contract';
import { isNativeLegalMaterial } from './legal-coverage';
export interface ExactSourceGrantBinding { path: string; sourcePath: string; grantSourcePath: string }
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
function notice(name: string): boolean {
  const filename = path.posix.basename(name);
  // "notice-source-archive.ts" and notice verifier JSONL are implementation
  // inputs. They do not declare or retain license terms for sibling files.
  return /^(?:licen[cs]e|copying|notice|copyright)(?:[._-].*)?$/iu.test(filename)
    && !/\.(?:[cm]?[jt]sx?|jsonl)$/iu.test(filename);
}
const license = (name: string) => /^(?:licen[cs]e|copying)(?:[._-].*)?$/iu.test(path.posix.basename(name));
/** Pure scoped grant/retention check. Callbacks establish no custody; the gate
 * exclusively supplies its centrally collected archive and immutable Git view. */
export function inspectExactSourceGrantBinding(binding: ExactSourceGrantBinding, artifact: CollectedArtifactView, source: DerivedSourceView,
  verifyGrant: (bytes: Buffer) => boolean, declarations: (bytes: Buffer) => string[]): string[] {
  const tracked = new Set(source.trackedPaths);
  if (!tracked.has(binding.sourcePath) || !tracked.has(binding.grantSourcePath)) throw Error('Legal exact source: source/grant absent from immutable Git');
  const member = artifact.members.find(row => row.path === binding.path);
  if (!member) throw Error('Legal exact source: binding is not an actual archive member');
  if (member.bytes > 4 * 1024 ** 2) return ['Bounded exact source proof required: ' + binding.path];
  const bytes = source.readTracked(binding.sourcePath);
  if (bytes.length !== member.bytes || hash(bytes) !== member.sha256) throw Error('Legal exact source: archive file differs from declared exact source');
  const pending: string[] = [];
  if (/(?:^|\/)(?:node_modules|provenance|licenses|fixtures)(?:\/|$)/u.test(binding.path)) pending.push('Retained third-party material needs original grant scope: ' + binding.path);
  pending.push(...inspectTrackedOriginalGrant(source, artifact, binding.sourcePath, bytes, verifyGrant, declarations, binding));
  return pending;
}

/** A tracked input's grant and required original notices. The caller binds
 * the bytes to the product first, as exact files or verified compiler inputs. */
export function inspectTrackedOriginalGrant(source: DerivedSourceView, artifact: CollectedArtifactView,
  sourcePath: string, bytes: Buffer, verifyGrant: (bytes: Buffer) => boolean,
  declarations: (bytes: Buffer) => string[], binding?: ExactSourceGrantBinding): string[] {
  const pending: string[] = [];
  if (isNativeLegalMaterial(bytes)) pending.push('Native exact source requires native grant scope: ' + (binding?.path ?? sourcePath));
  for (const conflict of declarations(bytes)) pending.push(sourcePath + ': ' + conflict);
  const ancestors: string[] = []; let current = path.posix.dirname(sourcePath);
  for (;;) { ancestors.push(current); if (current === '.') break; current = path.posix.dirname(current); }
  const applicable = source.trackedPaths.filter(file => notice(file) && ancestors.includes(path.posix.dirname(file)));
  const grants = applicable.filter(license), nearestDirectory = ancestors.find(directory => grants.some(file => path.posix.dirname(file) === directory));
  const nearest = grants.filter(file => path.posix.dirname(file) === nearestDirectory);
  if (!nearest.length || (binding && !nearest.includes(binding.grantSourcePath))) pending.push('Grant does not establish nearest source scope: ' + sourcePath);
  for (const filename of applicable) {
    const original = source.readTracked(filename), digest = hash(original);
    if (!artifact.members.some(row => row.sha256 === digest && row.bytes === original.length)) pending.push('Applicable original notice is not retained: ' + filename);
  }
  for (const filename of nearest) if (!verifyGrant(source.readTracked(filename))) pending.push('Unverified custom/unknown grant or missing genuine copyright: ' + filename);
  return pending;
}
