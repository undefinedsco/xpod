import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterAll, describe, expect, it } from 'vitest';
import { inngestComponentBinaryPath, installInngestComponent, type InngestRelease } from '../../../src/api/runs/InngestComponent';

const root = path.join(process.cwd(), '.test-data', 'inngest-component');

function tarMember(name: string, content: Buffer): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0);
  header.write('0000755\0', 100);
  header.write(content.length.toString(8).padStart(11, '0') + '\0', 124);
  header.write('0', 156);
  header.write('ustar\0', 257);
  return Buffer.concat([header, content, Buffer.alloc(Math.ceil(content.length / 512) * 512 - content.length)]);
}

function archive(members: Record<string, string>): Buffer {
  return gzipSync(Buffer.concat([...Object.entries(members).map(([name, text]) => tarMember(name, Buffer.from(text))), Buffer.alloc(1024)]));
}

function release(bytes: Buffer, sha256 = createHash('sha256').update(bytes).digest('hex')): InngestRelease {
  return { version: '9.9.9', releaseBaseUrl: 'https://example.test/releases', archives: { 'linux-x64': { file: 'inngest_linux.tar.gz', sha256 } } };
}

function serve(bytes: Buffer, urls: string[]): typeof fetch {
  return (async (url: string) => { urls.push(String(url)); return new Response(bytes); }) as unknown as typeof fetch;
}

describe('Inngest optional component', () => {
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  it('downloads the declared upstream archive once and keeps only the binary and licence', async () => {
    const componentsDir = path.join(root, 'install');
    const bytes = archive({ inngest: '#!/bin/sh\necho inngest\n', 'LICENSE.md': 'licence', 'extra.txt': 'ignored' });
    const urls: string[] = [];
    const options = { componentsDir, platform: 'linux', arch: 'x64', release: release(bytes), fetch: serve(bytes, urls) };

    const binary = await installInngestComponent(options);
    expect(binary).toBe(inngestComponentBinaryPath(options));
    expect(urls).toEqual(['https://example.test/releases/v9.9.9/inngest_linux.tar.gz']);
    expect(fs.readFileSync(binary, 'utf8')).toBe('#!/bin/sh\necho inngest\n');
    expect(fs.statSync(binary).mode & 0o111).not.toBe(0);
    expect(fs.readdirSync(path.dirname(binary)).sort()).toEqual(['LICENSE.md', 'inngest']);

    await installInngestComponent(options);
    expect(urls).toHaveLength(1);
  });

  it('refuses an archive whose digest differs from the declaration and writes nothing', async () => {
    const componentsDir = path.join(root, 'mismatch');
    const bytes = archive({ inngest: 'binary' });
    const options = { componentsDir, platform: 'linux', arch: 'x64', release: release(bytes, '0'.repeat(64)), fetch: serve(bytes, []) };

    await expect(installInngestComponent(options)).rejects.toThrow(/digest mismatch/u);
    expect(fs.existsSync(path.dirname(inngestComponentBinaryPath(options)))).toBe(false);
  });

  it('names the manual alternatives on a platform without a declared release', async () => {
    const options = { componentsDir: path.join(root, 'none'), platform: 'win32', arch: 'x64', release: release(Buffer.from('')), fetch: serve(Buffer.from(''), []) };
    await expect(installInngestComponent(options)).rejects.toThrow(/XPOD_INNGEST_BIN/u);
  });
});
