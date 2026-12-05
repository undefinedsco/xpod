import path from 'node:path';
import { piDurableProductTargets } from '../pi-durable/product-targets';
import { packageIdentity } from './verify-published';

export function checkPiDurableReleaseSet(tarballs: string[], version: string): void {
  const expected = new Map(piDurableProductTargets().map(row => [`pi-durable-${row.target}.tgz`, row.name]));
  for (const tarball of tarballs) {
    const filename = path.basename(tarball);
    const name = expected.get(filename);
    if (!name) throw new Error(`Unexpected or duplicate Pi Durable archive: ${filename}`);
    const identity = packageIdentity(tarball);
    if (identity.name !== name || identity.version !== version) {
      throw new Error(`Pi Durable archive identity does not match ${name}@${version}: ${filename}`);
    }
    expected.delete(filename);
  }
  if (expected.size) throw new Error(`Missing Pi Durable archives: ${[...expected.keys()].join(', ')}`);
}

if (import.meta.main) {
  const [version, ...tarballs] = process.argv.slice(2);
  if (!version) throw new Error('Usage: check-pi-durable-set.ts <version> <tarballs...>');
  checkPiDurableReleaseSet(tarballs, version);
}
