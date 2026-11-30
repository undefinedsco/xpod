import { expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { reserveRegistryConsumerProducerDirectories, copyRegistryConsumerProducerOriginals, resolveRegistryConsumerRoute, productConsumerStage, runIndependentPublication, parseIndependentPublicationRequest } from '../../scripts/run-independent-publication';

const coordinate = { schemaVersion: 1, sourceSha: 'a'.repeat(40), runHeadSha: 'a'.repeat(40),
  runId: 1, runAttempt: 1, artifactId: 2, artifactSha256: 'b'.repeat(64) };

it('accepts exact source coordinates without granting admission or serialized permits', () => {
  expect(parseIndependentPublicationRequest(JSON.stringify(coordinate))).toEqual(coordinate);
  for (const extra of [{ passed: true }, { promotionPermit: {} }, { registry: 'https://elsewhere.invalid' }]) {
    expect(() => parseIndependentPublicationRequest(JSON.stringify({ ...coordinate, ...extra }))).toThrow();
  }
});

it('rejects PR heads, malformed identifiers and oversized requests before any transport', () => {
  for (const value of [null, [], { ...coordinate, runHeadSha: 'c'.repeat(40) },
    { ...coordinate, runAttempt: 0 }, { ...coordinate, artifactId: '2' },
    { ...coordinate, sourceSha: 'staging' }, { ...coordinate, artifactSha256: 'b'.repeat(63) }]) {
    expect(() => parseIndependentPublicationRequest(JSON.stringify(value))).toThrow();
  }
  expect(() => parseIndependentPublicationRequest(' '.repeat(4097))).toThrow('budget');
});

it('grouped entry accepts only live in-process capabilities, never serialized passed reports', async () => {
  const fake: any = { schemaVersion: 2, products: [{ artifact: { status: 'verified' }, source: { status: 'verified' } }] };
  expect(() => parseIndependentPublicationRequest(JSON.stringify(fake))).toThrow();
  await expect(runIndependentPublication(fake, 'prepare', '.test-data/grouped-entry-must-not-be-created')).rejects.toThrow('real central');
  expect(require('node:fs').existsSync('.test-data/grouped-entry-must-not-be-created')).toBe(false);
});


import { PUBLICATION_MODULE_CATALOG, MODULE_TARGETS } from '../../packages/xpod-cli/src/module-catalog';
function groupSelectors() {
  const { schemaVersion: _schema, ...position } = coordinate;
  return { schemaVersion: 2, sourceSha: coordinate.sourceSha, products: [
    { module: 'client', ...position, sourceSha: 'c'.repeat(40), runHeadSha: 'c'.repeat(40) },
    { module: 'cli', ...position },
    ...PUBLICATION_MODULE_CATALOG.flatMap(module => MODULE_TARGETS.map(target => ({ module: module.id,
      target: `${target.platform}-${target.arch}`, ...position }))),
  ] };
}
it('formal workflow JSON selects every publishable catalog target by immutable coordinates only', () => {
  const input = groupSelectors();
  const parsed = parseIndependentPublicationRequest(JSON.stringify(input));
  expect(parsed).toEqual(input);
  if (parsed.schemaVersion !== 2) throw Error('group parser expected');
  expect(parsed.products).toHaveLength(2 + PUBLICATION_MODULE_CATALOG.length * MODULE_TARGETS.length);
  expect(parsed.products.filter(product => product.module === 'pi-durable')).toHaveLength(MODULE_TARGETS.length);
  expect(() => parseIndependentPublicationRequest(JSON.stringify({
    ...input,
    products: input.products.map(product => product.module === 'pi-durable'
      ? { ...product, module: 'claude-acp' } : product),
  }))).toThrow('Exact registered product/target coordinates required');
  expect(Object.isFrozen(parsed.products)).toBe(true);
  expect(Object.isFrozen(parsed.products.at(-1))).toBe(true);
  expect(parsed.products[0].sourceSha).not.toBe(parsed.products[1].sourceSha);
  expect('mutationAllowed' in parsed).toBe(false);
});
it('rejects partial/duplicate/mixed-source selectors and publication claims before central acquisition', () => {
  const input = groupSelectors();
  for (const change of [
    { ...input, products: input.products.slice(0, -1) },
    { ...input, products: [...input.products, input.products[0]] },
    { ...input, published: true },
    { ...input, registry: 'https://elsewhere.invalid' },
    { ...input, products: input.products.map((row, index) => index ? row : { ...row, target: 'linux-x64' }) },
    { ...input, products: input.products.map((row, index) => index !== 2 ? row : { ...row, target: 'win32-x64' }) },
    { ...input, products: input.products.map(row => row.module !== 'pi-durable' || !('target' in row) || row.target !== 'linux-arm64' ? row
      : { ...row, module: 'custom-library' }) },
    { ...input, products: input.products.map((row, index) => index !== 2 ? row : { ...row, sourceSha: 'd'.repeat(40), runHeadSha: 'd'.repeat(40) }) },
  ]) expect(() => parseIndependentPublicationRequest(JSON.stringify(change))).toThrow();
  for (const extra of [{ version: '1.2.3' }, { tag: 'latest' }, { legalQualified: true }, { path: '/tmp/file' }, { archiveBytes: 1 }, { registryConsumer: { passed: true } }]) {
    expect(() => parseIndependentPublicationRequest(JSON.stringify({ ...input,
      products: input.products.map((row, index) => index ? row : { ...row, ...extra }) }))).toThrow();
  }
  expect(() => parseIndependentPublicationRequest(' '.repeat(16385))).toThrow('budget');
});


it('matching-host registry consumer route derives native runners and shared artifact names without publisher authority', () => {
  const input = JSON.stringify(groupSelectors());
  const darwin = resolveRegistryConsumerRoute(input, 'afs', 'darwin-x64', { runId: 42, runAttempt: 2 });
  expect(darwin.runner).toBe('macos-15-intel');
  expect(darwin.artifactName).toBe('xpod-registry-consumer-afs-darwin-x64-' + coordinate.sourceSha + '-42-2');
  expect(resolveRegistryConsumerRoute(input, 'api', 'linux-arm64', { runId: 42, runAttempt: 2 }).runner).toBe('ubuntu-24.04-arm');
  const pi = resolveRegistryConsumerRoute(input, 'pi-durable', 'linux-arm64', { runId: 42, runAttempt: 2 }, 'prepublish');
  expect(pi.runner).toBe('ubuntu-24.04-arm');
  expect(pi.artifactName).toBe('xpod-archive-consumer-pi-durable-linux-arm64-' + coordinate.sourceSha + '-42-2');
  expect(resolveRegistryConsumerRoute(input, 'cli', 'portable', { runId: 42, runAttempt: 2 }).runner).toBe('ubuntu-24.04');
  expect(() => resolveRegistryConsumerRoute(input, 'cli', 'linux-x64', { runId: 42, runAttempt: 2 })).toThrow('exact admitted product locator');
  expect(() => resolveRegistryConsumerRoute(input, 'css', 'win32-x64', { runId: 42, runAttempt: 2 })).toThrow();
  expect('mutationAllowed' in darwin).toBe(false);
});

it('actual parent supervision leaves observer output fresh and preserves its own native supervision', async () => {
  const fs = require('node:fs') as typeof import('node:fs');
  const path = require('node:path') as typeof import('node:path');
  const { runPublicationCommand } = require('../../scripts/lib/afs-publication-command.cjs');
  const base = path.resolve('.test-data'); fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, 'consumer-parent-child-'));
  try {
    const directories = reserveRegistryConsumerProducerDirectories(path.join(root, 'consumer'));
    expect(fs.existsSync(directories.output)).toBe(false);
    const child = path.join(root, 'child.cjs');
    fs.writeFileSync(child, `const fs=require('node:fs'),path=require('node:path');const output=process.argv[2];
if(fs.existsSync(output))throw Error('observer requires fresh evidenceDirectory');
fs.mkdirSync(output);fs.mkdirSync(path.join(output,'central-supervision'));
fs.writeFileSync(path.join(output,'central-supervision','observer-original.txt'),'actual observer sentinel');
fs.writeFileSync(path.join(output,'result.json'),JSON.stringify({fixture:'directory lifecycle only'}));
console.log('owned observer child closed');`);
    const outcome = await runPublicationCommand(process.execPath, [child, directories.output], { cwd: root,
      env: { PATH: path.dirname(process.execPath) }, evidence: directories.producer,
      label: 'registry-consumer', timeoutMs: 5000, rawLimit: 16384 });
    expect([outcome.code, outcome.actualWait, outcome.actualClose, outcome.groupAbsent]).toEqual([0,true,true,true]);
    copyRegistryConsumerProducerOriginals(directories, outcome);
    expect(fs.readFileSync(path.join(directories.output,'central-supervision','observer-original.txt'),'utf8')).toBe('actual observer sentinel');
    expect(fs.readdirSync(path.join(directories.output,'producer-supervision')).length).toBe(3);
    expect(() => copyRegistryConsumerProducerOriginals(directories, { ...outcome, groupAbsent:false })).toThrow('closure incomplete');
  } finally { fs.rmSync(root, { recursive:true, force:true }); }
}, 10000);

