import { MODULE_TARGETS, modulePackageName } from '../../packages/xpod-cli/src/module-catalog';
import { moduleProductRunner } from '../module-product-targets';

export function piDurableProductTargets() {
  return MODULE_TARGETS.map(({ platform, arch }) => ({
    target: `${platform}-${arch}`, platform, arch, runner: moduleProductRunner(platform, arch),
    name: modulePackageName('pi-durable', platform, arch)!,
    nativeSourceRequired: false,
  }));
}

export function piDurableProductTarget(target: string, host?: { platform: string; arch: string }) {
  const row = piDurableProductTargets().find(row => row.target === target);
  if (!row) throw new Error('Unsupported Pi Durable product target');
  if (host && (row.platform !== host.platform || row.arch !== host.arch)) throw new Error('Producer host/target mismatch');
  return row;
}

if (import.meta.main) {
  const [target, requireHost, ...extra] = process.argv.slice(2);
  if (extra.length || (requireHost && requireHost !== '--require-host')) {
    throw new Error('Usage: product-targets.ts [target [--require-host]]');
  }
  console.log(JSON.stringify(target ? piDurableProductTarget(target, requireHost ? process : undefined)
    : { include: piDurableProductTargets() }));
}
