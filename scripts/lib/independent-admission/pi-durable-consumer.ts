import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { historicalModulePackageName } from './historical-package-name';
import type { CollectedArtifactIdentity, CollectedArtifactMember } from './artifact-contract';

export type PiDurableConsumerStage = 'prepublish' | 'postpublish';
export const piDurableConsumerRuntimes = { node: '22.21.1', bun: '1.4.2' } as const;
export const piDurableConsumerLabels = ['pi-build-node', 'pi-node', 'pi-bun'] as const;
export const piDurableConsumerTimeoutMs = 480_000;
export const piDurableConsumerWriteBytes = 64 * 1024 ** 2;
export const piDurableConsumerDriver = 'scripts/pi-durable/verify-preview.ts';

export function isPiDurableConsumerProduct(identity: Pick<CollectedArtifactIdentity, 'package' | 'target'>): boolean {
  if (!identity.target) return false;
  const [platform, arch, extra] = identity.target.split('-');
  const name = extra === undefined ? historicalModulePackageName('pi-durable', platform, arch) : undefined;
  return name !== undefined && name === identity.package;
}

export function piDurableConsumerProfiles(stage: PiDurableConsumerStage) {
  const transport = stage === 'prepublish' ? 'archive' : 'registry';
  return Object.freeze(Object.keys(piDurableConsumerRuntimes).map(runtime => Object.freeze({
    profile: `${runtime}-${transport}-pi-device-reopen`, verified: true, pending: Object.freeze([] as string[]),
  })));
}

export function piDurableConsumerArguments(stage: PiDurableConsumerStage, archive: string, version: string): string[] {
  return [archive, '--version', version, ...(stage === 'postpublish' ? ['--registry'] : []), '--consumer-evidence'];
}

export function piDurableConsumerBuildArguments(driver: string, output: string): string[] {
  return ['--no-env-file', 'build', driver, '--target=node', '--format=esm', '--packages=external',
    '--define', '__XPOD_PACKAGED_CAPABILITIES__=true', '--outfile', output];
}

function fail(message: string): never { throw Error('Pi Durable consumer: ' + message); }

/** Check the supervisor's fixed commands and both local and transported device
 * readbacks against the collected archive. This parser issues no capability. */
export function inspectPiDurableConsumerOriginals(input: {
  product: CollectedArtifactIdentity; members: readonly CollectedArtifactMember[]; stage: PiDurableConsumerStage;
  closedCommand(label: typeof piDurableConsumerLabels[number]): { args: unknown };
  readStdout(label: typeof piDurableConsumerLabels[number]): Buffer;
}): void {
  const { product, members, stage } = input;
  if (!isPiDurableConsumerProduct(product) || !['prepublish', 'postpublish'].includes(stage)) fail('exact product and stage required');
  const manifest = members.find(row => row.path === 'package.json');
  if (!manifest) return fail('collected package manifest required');
  const build = input.closedCommand('pi-build-node').args;
  if (!Array.isArray(build) || typeof build[2] !== 'string' || !build[2].endsWith('/' + piDurableConsumerDriver)
    || typeof build[9] !== 'string' || path.basename(build[9]) !== 'verify-node.mjs'
    || !isDeepStrictEqual(build, piDurableConsumerBuildArguments(build[2], build[9]))) return fail('fixed Node consumer build required');

  const [platform, arch] = product.target!.split('-');
  const transport = stage === 'prepublish' ? 'archive' : 'registry';
  let archive: string | undefined;
  for (const [runtime, runtimeVersion] of Object.entries(piDurableConsumerRuntimes)) {
    const label = runtime === 'node' ? 'pi-node' : 'pi-bun';
    const args = input.closedCommand(label).args;
    const index = runtime === 'node' ? 1 : 2;
    if (!Array.isArray(args) || typeof args[index] !== 'string' || !path.isAbsolute(args[index]) || (archive !== undefined && archive !== args[index])
      || !isDeepStrictEqual(args, [
        ...(runtime === 'node' ? [build[9]] : ['--no-env-file', build[2]]),
        ...piDurableConsumerArguments(stage, args[index], product.version),
      ])) return fail('fixed matching-host consumer command required');
    archive = args[index];
    const lines = input.readStdout(label).toString('utf8').split('\n');
    const records = lines.filter(line => line.startsWith('Pi Durable consumer evidence '));
    if (records.length !== 1) return fail('exactly one device readback required');
    const record = JSON.parse(records[0]!.slice('Pi Durable consumer evidence '.length));
    const expected = { schemaVersion: 1, kind: 'pi-durable-installed-consumer', name: product.package,
      version: product.version, integrity: product.integrity, manifestSha256: manifest.sha256, platform, arch,
      runtime, runtimeVersion, transport, metadataRequests: stage === 'prepublish' ? 2 : 1,
      archiveDownloads: 1, modelRequests: 1, reopened: true };
    if (!isDeepStrictEqual(record, expected)) return fail('installed device readback differs from collected product or runtime');
  }
}
