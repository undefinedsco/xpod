/** Repair packaging only; upstream schema/model bytes remain the sole authority. */
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { c as createTar, x as extractTar } from 'tar';
import { RELEASE_TAR_MTIME } from '../scripts/module-release/stamp-repository';
import upstream from './models-0.2.65.upstream.json';

const input = process.argv[2];
if (!input) throw new Error('Supply the immutable upstream models-0.2.65.tgz archive');
const source = await readFile(input);
const integrity = `sha512-${createHash('sha512').update(source).digest('base64')}`;
if (integrity !== upstream.dist.integrity) throw new Error('Upstream models archive integrity mismatch');
const repo = path.resolve(import.meta.dirname, '..');
const base = path.join(repo, '.test-data/models-repack');
await mkdir(base, { recursive: true });
const scratch = await mkdtemp(path.join(base, 'owned-'));
async function files(directory: string, relative = ''): Promise<string[]> {
  const result: string[] = [];
  for (const entry of await readdir(path.join(directory, relative), { withFileTypes: true })) {
    const name = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) throw new Error('Upstream models contains a symlink');
    if (entry.isDirectory()) result.push(...await files(directory, name));
    else if (entry.isFile()) result.push(name);
  }
  return result.sort();
}
try {
  await extractTar({ file: path.resolve(input), cwd: scratch, strict: true });
  const root = path.join(scratch, 'package');
  const members = await files(root);
  const original = new Map(await Promise.all(members.map(async name => [name, await readFile(path.join(root, name))] as const)));
  const manifest = JSON.parse(original.get('package.json')!.toString());
  if (manifest.name !== upstream.name || manifest.version !== upstream.version) throw new Error('Unexpected upstream models identity');
  if (manifest.dependencies?.['@comunica/query-sparql-solid'] !== '^4.0.2') throw new Error('Upstream query engine dependency changed');
  delete manifest.dependencies['@comunica/query-sparql-solid'];
  manifest.xpodPackaging = { upstreamIntegrity: integrity, purpose: 'Remove the host-owned legacy query engine; model and schema files unchanged' };
  await writeFile(path.join(root, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
  const shim = 'dist/comunica-patches.js';
  if (!original.has(shim)) throw new Error('Upstream compatibility shim changed');
  await writeFile(path.join(root, shim), '// Compatibility API retained; engine composition belongs to the host.\nexport function applySolidComunicaPatches(_requireModule) { return false; }\n');
  const allowed = new Set(['package.json', shim]);
  for (const [name, bytes] of original) {
    if (!allowed.has(name) && !bytes.equals(await readFile(path.join(root, name)))) throw new Error(`Models source changed: ${name}`);
  }
  const proof = { upstreamIntegrity: integrity, allowedChanges: [...allowed],
    immutable: Object.fromEntries([...original].filter(([name]) => !allowed.has(name)).map(([name, bytes]) =>
      [name, createHash('sha256').update(bytes).digest('hex')])),
  };
  await writeFile(path.join(import.meta.dirname, 'models-0.2.65.files.json'), JSON.stringify(proof, null, 2) + '\n');
  const output = path.join(import.meta.dirname, 'models-without-comunica-0.2.65.tgz');
  await createTar({ file: output, gzip: true, cwd: root, prefix: 'package', noDirRecurse: true,
    portable: true, mtime: RELEASE_TAR_MTIME }, members);
  const bytes = await readFile(output);
  console.log(JSON.stringify({ upstreamIntegrity: integrity, filesUnchanged: original.size - allowed.size,
    changedFiles: [...allowed], bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }));
} finally { await rm(scratch, { recursive: true, force: true }); }
