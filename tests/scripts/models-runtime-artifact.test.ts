import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { t as listTar } from 'tar';
import { expect, it } from 'vitest';

it('retains every upstream model/schema/declaration byte in the packaging repair', async () => {
  const root = path.resolve('vendor');
  const proof = JSON.parse(readFileSync(path.join(root, 'models-0.2.65.files.json'), 'utf8'));
  const upstream = JSON.parse(readFileSync(path.join(root, 'models-0.2.65.upstream.json'), 'utf8'));
  const entries = new Map<string, Buffer>();
  await listTar({ file: path.join(root, 'models-without-comunica-0.2.65.tgz'), onReadEntry: entry => {
    const chunks: Buffer[] = [];
    entry.on('data', chunk => chunks.push(Buffer.from(chunk)));
    entry.on('end', () => entries.set(entry.path.replace(/^package\//, ''), Buffer.concat(chunks)));
  } });
  expect(proof.upstreamIntegrity).toBe(upstream.dist.integrity);
  expect([...entries.keys()].sort()).toEqual([...Object.keys(proof.immutable), ...proof.allowedChanges].sort());
  for (const [file, expected] of Object.entries(proof.immutable)) {
    expect(createHash('sha256').update(entries.get(file)!).digest('hex'), file).toBe(expected);
  }
  const manifest = JSON.parse(entries.get('package.json')!.toString());
  expect(manifest.name).toBe(upstream.name);
  expect(manifest.version).toBe(upstream.version);
  expect(manifest.dependencies['@comunica/query-sparql-solid']).toBeUndefined();
  expect(manifest.xpodPackaging.upstreamIntegrity).toBe(upstream.dist.integrity);
  const shim = entries.get('dist/comunica-patches.js')!.toString();
  expect(shim).toContain('return false');
  expect(shim).not.toMatch(/require\(|import\(/);
});
