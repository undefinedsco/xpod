#!/usr/bin/env bun
/**
 * Turn a checked module tarball into the form published to npm (docs/module-publication-v2.md §3).
 *
 * The npm registry answers 503 to uploads of tens of thousands of files, which every
 * service module with bundled dependencies reaches. The published copy therefore
 * holds only `package.json` and one uncompressed inner archive with every other file;
 * `xpodModule.payload` binds its size and digest, and the CLI restores the original
 * layout before its unchanged inventory verification. Files keep their bytes and modes.
 * The package and install checks run on the original form; the install check then
 * installs this form through the released CLI.
 *
 * Usage: bun scripts/module-release/payload-pack.ts <in.tgz> <out.tgz>
 */
import { createHash } from 'node:crypto';
import { lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { c as createTar, t as listTar, x as extractTar } from 'tar';
import { MODULE_PAYLOAD_PATH } from '../../packages/xpod-cli/src/module-catalog';

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function regularFiles(root: string, relative = ''): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(path.join(root, relative), { withFileTypes: true })) {
    const name = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...regularFiles(root, name));
    else if (entry.isFile()) found.push(name);
    else throw new Error(`module member is not a regular file: ${name}`);
  }
  return found;
}

export async function packPayload(input: string, output: string): Promise<{ files: number; payloadBytes: number }> {
  const work = mkdtempSync(path.join(tmpdir(), 'xpod-payload-pack-'));
  try {
    // Keep the original member order: npm packs files only, no directory entries.
    const members: string[] = [];
    await listTar({ file: input, onReadEntry: entry => { if (entry.type === 'File') members.push(entry.path); } });
    await extractTar({ file: input, cwd: work, strict: true });
    const root = path.join(work, 'package');
    const manifestPath = path.join(root, 'package.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const module = manifest.xpodModule;
    if (!module || !Array.isArray(module.files)) throw new Error('package has no xpodModule inventory');
    if (module.payload !== undefined) throw new Error('package already carries a payload');
    // The CLI rejects any file outside the inventory, so prove the restored tree will pass.
    const inventory = new Map<string, { sha256: string; size: number }>(module.files.map((file: { path: string; sha256: string; size: number }) => [file.path, file]));
    const present = regularFiles(root).filter(name => name !== 'package.json');
    if (present.length !== inventory.size || present.includes(MODULE_PAYLOAD_PATH)) throw new Error('package files differ from the xpodModule inventory');
    for (const name of present) {
      const declared = inventory.get(name), bytes = readFileSync(path.join(root, name));
      if (!declared || declared.size !== bytes.length || declared.sha256 !== sha256(bytes)) throw new Error(`package file differs from the xpodModule inventory: ${name}`);
    }
    const order = members.map(member => member.replace(/^package\//, '')).filter(name => name !== 'package.json');
    if (order.length !== present.length) throw new Error('package archive members differ from its files');
    const payload = path.join(root, MODULE_PAYLOAD_PATH);
    // Uncompressed: the outer npm tarball is already gzip-compressed.
    await createTar({ file: payload, cwd: root, portable: true, noDirRecurse: true }, order);
    const bytes = readFileSync(payload);
    module.payload = { path: MODULE_PAYLOAD_PATH, sha256: sha256(bytes), size: lstatSync(payload).size };
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    await createTar({ gzip: true, file: output, cwd: work, portable: true, noDirRecurse: true }, ['package/package.json', `package/${MODULE_PAYLOAD_PATH}`]);
    return { files: present.length, payloadBytes: bytes.length };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [input, output, ...rest] = process.argv.slice(2);
  if (!input || !output || rest.length) {
    console.error('usage: payload-pack.ts <in.tgz> <out.tgz>');
    process.exit(64);
  }
  console.log(JSON.stringify(await packPayload(path.resolve(input), path.resolve(output))));
}
