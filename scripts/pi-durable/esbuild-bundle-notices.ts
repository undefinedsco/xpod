import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  PI_DURABLE_ESBUILD_BANNER, PI_DURABLE_ESBUILD_SOURCE, PI_DURABLE_ESBUILD_SOURCE_FILES,
  PI_DURABLE_ESBUILD_VERSION, readPiDurableEsbuildSourceFiles,
} from './esbuild-compiler-originals';

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

/**
 * Retain the exact emitted prefix and the original materials needed to replay
 * its attribution. A producer record is only an input to independent review.
 */
export function retainPiDurableEsbuildNotices(root: string, noticeDirectory: string, entry: Buffer): void {
  const banner = Buffer.from(PI_DURABLE_ESBUILD_BANNER + '\n');
  const end = entry.indexOf('\n\n// ', banner.length);
  if (!entry.subarray(0, banner.length).equals(banner) || end <= banner.length || end > 65536) {
    throw Error('Expected a bounded Pi Durable compiler prefix');
  }
  const prefix = entry.subarray(0, end);
  const { license, runtime } = readPiDurableEsbuildSourceFiles(root);
  const indexPath = path.join(noticeDirectory, 'index.json');
  const index = JSON.parse(readFileSync(indexPath, 'utf8'));
  if (index.generated !== undefined || index.cliSha256 !== hash(entry)) throw Error('Pi Durable notice inventory differs');
  const objects = [
    ['esbuild-LICENSE.md', license],
    [PI_DURABLE_ESBUILD_SOURCE_FILES.runtime.upstreamPath, runtime],
    ['generated-prefix.js', prefix],
  ] as const;
  const files = objects.map(([sourcePath, bytes]) => {
    const sha256 = hash(bytes);
    const object = 'objects/' + sha256 + '.txt';
    const filename = path.join(noticeDirectory, object);
    try {
      writeFileSync(filename, bytes, { flag: 'wx' });
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'EEXIST' || !readFileSync(filename).equals(bytes)) throw cause;
    }
    return { sourcePath, object, sha256 };
  });
  index.generated = {
    kind: 'esbuild',
    version: PI_DURABLE_ESBUILD_VERSION,
    sourceCommit: PI_DURABLE_ESBUILD_SOURCE,
    prefixSha256: hash(prefix),
    prefixBytes: prefix.length,
    files,
  };
  writeFileSync(indexPath, JSON.stringify(index, null, 2) + '\n');
}
