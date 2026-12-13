import { describe, expect, it } from 'bun:test';
import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { readVersions, setVersion } from '../../scripts/sync-cli-version';

const root = path.resolve(import.meta.dir, '../..');

describe('CLI and client versions', () => {
  it('agree in every manifest and lock a CLI release reads', () => {
    for (const name of ['xpod-cli', 'xpod-client'] as const) {
      const rows = readVersions(root, name);
      for (const row of rows) expect(`${row.file}: ${row.version}`).toBe(`${row.file}: ${rows[0].version}`);
    }
  });

  it('sets one version in every location at once', () => {
    const base = path.resolve('.test-data/cli-version-sync'); mkdirSync(base, { recursive: true });
    const copy = mkdtempSync(path.join(base, 'case-'));
    try {
      for (const file of ['bun.lock', 'packages/xpod-cli/publication.bun.lock', 'packages/xpod-cli/package.json',
        'packages/xpod-cli/src/manifest.ts', 'packages/xpod-cli/README.md', 'packages/xpod-client/package.json']) {
        mkdirSync(path.dirname(path.join(copy, file)), { recursive: true });
        cpSync(path.join(root, file), path.join(copy, file));
      }
      setVersion(copy, 'xpod-cli', '9.9.9-preview.1');
      setVersion(copy, 'xpod-client', '8.8.8-preview.1');
      expect(new Set(readVersions(copy, 'xpod-cli').map(row => row.version))).toEqual(new Set(['9.9.9-preview.1']));
      expect(new Set(readVersions(copy, 'xpod-client').map(row => row.version))).toEqual(new Set(['8.8.8-preview.1']));
      expect(() => setVersion(copy, 'xpod-cli', 'latest')).toThrow('exact version');
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });
});
