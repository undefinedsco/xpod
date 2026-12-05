import {
  apiPreviewNoticeRoots, reviewedModulePhasePlan, reviewedModuleSupervisorSource,
} from '../../scripts/lib/independent-admission/module-source-phases';
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const repo = path.resolve(import.meta.dir, '../..');

test('the current API preview replays notice phases without a controlled Inngest input', () => {
  const sourceSha = 'a'.repeat(40);
  const directory = 'packages/xpod-api/notice-supplements';
  const workspace = { recipe: 'api-ui-root-minimal-v2', sourceSha } as const;
  for (const target of ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64']) {
    const plan = reviewedModulePhasePlan('api', '/owned/repo', '/owned/output', '0.0.0-preview.1', target,
      undefined, workspace, [directory], true);
    expect(plan.map(row => row.name)).not.toContain('native-inputs');
    const index = plan.findIndex(row => row.name === 'notices');
    expect(plan.slice(index - 1, index + 2).map(row => row.name)).toEqual(['notice-verifier-acquire', 'notices', 'pack']);
    const command = plan[index]!.command;
    expect(apiPreviewNoticeRoots(command)).toEqual({ repositoryRoot: '/owned/repo', outputRoot: '/owned/output' });
    expect(command.slice(3)).toEqual(['--registry-lock', '/owned/repo/bun.lock', '/owned/repo/' + directory]);
    for (const drift of [
      ['node', ...command.slice(1)],
      ['bun', command[1], '/owned/output/../other/stage'],
      ['bun', command[1], 'relative/stage'],
      ['bun', '/owned/repo/other.ts', command[2]],
    ]) expect(() => apiPreviewNoticeRoots(drift)).toThrow('API preview notice phase');
  }
  const read = (name: string) => readFileSync(path.join(repo, name));
  expect(reviewedModuleSupervisorSource('api', read)).toBe(true);
  expect(reviewedModuleSupervisorSource('api', name => name === 'scripts/lib/module-source-materials.py'
    ? Buffer.from('unreviewed source materials') : read(name))).toBe(false);
});
