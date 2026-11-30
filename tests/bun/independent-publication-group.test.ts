import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { PUBLICATION_MODULE_CATALOG, MODULE_TARGETS } from '../../packages/xpod-cli/src/module-catalog';
import { prepareRegistryConsumerProduct, validatePublicationGroupSelectors } from '../../scripts/lib/independent-admission/publication-group';
import type { PublicationProductSelector } from '../../scripts/run-independent-publication';

const sourceSha = 'a'.repeat(40);
const selector = { module: 'client' as const, sourceSha, runHeadSha: sourceSha, runId: 1, runAttempt: 1, artifactId: 2, artifactSha256: 'c'.repeat(64) };
test('group factory selectors never accept versions tags approvals or filesystem transport', () => {
  expect(() => validatePublicationGroupSelectors([selector])).not.toThrow();
  for (const extra of [{ version: '1.0.0' }, { tag: 'latest' }, { approved: true }, { path: '/tmp/archive' }]) {
    expect(() => validatePublicationGroupSelectors([{ ...selector, ...extra } as any])).toThrow('unknown');
  }
  expect(() => validatePublicationGroupSelectors([selector, selector])).toThrow('duplicate');
  expect(() => validatePublicationGroupSelectors([{ ...selector, target: 'darwin-arm64' } as any])).toThrow('target');
});

test('group selector capacity covers publishable modules while keeping exact source and targets', () => {
  const group: PublicationProductSelector[] = [selector, { ...selector, module: 'cli' }];
  for (const module of PUBLICATION_MODULE_CATALOG) {
    for (const { platform, arch } of MODULE_TARGETS) {
      group.push({ ...selector, module: module.id, target: `${platform}-${arch}`, artifactId: group.length + 1 });
    }
  }
  expect(() => validatePublicationGroupSelectors(group)).not.toThrow();
  expect(() => validatePublicationGroupSelectors([...group, selector])).toThrow('bounded');
  expect(() => validatePublicationGroupSelectors([{ ...selector, runHeadSha: 'b'.repeat(40) }])).toThrow('immutable');
  const pi = { ...selector, module: 'pi-durable', target: 'linux-arm64' } as const;
  expect(() => validatePublicationGroupSelectors([pi])).not.toThrow();
  expect(() => validatePublicationGroupSelectors([{ ...pi, target: 'linux-riscv64' } as any])).toThrow('target');
  expect(() => validatePublicationGroupSelectors([selector, { ...pi, sourceSha: 'b'.repeat(40), runHeadSha: 'b'.repeat(40) }]))
    .toThrow('one immutable source');
});

test('standalone Pi Durable material preparation reaches producer resource observation without CLI peers', async () => {
  const fixtureParent = path.resolve('.test-data');
  mkdirSync(fixtureParent, { recursive: true });
  const fixture = mkdtempSync(path.join(fixtureParent, 'independent-publication-group-'));
  const checkout = path.join(fixture, 'checkout');
  mkdirSync(checkout);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: checkout, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const fetchOriginal = globalThis.fetch;
  let custody: string | undefined;
  try {
    git('init', '-q');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'Fixture');
    const head = git('rev-parse', 'HEAD').trim();
    const pi = { ...selector, sourceSha: head, runHeadSha: head, module: 'pi-durable', target: 'darwin-arm64' } as const;
    const urls: string[] = [];
    globalThis.fetch = async (url: string | URL | Request) => {
      urls.push(String(url));
      return new Response(null, { status: 503 });
    };
    const apiOutput = path.join(fixture, 'api');
    const api = await prepareRegistryConsumerProduct({ selectors: [{ ...pi, module: 'api' }], module: 'api',
      target: pi.target, checkout, output: apiOutput });
    expect(api).toEqual({ status: 'pending', pending: ['Normal CLI/client producer selector required for fixed registry consumer'] });
    expect(existsSync(apiOutput)).toBe(false);
    const output = path.join(fixture, 'pi');
    const piResult = await prepareRegistryConsumerProduct({ selectors: [pi], module: pi.module, target: pi.target, checkout, output });
    custody = JSON.parse(readFileSync(path.join(output, 'custody-locator.json'), 'utf8')).directory;
    expect(piResult.status).toBe('pending');
    expect(urls).toEqual([`https://api.github.com/repos/undefinedsco/xpod/actions/artifacts/${pi.artifactId}`]);
    expect(existsSync(path.join(custody!, 'module-projected'))).toBe(false);
  } finally {
    globalThis.fetch = fetchOriginal;
    if (custody) rmSync(custody, { recursive: true, force: true });
    rmSync(fixture, { recursive: true, force: true });
  }
});
