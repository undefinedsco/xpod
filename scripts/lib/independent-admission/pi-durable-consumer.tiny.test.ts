import { expect, test } from 'bun:test';
import { inspectPiDurableConsumerOriginals, piDurableConsumerArguments, piDurableConsumerBuildArguments,
  piDurableConsumerRuntimes, type PiDurableConsumerStage } from './pi-durable-consumer';

function fixture(stage: PiDurableConsumerStage) {
  const product = { package: '@undefineds.co/xpod-pi-durable-darwin-arm64', version: '0.1.0-rc.1',
    target: 'darwin-arm64', sourceSha: 'a'.repeat(40), integrity: 'sha512-fixture',
    archiveSha256: 'b'.repeat(64), archiveBytes: 123 };
  const members = [{ path: 'package.json', sha256: 'c'.repeat(64), bytes: 42, mode: 0o644 }];
  const driver = '/checkout/scripts/pi-durable/verify-preview.ts', compiled = '/checkout/.test-data/verify-node.mjs';
  const args = piDurableConsumerArguments(stage, '/private/product.tgz', product.version);
  const commands = { 'pi-build-node': piDurableConsumerBuildArguments(driver, compiled),
    'pi-node': [compiled, ...args], 'pi-bun': ['--no-env-file', driver, ...args] };
  const outputs = Object.fromEntries(Object.entries(piDurableConsumerRuntimes).map(([runtime, runtimeVersion]) => [
    'pi-' + runtime, { schemaVersion: 1, kind: 'pi-durable-installed-consumer', name: product.package,
      version: product.version, integrity: product.integrity, manifestSha256: members[0]!.sha256, platform: 'darwin',
      arch: 'arm64', runtime, runtimeVersion, transport: stage === 'prepublish' ? 'archive' : 'registry',
      metadataRequests: stage === 'prepublish' ? 2 : 1, archiveDownloads: 1, modelRequests: 1, reopened: true },
  ]));
  const inspect = () => inspectPiDurableConsumerOriginals({ stage, product, members,
    closedCommand: label => ({ args: commands[label] }),
    readStdout: label => Buffer.from('Pi Durable consumer evidence ' + JSON.stringify(outputs[label]) + '\n') });
  return { inspect, commands, outputs };
}

test('Pi Durable requires matching archive and registry command/readback profiles', () => {
  expect(() => fixture('prepublish').inspect()).not.toThrow();
  expect(() => fixture('postpublish').inspect()).not.toThrow();
  const wrongTransport = fixture('postpublish');
  wrongTransport.outputs['pi-bun']!.transport = 'archive';
  expect(wrongTransport.inspect).toThrow('installed device readback differs');
  const wrongFlag = fixture('postpublish');
  wrongFlag.commands['pi-node'].splice(-2, 1);
  expect(wrongFlag.inspect).toThrow('fixed matching-host consumer command required');
});

test('Pi Durable rejects a different installed manifest or a reopened turn that used the model again', () => {
  const wrongManifest = fixture('prepublish');
  wrongManifest.outputs['pi-node']!.manifestSha256 = 'd'.repeat(64);
  expect(wrongManifest.inspect).toThrow('installed device readback differs');
  const wrongResume = fixture('prepublish');
  wrongResume.outputs['pi-bun']!.modelRequests = 2;
  expect(wrongResume.inspect).toThrow('installed device readback differs');
});
