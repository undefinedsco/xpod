#!/usr/bin/env bun
/**
 * Move a module's build evidence out of the package users install (docs/module-publication-v2.md
 * §10.7 P14). Runs after check-package and dependency-form saw the complete package.
 *
 * The runtime package keeps the program, its licence texts (LICENSE, NOTICE, provenance/terms)
 * and an inventory of what remains. The source archive and the remaining provenance go to
 * `<package>-materials` at the same version, published with the same provenance; NOTICE names it.
 * Only modules whose check report lists no source-offer dependency qualify: their licences
 * require the notices, not the source, to travel with the program.
 *
 * Usage: bun scripts/module-release/split-materials.ts <module.tgz> --module <id> --materials <out.tgz>
 *   rewrites <module.tgz> in place.
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { c as createTar } from 'tar';
import { RELEASE_TAR_MTIME } from './stamp-repository';

/**
 * What moves, and which notice names the companion, per module. Data, not branches.
 * - API keeps third-party notices in NOTICE and provenance/terms; its provenance/packages
 *   records are inventories, not licence texts.
 * - AFS keeps every licence text under licenses/ and LICENSES.txt; sources/ and the top-level
 *   provenance/ are source archives and build evidence. Its only source-offer crate
 *   (option-ext, MPL-2.0) stays obtainable from the companion at the same version.
 * - CSS records the TypeScript compiler that emitted dist/ under provenance/compiler-originals;
 *   only its LICENSE.txt and ThirdPartyNoticeText.txt stay beside the program. CSS ships no
 *   NOTICE, so one is created that names those texts and the companion.
 */
export const MATERIAL_RULES: Record<string, { move: RegExp[]; notice: string; createNotice?: string }> = {
  api: { move: [/^source\//u, /^provenance\/(?!terms\/)/u], notice: 'NOTICE' },
  afs: { move: [/^sources\//u, /^provenance\//u], notice: 'LICENSES.txt' },
  css: {
    move: [/^source\//u, /^provenance\/(?!compiler-originals\/typescript\/(?:LICENSE\.txt|ThirdPartyNoticeText\.txt)$)/u],
    notice: 'NOTICE',
    createNotice: 'dist/ is emitted by the TypeScript compiler; its licence and third-party notices are\n'
      + 'provenance/compiler-originals/typescript/LICENSE.txt and ThirdPartyNoticeText.txt.\n',
  },
};

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function files(root: string, relative = ''): string[] {
  return readdirSync(path.join(root, relative), { withFileTypes: true }).flatMap(entry => {
    const name = relative ? `${relative}/${entry.name}` : entry.name;
    return entry.isDirectory() ? files(root, name) : [name];
  });
}

export async function splitMaterials(tarball: string, module: string, materialsOut: string): Promise<{ moved: number; kept: number; materials: string }> {
  const rule = MATERIAL_RULES[module];
  if (!rule) throw new Error(`no material rules for module ${module}`);
  const rules = rule.move;
  const scratch = mkdtempSync(path.join(tmpdir(), 'xpod-split-materials-'));
  try {
    const unpacked = path.join(scratch, 'runtime');
    mkdirSync(unpacked);
    const result = spawnSync('tar', ['-xzf', tarball, '-C', unpacked], { encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`cannot unpack ${tarball}: ${result.stderr}`);
    const runtime = path.join(unpacked, 'package');
    const manifest = JSON.parse(readFileSync(path.join(runtime, 'package.json'), 'utf8'));
    if (manifest.xpodModule?.id !== module) throw new Error(`${tarball} is not the ${module} module`);
    const materialsName = `${manifest.name}-materials`;

    const materials = path.join(scratch, 'materials', 'package');
    const moved = files(runtime).filter(name => rules.some(rule => rule.test(name)));
    if (!moved.length) throw new Error(`${module} package has nothing to move`);
    if (moved.some(name => /^(provenance\/terms|licenses|platforms)\//u.test(name) || /^LICENSE/u.test(name)
      || [rule.notice, 'NOTICE', 'package.json'].includes(name))) {
      throw new Error('licence texts, platform material and the manifest stay with the program');
    }
    for (const name of moved) {
      mkdirSync(path.dirname(path.join(materials, name)), { recursive: true });
      renameSync(path.join(runtime, name), path.join(materials, name));
    }

    // NOTICE names the companion so the evidence stays one exact coordinate away.
    const notice = path.join(runtime, rule.notice);
    const created = !existsSync(notice);
    if (created && !rule.createNotice) throw new Error(`${module} package has no ${rule.notice}`);
    if (created) writeFileSync(notice, rule.createNotice!);
    const pointer = `\nBuild evidence and the source archive of this release are published separately as\n${materialsName}@${manifest.version} (same version, same npm provenance).\n`;
    writeFileSync(notice, readFileSync(notice, 'utf8').replace(/\n*$/u, '\n') + pointer);
    const movedSet = new Set(moved);
    const inventory = (manifest.xpodModule.files as { path: string; sha256: string; size: number; mode: number }[])
      .filter(row => !movedSet.has(row.path))
      .map(row => {
        if (row.path !== rule.notice) return row;
        const bytes = readFileSync(notice);
        return { ...row, sha256: sha256(bytes), size: bytes.length };
      });
    if (created) {
      const bytes = readFileSync(notice);
      inventory.push({ path: rule.notice, sha256: sha256(bytes), size: bytes.length, mode: 0o644 });
    }
    const present = new Set(files(runtime).filter(name => name !== 'package.json'));
    if (inventory.length !== present.size || inventory.some(row => !present.has(row.path))) {
      throw new Error('runtime inventory does not match the files that remain');
    }
    manifest.xpodModule = { ...manifest.xpodModule, files: inventory };
    writeFileSync(path.join(runtime, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');

    copyFileSync(path.join(runtime, 'LICENSE'), path.join(materials, 'LICENSE'));
    writeFileSync(path.join(materials, 'package.json'), JSON.stringify({
      name: materialsName, version: manifest.version, license: manifest.license,
      // A check-mode (private) module keeps its companion private too; publish mode clears both.
      ...(manifest.private === true ? { private: true } : {}),
      description: `Build evidence and source archive of ${manifest.name}@${manifest.version}; not needed to run it.`,
      ...(manifest.repository ? { repository: manifest.repository } : {}),
    }, null, 2) + '\n');

    const pack = async (root: string, out: string) => createTar({ gzip: true, file: out, cwd: path.dirname(root), portable: true, mtime: RELEASE_TAR_MTIME }, ['package']);
    const rewritten = path.join(scratch, 'runtime.tgz');
    await pack(runtime, rewritten);
    mkdirSync(path.dirname(path.resolve(materialsOut)), { recursive: true });
    await pack(materials, path.resolve(materialsOut));
    copyFileSync(rewritten, tarball);
    return { moved: moved.length, kept: inventory.length, materials: materialsName };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const value = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
  const tarball = args[0], module = value('--module'), materials = value('--materials');
  if (!tarball || tarball.startsWith('--') || !module || !materials) {
    console.error('usage: split-materials.ts <module.tgz> --module <id> --materials <out.tgz>');
    process.exit(64);
  }
  console.log(JSON.stringify(await splitMaterials(path.resolve(tarball), module, materials)));
}
