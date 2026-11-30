import { collectedArtifactView } from './artifact-collector';
import { derivedSourceView } from './source-context';
import { installedLegalOriginalViews } from './legal-installed-originals';
import { registryLegalLockEntries } from './legal-registry-originals';
import { legalNoticeIndexLimit } from './legal-product-manifest';
import { isPiDurableConsumerProduct } from './pi-durable-consumer';
import { collectPiDurableReplayInputs, piDurableReplayCompilerOriginals } from './pi-durable-source-inputs';

/** Acquisition planning only. Neither coordinates nor this list confer custody.
 * Installed physical originals are preferred; only actual packed scopes can
 * request fixed registry acquisition. No dev dependency universe is requested. */
export function requiredRegistryLegalOriginalCoordinates(input: { artifact: unknown; source: unknown; legalSourceMaterials?: unknown }): readonly { name: string; version: string }[] {
  const artifact = collectedArtifactView(input.artifact), source = derivedSourceView(input.source);
  if (!artifact || !source || source.sourceSha !== artifact.identity.sourceSha || !source.trackedPaths.includes('bun.lock')) return [];
  const locks = registryLegalLockEntries(source.readTracked('bun.lock'));
  const installed = installedLegalOriginalViews(source, input.legalSourceMaterials, input.artifact);
  const needsSdkSignatures = isPiDurableConsumerProduct(artifact.identity);
  const required = new Map<string, { name: string; version: string }>();
  const add = (name: unknown, version: unknown, manifestSha?: string) => {
    if (typeof name !== 'string' || typeof version !== 'string' || !locks.has(name + '@' + version)) return;
    if (!needsSdkSignatures && manifestSha && installed.some(original => original.name === name && original.version === version && original.members.some(row => row.path === 'package.json' && row.sha256 === manifestSha))) return;
    required.set(name + '@' + version, { name, version });
  };
  for (const member of artifact.members) {
    if (/^provenance\/packages\/[^/]+\.json$/u.test(member.path) && member.bytes <= 1024 * 1024) {
      const row = JSON.parse(artifact.readMember(member.path, 1024 * 1024).toString());
      const manifest = artifact.members.find(member => member.path === row.path + '/package.json');
      add(row.name, row.version, manifest?.sha256);
    } else if (/(?:^|\/)licenses\/index\.json$/u.test(member.path)) {
      const maximum = legalNoticeIndexLimit(artifact.identity, member.path);
      if (member.bytes > maximum) continue;
      const index = JSON.parse(artifact.readMember(member.path, maximum).toString());
      for (const row of Array.isArray(index.packages) ? index.packages : []) add(row.name, row.version, row.packageJsonSha256);
    } else if (member.path === 'provenance/compiler.json' && member.bytes <= 65536) {
      const compiler = JSON.parse(artifact.readMember(member.path, 65536).toString());
      if (compiler.package === 'typescript') add('typescript', compiler.version);
    }
  }
  if (needsSdkSignatures) {
    for (const row of collectPiDurableReplayInputs(artifact, source)?.registry ?? []) add(row.name, row.version);
    const compiler = piDurableReplayCompilerOriginals(artifact, source);
    if (compiler) for (const original of compiler.originals) add(original.name, compiler.version);
  }
  return Object.freeze([...required.values()].map(row => Object.freeze(row)));
}
