import { moduleDefinition, moduleTarget } from '../../../packages/xpod-cli/src/module-catalog';

/**
 * Package name of a historical module product. The products this admission verifies were
 * all published one package per target, including the API that is now one cross-platform
 * package (docs/module-publication-v2.md §10); current tooling uses modulePackageName.
 */
export function historicalModulePackageName(input: string, platform: string, arch: string): string | undefined {
  const definition = moduleDefinition(input);
  const target = moduleTarget(platform, arch);
  return definition && target ? `${definition.packagePrefix}-${target.platform}-${target.arch}` : undefined;
}
