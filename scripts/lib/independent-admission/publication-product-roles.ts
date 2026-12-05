import { PUBLICATION_MODULE_CATALOG, MODULE_TARGETS, type PublicationModuleId } from '../../../packages/xpod-cli/src/module-catalog';

/** Publication-facing product roles. `client` and `cli` are the two portable
 * products; every other role is one exact catalog module bound to a platform
 * target. This module describes roles only and grants no admission or permit. */
export type PublicationProductRole = 'client' | 'cli' | PublicationModuleId;

/** One portable entry per portable role plus one entry per module/target row. */
export const PUBLICATION_PRODUCT_MAX = 2 + PUBLICATION_MODULE_CATALOG.length * MODULE_TARGETS.length;

const PORTABLE_PRODUCT_ROLES = ['client', 'cli'] as const;
const MODULE_IDS: ReadonlySet<string> = new Set(PUBLICATION_MODULE_CATALOG.map(row => row.id));
const MODULE_TARGET_NAMES: ReadonlySet<string> = new Set(MODULE_TARGETS.map(({ platform, arch }) => `${platform}-${arch}`));

export function isPortableProductRole(value: unknown): value is 'client' | 'cli' {
  return typeof value === 'string' && (PORTABLE_PRODUCT_ROLES as readonly string[]).includes(value);
}

export function isPublicationProductRole(value: unknown): value is PublicationProductRole {
  return isPortableProductRole(value) || (typeof value === 'string' && MODULE_IDS.has(value));
}

/** Portable roles are targetless; a valid catalog module requires exactly one
 * canonical catalog target string. Unknown roles never match a target. */
export function isPublicationProductTarget(module: unknown, target: unknown): boolean {
  if (isPortableProductRole(module)) return target === undefined;
  if (typeof module !== 'string' || !MODULE_IDS.has(module)) return false;
  return typeof target === 'string' && MODULE_TARGET_NAMES.has(target);
}
