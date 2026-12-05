import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { t as listTar, x as extractTar } from 'tar';
import { writePhysicalModuleArchive } from '../lib/physical-module-archive';
import { readPiDurableReleaseComponents, renderPiDurableNotice } from '../pi-durable/release-notices';
import { serializeReleaseSbom } from './sbom';
import { RELEASE_REPOSITORY_URL } from './stamp-repository';

/** Derive the module-release package while retaining the original candidate archive. */
export async function preparePiDurableRelease(input: string, output: string): Promise<void> {
  const members = new Map<string, number>();
  await listTar({ file: input, strict: true, onReadEntry(entry) {
    const parts = entry.path.split('/');
    if (entry.type !== 'File' || parts.shift() !== 'package' || parts.length === 0
      || parts.some(part => !part || part === '.' || part === '..' || part.includes('\\'))
      || members.has(entry.path) || typeof entry.mode !== 'number') {
      throw new Error('Invalid Pi Durable candidate archive member');
    }
    members.set(entry.path, entry.mode);
  } });
  const work = mkdtempSync(path.join(tmpdir(), 'xpod-pi-durable-release-'));
  try {
    await extractTar({ cwd: work, file: input, strict: true, preserveOwner: false });
    const root = path.join(work, 'package');
    const manifestPath = path.join(root, 'package.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const inventory = manifest.xpodModule?.files;
    if (manifest.xpodModule?.id !== 'pi-durable' || manifest.xpodModule.entry !== 'entry.mjs'
      || !Array.isArray(inventory) || inventory.length !== members.size - 1) {
      throw new Error('Unrecognized Pi Durable candidate inventory');
    }

    const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
    members.delete('package/package.json');
    for (const row of inventory) {
      const member = 'package/' + row.path;
      if (!members.has(member) || members.get(member) !== row.mode) throw new Error('Pi Durable candidate inventory member differs');
      members.delete(member);
      const filename = path.join(root, row.path);
      const bytes = readFileSync(filename);
      if (bytes.length !== row.size || hash(bytes) !== row.sha256) throw new Error('Pi Durable candidate file differs');
      chmodSync(filename, row.mode);
    }

    const notices = JSON.parse(readFileSync(path.join(root, 'licenses/index.json'), 'utf8'));
    const add = (name: string, text: string) => {
      const bytes = Buffer.from(text);
      writeFileSync(path.join(root, name), bytes, { flag: 'wx', mode: 0o644 });
      inventory.push({ path: name, size: bytes.length, sha256: hash(bytes), mode: 0o644 });
    };
    add('NOTICE', renderPiDurableNotice(notices));
    const { platform, arch } = manifest.xpodModule;
    const failures: string[] = [];
    const dependencies = readPiDurableReleaseComponents(root, `${platform}-${arch}`, failures);
    if (failures.length) throw new Error(failures.join('\n'));
    add('sbom.cdx.json', serializeReleaseSbom(manifest, dependencies));
    inventory.sort((left, right) => left.path.localeCompare(right.path));
    manifest.repository = { type: 'git', url: RELEASE_REPOSITORY_URL };
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
    writePhysicalModuleArchive(root, output);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [input, output, ...rest] = process.argv.slice(2);
  if (!input || !output || rest.length) throw new Error('Usage: prepare-pi-durable.ts <candidate.tgz> <release.tgz>');
  await preparePiDurableRelease(input, output);
}
