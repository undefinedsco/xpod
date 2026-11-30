import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { MODULE_API_VERSION, MODULE_TARGETS } from '../../packages/xpod-cli/src/module-catalog';
import { inspectPiDurableOwnedMetadata } from '../../scripts/lib/independent-admission/pi-durable-owned-metadata';

const sourceSha = 'a'.repeat(40);
const version = '0.5.0-rc.1';
const target = { platform: 'linux', arch: 'x64' } as const;
const targetName = `${target.platform}-${target.arch}`;
const packageName = `@undefineds.co/xpod-pi-durable-${targetName}`;
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const rootEngines = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).engines;
const bytesOf = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + '\n');
const entry = Buffer.from('export const durable = true;\n');
const notice = Buffer.from('{"schemaVersion":1}\n');
const extra = Buffer.from('// extra\n');

const publication = {
  schemaVersion: 1,
  mode: 'release',
  version,
  sourceCommit: sourceSha,
  status: 'candidate',
  declaredSourceClean: true,
  gateStatus: 'material-build-only',
};

const payload = (): Record<string, Buffer> => ({
  'entry.mjs': entry,
  'licenses/index.json': notice,
  'provenance/publication.json': bytesOf(publication),
  'zz/extra.txt': extra,
});

/** Independently rebuild the canonical manifest the packer owns. */
function canonicalPackage(
  files: Record<string, Buffer>,
  overrides: { target?: { platform: string; arch: string }; name?: string; engines?: unknown } = {},
): any {
  const row = overrides.target ?? target;
  return {
    name: overrides.name ?? packageName,
    version,
    private: false,
    license: 'MIT',
    type: 'module',
    engines: overrides.engines ?? rootEngines,
    xpodModule: {
      schemaVersion: 1,
      id: 'pi-durable',
      cliApiVersion: MODULE_API_VERSION,
      platform: row.platform,
      arch: row.arch,
      entry: 'entry.mjs',
      files: Object.keys(files).filter(path => path !== 'package.json').sort().map(path => ({
        path, size: files[path]!.length, sha256: sha256(files[path]!), mode: 0o644,
      })),
    },
  };
}

function fixture(options: {
  artifactSourceSha?: string;
  sourceSha?: string;
  package?: (files: Record<string, Buffer>) => unknown;
  publication?: (value: typeof publication) => unknown;
  engines?: unknown;
} = {}) {
  const files = payload();
  if (options.publication) files['provenance/publication.json'] = bytesOf(options.publication(publication));
  // The manifest inventories the final member bytes, so it is always last.
  files['package.json'] = bytesOf(canonicalPackage(files, { engines: options.engines }));
  if (options.package) files['package.json'] = bytesOf(options.package(files));
  const tracked = bytesOf({ name: 'xpod', engines: rootEngines });
  return {
    files,
    artifact: {
      identity: {
        sourceSha: options.artifactSourceSha ?? sourceSha, package: packageName, version, target: targetName,
        archiveSha256: 'b'.repeat(64), integrity: 'sha512-fixture', archiveBytes: 1,
      },
      members: Object.entries(files).map(([path, bytes]) => ({
        path, bytes: bytes.length, sha256: sha256(bytes), mode: 0o644,
      })),
      readMember(path: string, maximumBytes: number) {
        const bytes = files[path];
        if (!bytes) throw new Error('missing member: ' + path);
        if (bytes.length > maximumBytes) throw new Error('member exceeds budget: ' + path);
        return Buffer.from(bytes);
      },
    },
    source: {
      sourceSha: options.sourceSha ?? sourceSha,
      readTracked(name: string) {
        if (name !== 'package.json') throw new Error('untracked: ' + name);
        return Buffer.from(tracked);
      },
    },
  };
}

describe('pi durable owned metadata', () => {
  test('canonical package.json and publication bytes verify independently', () => {
    const f = fixture();
    expect(inspectPiDurableOwnedMetadata(f.artifact, f.source)).toEqual({
      verified: ['package.json', 'provenance/publication.json'],
      pending: [],
    });
  });

  test('every canonical target is reconstructed from artifact identity', () => {
    for (const row of MODULE_TARGETS) {
      const targetRow = `${row.platform}-${row.arch}`;
      const name = `@undefineds.co/xpod-pi-durable-${targetRow}`;
      const f = fixture({ package: files => canonicalPackage(files, { target: row, name }) });
      f.artifact.identity.target = targetRow;
      f.artifact.identity.package = name;
      expect(inspectPiDurableOwnedMetadata(f.artifact, f.source)).toEqual({
        verified: ['package.json', 'provenance/publication.json'], pending: [],
      });
    }
  });

  test('files are lexically sorted and never include package.json', () => {
    const f = fixture();
    const parsed = JSON.parse(f.files['package.json']!.toString());
    expect(parsed.xpodModule.files.map((row: { path: string }) => row.path))
      .toEqual(['entry.mjs', 'licenses/index.json', 'provenance/publication.json', 'zz/extra.txt']);
    const reversed = JSON.parse(f.files['package.json']!.toString());
    reversed.xpodModule.files.reverse();
    const g = fixture({ package: () => reversed });
    expect(inspectPiDurableOwnedMetadata(g.artifact, g.source).pending)
      .toEqual(['package.json: differs from expected bytes']);
  });

  test('a missing owned file is pending only for that path', () => {
    for (const path of ['package.json', 'provenance/publication.json'] as const) {
      const f = fixture();
      delete f.files[path];
      const result = inspectPiDurableOwnedMetadata(f.artifact, f.source);
      expect(result.verified).toEqual(path === 'package.json' ? ['provenance/publication.json'] : ['package.json']);
      expect(result.pending).toHaveLength(1);
      expect(result.pending[0]!.startsWith(path + ': ')).toBe(true);
    }
  });

  test('a changed member hash fails only package.json', () => {
    const f = fixture({
      package: files => {
        const parsed = canonicalPackage(files);
        parsed.xpodModule.files.find((row: { path: string }) => row.path === 'entry.mjs').sha256 = '0'.repeat(64);
        return parsed;
      },
    });
    expect(inspectPiDurableOwnedMetadata(f.artifact, f.source)).toEqual({
      verified: ['provenance/publication.json'],
      pending: ['package.json: differs from expected bytes'],
    });
  });

  test('unexpected fields, changed modes/sizes/identity and publication values fail exact bytes', () => {
    const cases: [string, () => ReturnType<typeof fixture>, string][] = [
      ['package.json', () => fixture({ package: files => {
        const parsed = canonicalPackage(files); parsed.scripts = {};
        return parsed;
      } }), 'package.json: unexpected or missing fields'],
      ['package.json', () => fixture({ package: files => {
        const parsed = canonicalPackage(files); parsed.xpodModule.publishReady = false;
        return parsed;
      } }), 'package.json: unexpected or missing fields'],
      ['package.json', () => fixture({ package: files => {
        const parsed = canonicalPackage(files);
        parsed.xpodModule.files.find((row: { path: string }) => row.path === 'entry.mjs').mode = 0o755;
        return parsed;
      } }), 'package.json: differs from expected bytes'],
      ['package.json', () => fixture({ package: files => {
        const parsed = canonicalPackage(files);
        parsed.xpodModule.files.find((row: { path: string }) => row.path === 'zz/extra.txt').size += 1;
        return parsed;
      } }), 'package.json: differs from expected bytes'],
      ['package.json', () => fixture({ package: files => {
        const parsed = canonicalPackage(files); parsed.private = true;
        return parsed;
      } }), 'package.json: differs from expected bytes'],
      ['package.json', () => fixture({ engines: { node: '>=18' } }), 'package.json: differs from expected bytes'],
      ['provenance/publication.json', () => fixture({ publication: value => ({ ...value, publishReady: false }) }),
        'provenance/publication.json: unexpected or missing fields'],
      ['provenance/publication.json', () => fixture({ publication: value => ({ ...value, mode: 'controlled-preview' }) }),
        'provenance/publication.json: differs from expected bytes'],
      ['provenance/publication.json', () => fixture({ publication: value => ({ ...value, declaredSourceClean: false }) }),
        'provenance/publication.json: differs from expected bytes'],
    ];
    for (const [path, build, message] of cases) {
      const f = build();
      const result = inspectPiDurableOwnedMetadata(f.artifact, f.source);
      expect(result.pending).toEqual([message]);
      expect(result.verified).toEqual([path === 'package.json' ? 'provenance/publication.json' : 'package.json']);
    }
  });

  test('invalid JSON, compact bytes and a missing trailing newline fail exact bytes', () => {
    for (const path of ['package.json', 'provenance/publication.json'] as const) {
      const malformed = fixture();
      malformed.files[path] = Buffer.from('{');
      expect(inspectPiDurableOwnedMetadata(malformed.artifact, malformed.source).pending)
        .toEqual([path + ': invalid JSON']);
      const compact = fixture();
      compact.files[path] = Buffer.from(JSON.stringify(JSON.parse(compact.files[path]!.toString())));
      expect(inspectPiDurableOwnedMetadata(compact.artifact, compact.source).pending)
        .toEqual([path + ': differs from expected bytes']);
      const noNewline = fixture();
      noNewline.files[path] = Buffer.from(noNewline.files[path]!.toString().replace(/\n$/u, ''));
      expect(inspectPiDurableOwnedMetadata(noNewline.artifact, noNewline.source).pending)
        .toEqual([path + ': differs from expected bytes']);
    }
  });

  test('artifact/source revision mismatch leaves both paths pending without reading bytes', () => {
    const f = fixture({ artifactSourceSha: 'c'.repeat(40) });
    // Poison both readers: a mismatch must be reported from identity alone.
    f.artifact.readMember = () => { throw new Error('must not read'); };
    f.source.readTracked = () => { throw new Error('must not read'); };
    expect(inspectPiDurableOwnedMetadata(f.artifact, f.source)).toEqual({
      verified: [],
      pending: [
        'package.json: artifact/source revision mismatch',
        'provenance/publication.json: artifact/source revision mismatch',
      ],
    });
  });

  test('an unavailable immutable root package.json blocks only package.json', () => {
    const f = fixture();
    const source = { sourceSha, readTracked() { throw new Error('unavailable'); } };
    expect(inspectPiDurableOwnedMetadata(f.artifact, source)).toEqual({
      verified: ['provenance/publication.json'],
      pending: ['package.json: immutable root engines unavailable'],
    });
  });

  test('an unknown target cannot be reconstructed', () => {
    const f = fixture();
    f.artifact.identity.target = 'win32-x64';
    expect(inspectPiDurableOwnedMetadata(f.artifact, f.source)).toEqual({
      verified: ['provenance/publication.json'],
      pending: ['package.json: unknown module target identity'],
    });
  });
});
