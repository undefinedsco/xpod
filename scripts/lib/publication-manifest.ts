import { valid as validSemver } from 'semver';

/**
 * Exact version and publishable-manifest rules shared by the CLI publication,
 * the API producer and their receipts. Moved out of the source-registration
 * release plan (docs/retire-source-registration.md §8).
 */
function fail(message: string): never { throw new Error(`Independent release: ${message}`); }
export type Reference = { path: string; sha256: string };
export interface ProductInputReceipt {
  schemaVersion: 1;
  kind: 'independent-product-input';
  sourceSha: string;
  package: string;
  version: string;
  target?: string;
  archiveSHA256: string;
  integrity: string;
  gates: Partial<Record<'source' | 'native' | 'legal' | 'consumer' | 'runtime-closure', Reference>>;
  runtimeClient?: { version: string; evidence: Reference };
}
export function exactVersion(value: unknown): value is string {
  // ModuleStore accepts exact versions without build metadata. Do not normalize
  // v-prefixes, whitespace or invalid numeric prerelease identifiers silently.
  return typeof value === 'string' && !value.includes('+') && validSemver(value) === value;
}
function dependency(value: unknown): void {
  if (typeof value !== 'string' || !value || value !== value.trim()
    || /[\u0000-\u001f\u007f]/u.test(value)
    || /^(?:workspace:|file:|link:|portal:|\.\.?[\\/]|\/|[A-Za-z]:|\\)/iu.test(value)
    || /@(?:workspace:|file:|link:|portal:)/iu.test(value)) fail('local/test dependency is not publishable');
}
function dependencyOverrides(value: unknown): void {
  if (typeof value === 'string') { dependency(value); return; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('invalid dependency override');
  for (const [selector, nested] of Object.entries(value)) {
    if (selector !== selector.trim() || /(?:^|@)(?:workspace:|file:|link:|portal:)/iu.test(selector)) fail('local/test override selector is not publishable');
    dependencyOverrides(nested);
  }
}
/** Validate only the publishing manifest; nested source manifests remain original material. */
export function assertPublicationDependencies(manifest: Record<string, any>): void {
  // The root is the publishing manifest. Nested distributions are original
  // material: their development metadata is not an installer dependency edge.
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies']) {
    for (const value of Object.values(manifest[field] ?? {})) {
      dependency(value);
    }
  }
  for (const field of ['overrides', 'resolutions']) {
    if (manifest[field] !== undefined) dependencyOverrides(manifest[field]);
  }
}
