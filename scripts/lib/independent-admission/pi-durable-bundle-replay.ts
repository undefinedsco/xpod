import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { isPackageNoticeDirectory } from '../../../packages/xpod-cli/src/javascript-notices';
import { assertCollectedPublicationCustody, collectedArtifactView } from './artifact-collector';
import type { CollectedArtifactView, DerivedSourceView } from './artifact-contract';
import { assertBunHelperOriginalCustody, bunHelperOriginalView } from './legal-bun-helpers';
import { assertRegistryLegalOriginalCustody, registryLegalOriginalView } from './legal-registry-originals';
import { isPiDurableConsumerProduct } from './pi-durable-consumer';
import { collectPiDurableReplayInputs, piDurableReplayCompilerOriginals, type PiDurableRegistryInputFile } from './pi-durable-source-inputs';
import { assertDerivedSourceCurrent, derivedSourceView } from './source-context';
import { PI_DURABLE_ESBUILD_SOURCE, PI_DURABLE_ESBUILD_SOURCE_FILES } from '../../pi-durable/esbuild-compiler-originals';
import { PI_DURABLE_EMITTED_MAP, PI_DURABLE_EMITTED_MAP_LIMIT } from '../../pi-durable/product-contract';

const { withOwnedTempRoot } = createRequire(import.meta.url)('../owned-temp-root.cjs');
const replayScript = fileURLToPath(new URL('../../pi-durable/verify-runtime-replay.ts', import.meta.url));
const run = promisify(execFile);
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const INPUT_BYTES_LIMIT = 16 * 1024 ** 2;
const MANIFEST_LIMIT = 64 * 1024;
const NOTICE_ROOT = 'packages/xpod-cli/licenses/javascript';
const METADATA_MEMBERS = Object.freeze(['licenses/index.json', 'provenance/build.json'] as const);

function fail(reason: string): never { throw Error('Pi Durable bundle replay: ' + reason); }

interface ReplayBinding {
  readonly artifact: CollectedArtifactView;
  readonly source: DerivedSourceView;
  assertCurrent(): void;
}
const replays = new WeakMap<object, ReplayBinding>();

export function assertPiDurableBundleReplayCustody(value: unknown): boolean {
  const replay = value && typeof value === 'object' ? replays.get(value) : undefined;
  if (!replay) return false;
  replay.assertCurrent();
  return true;
}

export function hasPiDurableBundleReplay(
  artifact: CollectedArtifactView, source: DerivedSourceView, originals: readonly unknown[],
): boolean {
  return originals.some(original => {
    const replay = original && typeof original === 'object' ? replays.get(original) : undefined;
    if (!replay || replay.artifact !== artifact || replay.source !== source) return false;
    replay.assertCurrent();
    return true;
  });
}

/** The replay independently regenerated both archive metadata members before
 * issuing this same-artifact proof. This does not clear referenced grants. */
export function replayedPiDurableMetadata(
  artifact: CollectedArtifactView, source: DerivedSourceView, originals: readonly unknown[],
): readonly string[] {
  return hasPiDurableBundleReplay(artifact, source, originals) ? METADATA_MEMBERS : [];
}

function isRegistryNotice(name: string): boolean {
  const slash = name.indexOf('/');
  return slash === -1 ? /^(?:licen[cs]e|notice|copying|copyright)(?:[._-].*)?$/iu.test(name)
    : isPackageNoticeDirectory(name.slice(0, slash));
}

function isolatedParent(): string {
  const parent = realpathSync(tmpdir());
  for (let current = parent; ; current = path.dirname(current)) {
    for (const name of ['node_modules', 'package.json', 'tsconfig.json', 'jsconfig.json', 'bunfig.toml']) {
      if (existsSync(path.join(current, name))) fail('ambient compiler inputs above temporary root');
    }
    if (path.dirname(current) === current) return parent;
  }
}

/** Rebuild from immutable Git and official registry archives, using the
 * artifact's exact compiler generation and the verifier host's original tool. */
export async function observePiDurableBundleReplay(input: {
  artifact: unknown; source: unknown; originals: readonly unknown[];
}): Promise<object | undefined> {
  const artifact = collectedArtifactView(input.artifact), source = derivedSourceView(input.source);
  if (!artifact || !source || !isPiDurableConsumerProduct(artifact.identity)) fail('real Pi Durable material handles required');
  const plan = collectPiDurableReplayInputs(artifact, source);
  if (!plan) return undefined;
  const lock = source.readTracked('bun.lock');
  const lockSha256 = hash(lock);
  const registry = input.originals.map(registryLegalOriginalView);
  const esbuild = piDurableReplayCompilerOriginals(artifact, source);
  const bun = esbuild ? undefined : input.originals.find(original => bunHelperOriginalView(original));
  if (!esbuild && !bun) fail('reviewed Bun compiler custody required');
  const tools = esbuild?.originals.map(pin => {
    const index = registry.findIndex(original => original?.name === pin.name && original.version === esbuild.version
      && original.integrity === pin.integrity && original.sourceSha === source.sourceSha && original.lockSha256 === lockSha256);
    if (index < 0) fail('official replay compiler absent: ' + pin.name);
    const original = registry[index]!;
    const member = original.members.find(row => row.path === pin.member);
    if (!member || member.sha256 !== pin.sha256
      || JSON.parse(original.readMetadata().toString()).gitHead !== PI_DURABLE_ESBUILD_SOURCE) {
      fail('compiler release original differs: ' + pin.name);
    }
    if (pin.name === esbuild.host.wrapper.name
      && hash(original.readMember('LICENSE.md')) !== PI_DURABLE_ESBUILD_SOURCE_FILES.license.sha256) {
      fail('official compiler license differs');
    }
    return { pin, original, capability: input.originals[index] };
  }) ?? [];
  const assertCurrent = () => {
    assertCollectedPublicationCustody(input.artifact);
    assertDerivedSourceCurrent(input.source);
    if (esbuild) {
      for (const tool of tools) assertRegistryLegalOriginalCustody(tool.capability);
    } else {
      assertBunHelperOriginalCustody(bun);
    }
  };
  assertCurrent();
  const parent = isolatedParent();
  const entry = artifact.members.find(row => row.path === 'entry.mjs')!;
  const expected = {
    bytes: entry.bytes, entrySha256: entry.sha256,
    mapSha256: hash(artifact.readProducerOriginal(PI_DURABLE_EMITTED_MAP, PI_DURABLE_EMITTED_MAP_LIMIT)),
    noticeSha256: hash(artifact.readMember(METADATA_MEMBERS[0], PI_DURABLE_EMITTED_MAP_LIMIT)),
    buildSha256: hash(artifact.readMember(METADATA_MEMBERS[1], PI_DURABLE_EMITTED_MAP_LIMIT)),
  };
  await withOwnedTempRoot('xpod-pi-replay-', async (directory: string) => {
    let bytesWritten = 0;
    const written = new Set<string>();
    const loads: string[] = [];
    const put = async (name: string, bytes: Buffer, executable = false) => {
      if (/[\\\x00-\x1f\x7f]/u.test(name) || name.split('/').some(part => !part || part === '.' || part === '..')) fail('invalid replay file path');
      if (written.has(name)) fail('duplicate replay file: ' + name);
      written.add(name);
      bytesWritten += bytes.length;
      if (bytesWritten > INPUT_BYTES_LIMIT) fail('sparse replay input byte budget exceeded');
      const target = path.join(directory, name);
      await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await writeFile(target, bytes, { flag: 'wx', mode: executable ? 0o500 : 0o400 });
    };
    const load = async (name: string, row: PiDurableRegistryInputFile, bytes: Buffer) => {
      if (bytes.length !== row.bytes || hash(bytes) !== row.sha256) fail('original replay input differs: ' + name);
      await put(name, bytes);
      loads.push(name);
    };
    for (const row of plan.trackedFiles) await load(row.path, row, source.readTracked(row.path));
    if (!written.has('package.json')) {
      const manifest = source.readTracked('package.json');
      if (manifest.length > MANIFEST_LIMIT) fail('bounded root manifest required');
      await put('package.json', manifest);
    }
    for (const group of plan.registry) {
      const original = registry.find(row => row?.sourceSha === source.sourceSha && row.lockSha256 === lockSha256
        && row.name === group.name && row.version === group.version && row.integrity === group.integrity);
      if (!original) fail('official replay package absent: ' + group.name);
      const members = new Map(original.members.map(row => [row.path, row]));
      const manifest = members.get('package.json');
      if (!manifest || manifest.bytes > MANIFEST_LIMIT) fail('bounded original manifest required: ' + group.name);
      for (const placement of group.placements) {
        if (placement.manifestSha256 && placement.manifestSha256 !== manifest.sha256) {
          fail('original replay placement manifest differs: ' + placement.logicalPath);
        }
        for (const row of placement.files) {
          const member = members.get(row.path);
          if (!member || member.bytes !== row.bytes || member.sha256 !== row.sha256
            || bytesWritten + row.bytes > INPUT_BYTES_LIMIT) fail('original replay member differs: ' + row.path);
          await load(placement.logicalPath + '/' + row.path, row, original.readMember(row.path));
        }
        const name = placement.logicalPath + '/package.json';
        if (!written.has(name)) await put(name, original.readMember('package.json'));
        for (const row of original.members.filter(row => isRegistryNotice(row.path))) {
          const notice = placement.logicalPath + '/' + row.path;
          if (!written.has(notice)) {
            if (bytesWritten + row.bytes > INPUT_BYTES_LIMIT) fail('sparse replay notice byte budget exceeded');
            await put(notice, original.readMember(row.path));
          }
        }
      }
    }
    for (const name of source.trackedPaths.filter(name => name.startsWith(NOTICE_ROOT + '/'))) {
      await put(name, source.readTracked(name));
    }
    if (esbuild) {
      if (!written.has('bun.lock')) await put('bun.lock', lock);
      for (const sourceFile of Object.values(PI_DURABLE_ESBUILD_SOURCE_FILES)) {
        const original = source.readTracked(sourceFile.path);
        if (hash(original) !== sourceFile.sha256) fail('compiler source original differs: ' + sourceFile.upstreamPath);
        if (!written.has(sourceFile.path)) await put(sourceFile.path, original);
      }
      for (const { pin, original } of tools) {
        if (pin.name !== esbuild.host.wrapper.name && pin.name !== esbuild.host.executable.name) continue;
        const placement = 'node_modules/' + pin.name;
        const bytes = original.readMember(pin.member);
        if (hash(bytes) !== pin.sha256) fail('replay compiler member bytes differ: ' + pin.name);
        await put(placement + '/package.json', original.readMember('package.json'));
        await put(placement + '/' + pin.member, bytes, pin.name === esbuild.host.executable.name);
      }
    }
    await put('replay-metafile.json', artifact.readProducerOriginal('inputs.json', PI_DURABLE_EMITTED_MAP_LIMIT));
    const { sourceSha, target, version } = artifact.identity;
    await put('replay-identity.json', Buffer.from(JSON.stringify({ sourceSha, target, version, lockSha256, ...(esbuild ? { compiler: 'esbuild' } : {}) })));
    await put('replay-loads.json', Buffer.from(JSON.stringify(loads)));
    await put('replay-bunfig.toml', Buffer.alloc(0));
    assertCurrent();
    const { stdout } = await run(process.execPath, ['--no-env-file', '--no-install', '--config=replay-bunfig.toml', replayScript], {
      cwd: directory, env: { HOME: directory, TMPDIR: directory, XDG_CONFIG_HOME: directory },
      timeout: 30_000, maxBuffer: 8192, killSignal: 'SIGKILL',
    }).catch(() => fail('reviewed compiler could not replay the bounded inputs'));
    const { bytes, entrySha256, mapSha256, noticeSha256, buildSha256 } = JSON.parse(stdout);
    if (bytes !== expected.bytes || entrySha256 !== expected.entrySha256 || mapSha256 !== expected.mapSha256) {
      fail('replayed entry or detached source map differs from collected original');
    }
    if (noticeSha256 !== expected.noticeSha256 || buildSha256 !== expected.buildSha256) {
      fail('regenerated notice index or build provenance differs from collected original');
    }
  }, { parent, identity: lstatSync(parent) });
  assertCurrent();
  const capability = Object.freeze({});
  replays.set(capability, { artifact, source, assertCurrent });
  return capability;
}
