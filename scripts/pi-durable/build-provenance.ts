import { isDeepStrictEqual } from 'node:util';
import { piDurableEsbuildCompilerBinding } from './esbuild-compiler-originals';

type EmittedMap =
  | { readonly compiler: 'bun'; readonly sha256: string; readonly debugId: string }
  | { readonly compiler: 'esbuild'; readonly sha256: string };

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function fail(message: string): never {
  throw Error('Pi Durable build provenance: ' + message);
}

/**
 * Interpret retained build metadata only. The archive paths, source authority,
 * compiler originals and independent replay are verified by their own callers.
 */
export function piDurableEmittedMapBinding(build: unknown): EmittedMap | undefined {
  if (!record(build)) fail('expected a build object');
  const { compiler, target, emittedSourceMap: map } = build;
  if (compiler === undefined && map === undefined) return undefined;
  if (!record(map) || typeof map.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(map.sha256)) {
    fail('exact detached map digest required');
  }
  const keys = Object.keys(map).sort().join(',');
  if (compiler === undefined) {
    if (keys !== 'debugId,sha256' || typeof map.debugId !== 'string' || !/^[0-9A-F]{32}$/u.test(map.debugId)) {
      fail('reviewed Bun map requires its emitted debugId');
    }
    return { compiler: 'bun', sha256: map.sha256, debugId: map.debugId };
  }
  if (typeof target !== 'string' || !record(compiler) || !isDeepStrictEqual(compiler, piDurableEsbuildCompilerBinding(target))) {
    fail('exact esbuild compiler declaration required');
  }
  if (keys !== 'sha256') fail('esbuild direct map accepts only its retained digest');
  return { compiler: 'esbuild', sha256: map.sha256 };
}
