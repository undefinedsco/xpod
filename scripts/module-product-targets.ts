/** Producer capabilities projected from the canonical installation target catalog. */
import { MODULE_TARGETS, modulePackageName } from '../packages/xpod-cli/src/module-catalog';

/** Native CI routing only; this does not declare any product/native source available. */
export function moduleProductRunner(platform: string, arch: string): string {
  if (!MODULE_TARGETS.some(row => row.platform === platform && row.arch === arch)) throw Error('Unsupported runner target');
  return platform === 'darwin' ? (arch === 'arm64' ? 'macos-15' : 'macos-15-intel')
    : (arch === 'arm64' ? 'ubuntu-24.04-arm' : 'ubuntu-24.04');
}

export function productTargets(module: string) {
  if (module !== 'api' && module !== 'css') throw Error('Unsupported product module');
  return MODULE_TARGETS.map(({ platform, arch }) => ({
    target: `${platform}-${arch}`, platform, arch,
    runner: moduleProductRunner(platform, arch),
    name: modulePackageName(module, platform, arch)!,
    nativeSourceAvailable: true,
    status: 'production-declared-unverified' as const,
  }));
}

export function productTarget(module: string, target: string, host?: { platform: string; arch: string }) {
  const row = productTargets(module).find(row => row.target === target);
  if (!row) throw Error('Unsupported product target');
  if (host && (row.platform !== host.platform || row.arch !== host.arch)) throw Error('Native producer host/target mismatch');
  return row;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const module = args[0];
  if (!module || args.length > 3 || (args[2] && args[2] !== '--require-host')) throw Error('Usage: module-product-targets.ts api|css [target [--require-host]]');
  console.log(JSON.stringify(args[1] ? productTarget(module, args[1], args[2] ? { platform: process.platform, arch: process.arch } : undefined)
    : { include: productTargets(module) }));
}
