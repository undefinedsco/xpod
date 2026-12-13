import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { retainLocalResolutions } from '../../scripts/module-release/local-resolutions';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const base = path.resolve('.test-data/module-local-resolutions'); mkdirSync(base, { recursive: true });
  const root = mkdtempSync(path.join(base, 'suite-')); roots.push(root);
  const repo = path.join(root, 'repo'), stage = path.join(root, 'stage');
  mkdirSync(path.join(repo, 'vendor'), { recursive: true });
  mkdirSync(path.join(stage, 'node_modules/@comunica/query-sparql'), { recursive: true });
  writeFileSync(path.join(stage, 'node_modules/@comunica/query-sparql/package.json'), '{"name":"@comunica/query-sparql","version":"4.5.0-xpod-stub.1","xpodStub":true}');
  const bytes = readFileSync(path.resolve('vendor/comunica-query-sparql-stub.tgz'));
  writeFileSync(path.join(repo, 'vendor/stub.tgz'), bytes);
  return { root, repo, stage, bytes };
}
describe('module local override archives', () => {
  it('embeds the exact checked vendor bytes and removes unused file overrides', () => {
    const f = fixture();
    const result = retainLocalResolutions(f.repo, f.stage, { '@comunica/query-sparql': 'file:./vendor/stub.tgz', unused: 'file:./vendor/missing.tgz', n3: '1.26.0' });
    expect(result.resolutions).toEqual({ '@comunica/query-sparql': 'file:./vendor/stub.tgz', n3: '1.26.0' });
    expect(result.embedded['vendor/stub.tgz']).toEqual(f.bytes);
    expect(readFileSync(path.join(f.stage, 'vendor/stub.tgz'))).toEqual(f.bytes);
  });
  it('rejects escaping paths and conflicting installed archives', () => {
    const f = fixture();
    expect(() => retainLocalResolutions(f.repo, f.stage, { '@comunica/query-sparql': 'file:../outside.tgz' })).toThrow('canonical vendor');
    mkdirSync(path.join(f.stage, 'vendor')); writeFileSync(path.join(f.stage, 'vendor/stub.tgz'), 'different');
    expect(() => retainLocalResolutions(f.repo, f.stage, { '@comunica/query-sparql': 'file:./vendor/stub.tgz' })).toThrow('conflicts');
  });
});
