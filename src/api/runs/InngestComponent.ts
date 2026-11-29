import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { gunzipSync } from 'node:zlib';

/**
 * Local `spawn` mode runs the upstream Inngest server binary. It is an optional
 * component: Xpod does not ship it, and downloads the official upstream release
 * on first use instead (docs/inngest-optional-component.md).
 *
 * The version and per-platform archive digests are program-side declarations;
 * an archive whose sha256 differs is never extracted.
 */
export interface InngestRelease {
  version: string;
  releaseBaseUrl: string;
  archives: Record<string, { file: string; sha256: string }>;
}

export const INNGEST_COMPONENT: InngestRelease = {
  version: '1.40.0',
  releaseBaseUrl: 'https://github.com/inngest/inngest/releases/download',
  archives: {
    'darwin-arm64': { file: 'inngest_1.40.0_darwin_arm64.tar.gz', sha256: '9ec289abc64729b1684c01304016661eeadcc34911e673e5d1954c2e23cdb546' },
    'darwin-x64': { file: 'inngest_1.40.0_darwin_amd64.tar.gz', sha256: 'c9f03af418521a70dc9276c5b75a548c82c293edccb22b0672332c9cff0f7163' },
    'linux-arm64': { file: 'inngest_1.40.0_linux_arm64.tar.gz', sha256: '6c7543690c7b201c79596b1c2eafa7e1270b3d8c8391086f7d5a791555b0a02e' },
    'linux-x64': { file: 'inngest_1.40.0_linux_amd64.tar.gz', sha256: '05fab4697c7a0b938b9ae69715a5c74292f94105c39d31def5a51e3bce537db1' },
  },
};

/** Archive members kept on disk; anything else in the archive is ignored. */
const KEPT_MEMBERS = new Set(['inngest', 'LICENSE.md']);

export interface InngestComponentOptions {
  /** Directory that holds installed components, e.g. `<data root>/.components`. */
  componentsDir: string;
  platform?: string;
  arch?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  release?: InngestRelease;
}

function platformKey(options: InngestComponentOptions): string {
  return `${options.platform ?? process.platform}-${options.arch ?? process.arch}`;
}

export function inngestComponentBinaryPath(options: InngestComponentOptions): string {
  return path.join(options.componentsDir, 'inngest', (options.release ?? INNGEST_COMPONENT).version, platformKey(options), 'inngest');
}

/** Returns the installed binary path, downloading and verifying the upstream release when absent. */
export async function installInngestComponent(options: InngestComponentOptions): Promise<string> {
  const binary = inngestComponentBinaryPath(options);
  if (fs.existsSync(binary)) {
    return binary;
  }
  const release = options.release ?? INNGEST_COMPONENT;
  const key = platformKey(options);
  const archive = release.archives[key];
  if (!archive) {
    throw new Error(`No Inngest release is declared for ${key}; set XPOD_INNGEST_BIN or put inngest on PATH`);
  }

  const url = `${release.releaseBaseUrl}/v${release.version}/${archive.file}`;
  const response = await (options.fetch ?? fetch)(url, { signal: AbortSignal.timeout(options.timeoutMs ?? 300_000) });
  if (!response.ok) {
    throw new Error(`Inngest download failed: ${response.status} ${url}`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (digest !== archive.sha256) {
    throw new Error(`Inngest archive digest mismatch for ${archive.file}: ${digest}`);
  }

  const members = readTarMembers(gunzipSync(bytes));
  if (!members.has('inngest')) {
    throw new Error(`Inngest archive ${archive.file} has no inngest binary`);
  }
  // Extract into a sibling staging directory and rename it into place, so a
  // concurrent or interrupted install never leaves a partial binary behind.
  const directory = path.dirname(binary);
  const staging = `${directory}.partial-${process.pid}-${Date.now()}`;
  fs.mkdirSync(staging, { recursive: true });
  try {
    for (const [name, content] of members) {
      fs.writeFileSync(path.join(staging, name), content, { mode: name === 'inngest' ? 0o755 : 0o644 });
    }
    fs.mkdirSync(path.dirname(directory), { recursive: true });
    try {
      fs.renameSync(staging, directory);
    } catch (error) {
      if (!fs.existsSync(binary)) throw error;
    }
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
  return binary;
}

/** Reads the regular-file members named in KEPT_MEMBERS from a ustar archive. */
function readTarMembers(tar: Buffer): Map<string, Buffer> {
  const members = new Map<string, Buffer>();
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const field = (start: number, length: number) => header.subarray(start, start + length).toString('utf8').replace(/\0.*$/su, '');
    const name = path.posix.normalize(field(0, 100)).replace(/^\.\//u, '');
    const size = Number.parseInt(field(124, 12).trim() || '0', 8);
    const type = field(156, 1) || '0';
    const start = offset + 512;
    if (!Number.isSafeInteger(size) || size < 0 || start + size > tar.length) {
      throw new Error('Inngest archive is truncated');
    }
    if (type === '0' && KEPT_MEMBERS.has(name)) {
      members.set(name, tar.subarray(start, start + size));
    }
    offset = start + Math.ceil(size / 512) * 512;
  }
  return members;
}
