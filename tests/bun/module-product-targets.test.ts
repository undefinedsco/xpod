import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

function parseWorkflow(text: string): any {
  const parsed = spawnSync('bun', ['-e', 'console.log(JSON.stringify(Bun.YAML.parse(await Bun.stdin.text())));'], { input: text, encoding: 'utf8' });
  expect(parsed.status).toBe(0);
  return JSON.parse(parsed.stdout);
}
import { MODULE_TARGETS, modulePackageName } from '../../packages/xpod-cli/src/module-catalog';
import { productTarget, productTargets } from '../../scripts/module-product-targets';

test('one canonical target catalog projects matching packages and native CI hosts', () => {
  for (const module of ['api', 'css']) {
    const rows = productTargets(module);
    expect(rows.map(row => row.target)).toEqual(MODULE_TARGETS.map(row => `${row.platform}-${row.arch}`));
    for (const row of rows) {
      expect(row.name).toBe(modulePackageName(module, row.platform, row.arch));
      expect(productTarget(module, row.target, row)).toEqual(row);
      expect(() => productTarget(module, row.target, { platform: 'wrong', arch: row.arch })).toThrow('host/target mismatch');
      expect(() => productTarget(module, row.target, { platform: row.platform, arch: 'wrong' })).toThrow('host/target mismatch');
    }
  }
  expect(productTargets('api').map(row => row.runner)).toEqual(['macos-15', 'macos-15-intel', 'ubuntu-24.04-arm', 'ubuntu-24.04']);
  expect(() => productTargets('unknown')).toThrow('Unsupported product module');
  expect(() => productTarget('api', '../../linux-x64')).toThrow('Unsupported product target');
  expect(() => productTarget('api', 'win32-x64')).toThrow('Unsupported product target');
});

test('CSS and API each declare a single package across the four install targets', () => {
  for (const module of ['css', 'api']) {
    const rows = productTargets(module);
    expect(new Set(rows.map(row => row.name))).toEqual(new Set([`@undefineds.co/xpod-${module}`]));
    expect(rows.every(row => row.nativeSourceAvailable && row.status === 'production-declared-unverified')).toBe(true);
    expect(rows.every(row => !('releaseQualified' in row) && !('consumerValidated' in row))).toBe(true);
  }
});

test('CSS preview builds once on Linux without a QLever producer', () => {
  const workflow = parseWorkflow(readFileSync(new URL('../../.github/workflows/css-module-product.yml', import.meta.url), 'utf8'));
  expect(workflow.jobs.products['runs-on']).toBe('ubuntu-24.04');
  expect(workflow.jobs.products.strategy).toBeUndefined();
  expect(workflow.jobs.products.needs).toBe('contract');
  expect(JSON.stringify(workflow)).not.toContain('build-qlever');
});

test('CLI helper refuses a forged local host before any producer side effects', () => {
  const target = MODULE_TARGETS.find(row => row.platform !== process.platform || row.arch !== process.arch)!;
  const result = spawnSync('bun', ['scripts/module-product-targets.ts', 'api', `${target.platform}-${target.arch}`, '--require-host'], { encoding: 'utf8' });
  expect(result.status).not.toBe(0);
  expect(result.stdout).toBe('');
  expect(result.stderr).toContain('host/target mismatch');
});

