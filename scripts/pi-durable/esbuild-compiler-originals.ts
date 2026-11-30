import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

export const PI_DURABLE_ESBUILD_VERSION = '0.28.1';
export const PI_DURABLE_ESBUILD_BANNER =
  'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);';

export const PI_DURABLE_ESBUILD_SOURCE = 'bb9db84c02433fbe37b3509f53f9f3e3cc48725e';

/** Source originals for the bytes esbuild injects into this optional module.
 * Source: evanw/esbuild at PI_DURABLE_ESBUILD_SOURCE. The exact LICENSE.md
 * also occurs in the verified wrapper npm archive for the same release. */
export const PI_DURABLE_ESBUILD_SOURCE_FILES = Object.freeze({
  license: Object.freeze({
    path: 'packages/xpod-cli/licenses/javascript/generated/1.4.2/objects/b40ec5baec7bb34fa5b1c09521fa3cd52d5fad7adafed74932a2010d3612a681.txt',
    upstreamPath: 'LICENSE.md',
    sha256: 'b40ec5baec7bb34fa5b1c09521fa3cd52d5fad7adafed74932a2010d3612a681',
  }),
  runtime: Object.freeze({
    path: 'scripts/pi-durable/esbuild-original/0.28.1/runtime.go',
    upstreamPath: 'internal/runtime/runtime.go',
    sha256: 'f198574bac5592f0b39a2165bd38651b185e5a5cbc75d864092e555d459b94d8',
  }),
});

interface MemberPin {
  readonly name: string;
  readonly member: string;
  readonly integrity: string;
  readonly sha256: string;
}

const wrapper: MemberPin = {
  name: 'esbuild',
  member: 'lib/main.js',
  integrity: 'sha512-HrJrvZv5ayxBzPfwphOoNzkzOIIlifzk0KJrGK2c8R4+LKpMtpYLQeUdjnwjWv/LZlkH2laZk+4w78pi99D4Vw==',
  sha256: '8331fe1d8b3a07381f33cc425fcfaa94776e263113653f80ec3ba433e9657e73',
};

const platforms: Readonly<Record<string, readonly [integrity: string, sha256: string]>> = Object.freeze({
  'darwin-arm64': ['sha512-TZbWkQY7kvTAXbXUT7uVACR5cMHsDiSz9z7ZKAX/RTq/WJEk3QyRr0wZpNhBDX+/0CtdqUIJlOiodQcta6tY3Q==',
    'e2dc9a52440a2a34f09434a2f4843cb1e30f84e40dcf238976ec61ef8cd7f36a'],
  'darwin-x64': ['sha512-zfdzgK9ACBNZLI/CyHTOx81SyNbM6YXn7rxSgX97VjyiPl9W1i4Ka4fgKECEoFCKGpvBj5qArWIGgQjOwkgskQ==',
    'dd53ccf32f9b5b3ab30d41388ef1fc8f81c44ca57ee7a32a7364a1753308d009'],
  'linux-arm64': ['sha512-yHs+0uc8+nvEAfAfxrWQKK5peSNzBc4PegcMO0EJ2hT71uA7vB8Ihg2e77R2P7SG5uYjPbHlLLmve4LLLRCf0g==',
    '51e829ba36f36be6d9aea6e329ddc4f9350302339b16aaca96a3cb97f64a8ebb'],
  'linux-x64': ['sha512-u/anNYF2mmVOEDwLtnQ1wOr3EZ9sTNGLWrsYGYwHWzGA3Si84IOkHXlbWTD1NB+9/1lcnweYKO54uhxZydNzfA==',
    '0c6588b092a2c291a72bab90659f3c9e0e25e0fe59c9ac12b4dae4d945e5548c'],
});

function readOriginal(filename: string, name: string, expected: string, maximum: number, executable = false): Buffer {
  const stat = lstatSync(filename);
  if (realpathSync(filename) !== filename || !stat.isFile() || stat.size < 1 || stat.size > maximum
    || (executable && !(stat.mode & 0o111))) throw Error('Expected an ordinary Pi Durable compiler original: ' + name);
  const bytes = readFileSync(filename);
  if (bytes.length !== stat.size || createHash('sha256').update(bytes).digest('hex') !== expected) {
    throw Error('Pi Durable compiler original differs: ' + name);
  }
  return bytes;
}

function compilerMember(root: string, pin: MemberPin, executable: boolean): string {
  const filename = path.join(root, 'node_modules', pin.name, pin.member);
  readOriginal(filename, pin.name, pin.sha256, 32 * 1024 ** 2, executable);
  return filename;
}

export function readPiDurableEsbuildSourceFiles(root: string): Readonly<{ license: Buffer; runtime: Buffer }> {
  const buildRoot = realpathSync(root);
  const read = ({ path: relative, upstreamPath, sha256 }: typeof PI_DURABLE_ESBUILD_SOURCE_FILES.license | typeof PI_DURABLE_ESBUILD_SOURCE_FILES.runtime) =>
    readOriginal(path.join(buildRoot, relative), upstreamPath, sha256, 64 * 1024);
  return Object.freeze({
    license: read(PI_DURABLE_ESBUILD_SOURCE_FILES.license),
    runtime: read(PI_DURABLE_ESBUILD_SOURCE_FILES.runtime),
  });
}

function memberForTarget(target: string): MemberPin {
  const pin = Object.prototype.hasOwnProperty.call(platforms, target) ? platforms[target] : undefined;
  if (!pin) throw Error('Unsupported Pi Durable compiler target');
  return { name: '@esbuild/' + target, member: 'bin/esbuild', integrity: pin[0], sha256: pin[1] };
}

/** The producer's exact compiler declaration. This data by itself is not an original receipt. */
export function piDurableEsbuildCompilerBinding(target: string) {
  return Object.freeze({
    kind: 'esbuild' as const,
    version: PI_DURABLE_ESBUILD_VERSION,
    sourceCommit: PI_DURABLE_ESBUILD_SOURCE,
    target,
    wrapper: Object.freeze({ ...wrapper }),
    executable: Object.freeze(memberForTarget(target)),
  });
}

/** Lock records have already been read from the requested source original. */
export function verifyPiDurableEsbuildLock(
  lock: ReadonlyMap<string, string>,
  target: string,
): Readonly<{ wrapper: MemberPin; executable: MemberPin }> {
  const executable = memberForTarget(target);
  for (const pin of [wrapper, executable]) {
    if (lock.get(pin.name + '@' + PI_DURABLE_ESBUILD_VERSION) !== pin.integrity) {
      throw Error('Pi Durable compiler lock original differs: ' + pin.name);
    }
  }
  return Object.freeze({ wrapper: Object.freeze({ ...wrapper }), executable: Object.freeze(executable) });
}

/**
 * Load only the release files this worktree declares. The official wrapper
 * captures its binary override when loaded, so previously loaded module state
 * and an unrelated override are refused before any compiler is started.
 */
export function loadPiDurableEsbuildCompiler(root: string, lock: ReadonlyMap<string, string>) {
  const buildRoot = realpathSync(root);
  const target = process.platform + '-' + process.arch;
  const originals = verifyPiDurableEsbuildLock(lock, target);
  const entry = compilerMember(buildRoot, originals.wrapper, false);
  const binary = compilerMember(buildRoot, originals.executable, true);
  const read = createRequire(entry);
  if (read.cache[entry]) throw Error('Pi Durable requires an unused compiler wrapper');
  const override = process.env.ESBUILD_BINARY_PATH;
  if ((override !== undefined && override !== binary)
    || read.resolve(originals.executable.name + '/' + originals.executable.member) !== binary) {
    throw Error('Pi Durable compiler resolution differs');
  }
  const compiler: Pick<typeof import('esbuild'), 'build' | 'version' | 'stop'> = read(entry);
  if (compiler.version !== PI_DURABLE_ESBUILD_VERSION || typeof compiler.build !== 'function') {
    throw Error('Unsupported Pi Durable compiler');
  }
  return {
    compiler, target, originals,
    verifyUnchanged() {
      compilerMember(buildRoot, originals.wrapper, false);
      compilerMember(buildRoot, originals.executable, true);
    },
  };
}
