#!/usr/bin/env bun
/** Publish an exact module artifact once and reconcile an ambiguous npm response. */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { packageIdentity, waitForRegistry } from './verify-published';

export async function publishNextPackage(tarball: string, {
  readRegistry = (url: string) => fetch(url, { signal: AbortSignal.timeout(10_000) }),
  publishTarball = (file: string) => spawnSync('npm',
    ['publish', file, '--provenance', '--access', 'public', '--tag', 'next'], { stdio: 'inherit' }).status,
  readback = { waitMs: 45_000, firstDelayMs: 5_000 } as Parameters<typeof waitForRegistry>[2],
} = {}): Promise<'existing' | 'published' | 'reconciled'> {
  const { name, version } = packageIdentity(tarball);
  const coordinate = `${name}@${version}`;
  const integrity = 'sha512-' + createHash('sha512').update(readFileSync(tarball)).digest('base64');
  const url = `https://registry.npmjs.org/${encodeURIComponent(name)}/${encodeURIComponent(version)}`;
  const read = () => readRegistry(url);
  const parse = async (response: Response) => {
    const manifest = await response.json();
    if (manifest.name !== name || manifest.version !== version || typeof manifest.dist?.integrity !== 'string') {
      throw new Error(`${coordinate}: invalid registry version metadata`);
    }
    return manifest.dist.integrity as string;
  };
  const requireSameBytes = (remote: string) => {
    if (remote !== integrity) throw new Error(`${coordinate}: registry version already has different contents`);
  };

  const before = await read();
  if (before.ok) {
    requireSameBytes(await parse(before));
    return 'existing';
  }
  if (before.status !== 404) throw new Error(`${coordinate}: registry preflight answered ${before.status}`);

  const exit = publishTarball(tarball);
  if (exit === 0) return 'published';
  const observed = await waitForRegistry(read, parse, readback).catch((error: unknown) => {
    throw new Error(`${coordinate}: npm publish failed and registry read-back did not confirm it`, { cause: error });
  });
  requireSameBytes(observed);
  return 'reconciled';
}

if (import.meta.main) {
  const tarballs = process.argv.slice(2).map(file => path.resolve(file));
  if (!tarballs.length) throw new Error('usage: publish-next.ts <a.tgz> [<b.tgz> ...]');
  // Publish the client first since the CLI depends on its exact version.
  const client = tarballs.findIndex(file => path.basename(file) === 'client.tgz');
  if (client > 0) tarballs.unshift(tarballs.splice(client, 1)[0]!);
  const existing: string[] = [];
  for (const tarball of tarballs) {
    const outcome = await publishNextPackage(tarball);
    console.log(path.basename(tarball), outcome);
    if (outcome === 'existing') existing.push(packageIdentity(tarball).name);
  }
  // A version that was already there keeps the provenance of the run that published it;
  // verify-published reads this list instead of requiring this run's commit.
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `existing=${JSON.stringify(existing)}\n`);
}
