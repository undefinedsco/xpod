import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';

// The host supplies local Run storage. These public transport contracts resolve
// directly to TypeScript so the device library needs no host SQLite adapter.
const canonicalSources = new Map([
  ['@undefineds.co/xpod-afs/workcopy/PodSolidFsHttpClient', 'packages/xpod-afs/src/workcopy/PodSolidFsHttpClient.ts'],
  ['@undefineds.co/solid-sdk/local-route-fetch', 'packages/solid-sdk/src/local-route-fetch.ts'],
]);
export const PI_DURABLE_TRANSPORT_SOURCES = Object.freeze([...canonicalSources.values()]);

export function piDurableFileOrigin(root: string, filename: string): string {
  const origin = realpathSync(filename);
  const name = path.relative(root, filename).split(path.sep).join('/');
  if (!path.isAbsolute(filename) || !origin.startsWith(root + path.sep) || !lstatSync(filename).isFile()
    || name.length > 512 || name.includes('\\') || /[\u0000-\u001f\u007f:?#]/u.test(name)
    || name.split('/').some(part => !part || part === '.' || part === '..')) {
    throw Error('Expected an ordinary file inside the Pi Durable build root');
  }
  return name;
}

export function piDurableTransportSource(specifier: string): string | undefined {
  return canonicalSources.get(specifier);
}
