import { describe, expect, it } from 'vitest';
import { WorkCopyRepositoryRegistry } from '../../../src/api/runs/WorkCopyRepositoryRegistry';

const REPO = 'https://pod.example/.data/repositories/repo-1.ttl';
const row = (extra: Record<string, unknown> = {}) => ({
  resource: REPO, sourceDirectory: '/work/demo', maxCopies: 2, maxDiskBytes: 1024, ...extra,
});
const parse = (rows: unknown[]) => WorkCopyRepositoryRegistry.parse(JSON.stringify({ schemaVersion: 1, deviceId: 'dev', repositories: rows }), 'dev');

describe('WorkCopyRepositoryRegistry device policy', () => {
  it('reads the harnesses, the device limit and the pinned prepare program', () => {
    const entry = parse([ row({
      harnesses: [ 'claude', 'codex' ], routine: { workspaceRead: true, workspaceWrite: true },
      prepareCommand: [ '/usr/bin/make', 'setup' ],
      prepareExecutable: { sha256: 'a'.repeat(64), versionArgs: [ '--version' ], version: 'GNU Make 4' },
    }) ]).get(REPO)!;
    expect(entry).toMatchObject({ harnesses: [ 'claude', 'codex' ], routine: { workspaceWrite: true }, retentionDays: 7 });
    expect(entry.prepareExecutable?.version).toBe('GNU Make 4');
  });

  it('allows no harness unless the owner named one', () => {
    expect(parse([ row() ]).get(REPO)?.harnesses).toEqual([]);
  });

  it.each([
    [ 'a harness that is not a name', { harnesses: [ '../claude' ] } ],
    [ 'a repeated harness', { harnesses: [ 'claude', 'claude' ] } ],
    [ 'an unknown device limit field', { routine: { workspaceRead: true, network: true } } ],
    [ 'a malformed digest', { prepareExecutable: { sha256: 'xyz', versionArgs: [], version: '1' } } ],
    [ 'an unknown field', { account: 'x' } ],
  ])('refuses %s', (_name, extra) => {
    expect(() => parse([ row(extra) ])).toThrow();
  });
});
