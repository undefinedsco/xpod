import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  PI_DURABLE_ESBUILD_SOURCE, PI_DURABLE_ESBUILD_SOURCE_FILES, PI_DURABLE_ESBUILD_VERSION,
} from './esbuild-compiler-originals';

interface NoticeObject {
  sourcePath: string;
  object: string;
  sha256: string;
}

interface BundledPackage {
  name: string;
  version: string;
  root: string;
  declaredLicense: unknown;
  noticeStatus: string;
  files: NoticeObject[];
}

interface NoticeIndex {
  schemaVersion: number;
  target: string;
  cliSha256: string;
  inputs: { packageRoot?: string; bytesInOutput: number }[];
  packages: BundledPackage[];
  generated: { kind: string; version: string; sourceCommit: string; files: NoticeObject[] };
}

export function renderPiDurableNotice(index: Pick<NoticeIndex, 'packages' | 'generated'>): string {
  const lines = ['Xpod Pi Durable', '', 'Xpod license: LICENSE', 'Third-party notice inventory: licenses/index.json', ''];
  for (const component of index.packages) {
    lines.push(`${component.name}@${component.version}`);
    for (const file of component.files) lines.push(`  ${file.sourcePath}: licenses/${file.object}`);
  }
  lines.push(`esbuild@${index.generated.version} (generated runtime helpers)`);
  for (const file of index.generated.files) lines.push(`  ${file.sourcePath}: licenses/${file.object}`);
  return lines.join('\n') + '\n';
}

export function readPiDurableReleaseComponents(
  root: string, target: string | undefined, failures: string[],
): { name: string; version: string; license: unknown }[] {
  const read = (filename: string) => readFileSync(path.join(root, filename));
  const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
  const index: NoticeIndex = JSON.parse(read('licenses/index.json').toString());
  if (index.schemaVersion !== 1 || index.target !== target || index.cliSha256 !== hash(read('entry.mjs'))
    || !Array.isArray(index.packages) || !Array.isArray(index.inputs) || !index.generated) {
    failures.push('Pi Durable notice index does not match the packaged entry and target');
    return [];
  }

  const remaining = new Set(index.inputs.filter(row => row.bytesInOutput > 0 && row.packageRoot).map(row => row.packageRoot));
  if (remaining.size === 0) failures.push('Pi Durable notice index has no emitted dependencies');
  const roots = new Set<string>();
  const verifyObjects = (files: NoticeObject[]) => {
    for (const file of files) {
      if (!/^[a-f0-9]{64}$/.test(file.sha256) || file.object !== `objects/${file.sha256}.txt`
        || hash(read(`licenses/${file.object}`)) !== file.sha256) {
        failures.push(`Pi Durable notice object does not match its digest: ${file.sourcePath}`);
      }
    }
  };

  for (const component of index.packages) {
    if (roots.has(component.root)) failures.push(`duplicate Pi Durable bundled package: ${component.root}`);
    roots.add(component.root);
    remaining.delete(component.root);
    if (!component.name || !component.version || component.noticeStatus !== 'collected-candidates' || !component.files.length) {
      failures.push(`Pi Durable bundled package is missing its notices: ${component.root}`);
    }
    verifyObjects(component.files);
  }
  for (const root of remaining) failures.push(`Pi Durable emitted dependency missing from the notice index: ${root}`);

  const generated = index.generated;
  const compilerLicense = generated.files.find(file => file.sourcePath === 'esbuild-LICENSE.md');
  if (generated.kind !== 'esbuild' || generated.version !== PI_DURABLE_ESBUILD_VERSION
    || generated.sourceCommit !== PI_DURABLE_ESBUILD_SOURCE
    || compilerLicense?.sha256 !== PI_DURABLE_ESBUILD_SOURCE_FILES.license.sha256) {
    failures.push('Pi Durable generated helpers are missing the pinned compiler license');
  }
  verifyObjects(generated.files);
  if (!existsSync(path.join(root, 'LICENSE')) || !read('LICENSE').equals(readFileSync(new URL('../../LICENSE', import.meta.url)))) {
    failures.push('Pi Durable package is missing the Xpod license from this source');
  }
  if (read('NOTICE').toString() !== renderPiDurableNotice(index)) failures.push('Pi Durable NOTICE differs from its inventory');

  return [
    ...index.packages.map(({ name, version, declaredLicense }) => ({ name, version, license: declaredLicense })),
    { name: 'esbuild', version: generated.version, license: 'MIT' },
  ];
}
