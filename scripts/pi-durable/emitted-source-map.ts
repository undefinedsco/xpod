import { createHash } from 'node:crypto';
import { PI_DURABLE_EMITTED_MAP_LIMIT } from './product-contract';

// Bun 1.4.2 appends exactly "\n//# debugId=<32 uppercase hex>\n" to an external
// sourcemap entry. Strip exactly those bytes and never re-encode the entry.
const DEBUG_ID_TRAILER_BYTES = 46;
const INPUT_LIMIT = 20_000;

interface ExpectedSource {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly bytesInOutput: number;
}

interface MappedSource {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}

function fail(message: string): never {
  throw new Error('Pi Durable emitted source map: ' + message);
}

/** Full original canonical paths only: no aliases, traversal, URLs or locals. */
function canonicalPath(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512
    && !value.startsWith('/')
    && !/[\\\u0000-\u001f\u007f:?#]/u.test(value)
    && value.split('/').every(part => part.length > 0 && part !== '.' && part !== '..');
}

function count(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function parseMap(text: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    fail('valid v3 source map JSON required');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('v3 source map object required');
  return value as Record<string, unknown>;
}

/** Remove only the exact terminal Bun debug-id trailer from an emitted entry. */
export function removePiDurableBuildDebugId(bytes: Buffer): { entry: Buffer; debugId: string } {
  if (bytes.length <= DEBUG_ID_TRAILER_BYTES) fail('exact terminal debugId trailer required');
  const trailer = bytes.subarray(bytes.length - DEBUG_ID_TRAILER_BYTES).toString('latin1');
  const match = /^\n\/\/# debugId=([0-9A-F]{32})\n$/u.exec(trailer);
  if (!match) fail('exact terminal debugId trailer required');
  return { entry: bytes.subarray(0, bytes.length - DEBUG_ID_TRAILER_BYTES), debugId: match[1]! };
}

/**
 * Check the exact detached Bun external source map against the compiler notice
 * inventory. Paths are compared verbatim; no path is opened. A package.json may
 * be compiler-inlined and is returned to the caller for independent decoding.
 */
export function verifyPiDurableBuildSources(
  mapBytes: Buffer,
  expected: readonly ExpectedSource[],
  debugId: string,
): { mapped: number; json: readonly MappedSource[] } {
  if (!/^[0-9A-F]{32}$/u.test(debugId)) fail('exact uppercase debugId required');
  return verifyBuildSources(mapBytes, expected, debugId);
}

/** The direct esbuild map covers every positive source, including package.json. */
export function verifyPiDurableEsbuildBuildSources(
  mapBytes: Buffer,
  expected: readonly ExpectedSource[],
): { mapped: number } {
  return { mapped: verifyBuildSources(mapBytes, expected).mapped };
}

function verifyBuildSources(
  mapBytes: Buffer,
  expected: readonly ExpectedSource[],
  debugId?: string,
): { mapped: number; json: readonly MappedSource[] } {
  if (!Buffer.isBuffer(mapBytes) || mapBytes.length === 0 || mapBytes.length > PI_DURABLE_EMITTED_MAP_LIMIT) {
    fail('bounded detached source map required');
  }
  if (!Array.isArray(expected) || expected.length === 0 || expected.length > INPUT_LIMIT) {
    fail('bounded source inventory required');
  }

  const inventory = new Map<string, ExpectedSource>();
  for (const row of expected) {
    if (!row || typeof row !== 'object' || !canonicalPath(row.path)
      || typeof row.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(row.sha256)
      || !count(row.bytes) || !count(row.bytesInOutput)) {
      fail('malformed source inventory entry');
    }
    if (inventory.has(row.path)) fail('duplicate source inventory entry: ' + row.path);
    inventory.set(row.path, row);
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(mapBytes);
  } catch {
    fail('UTF-8 source map required');
  }
  const map = parseMap(text);

  const allowed = new Set(['version', 'sources', 'sourcesContent', 'mappings', 'names']);
  if (debugId !== undefined) allowed.add('debugId');
  for (const key of Object.keys(map)) {
    if (!allowed.has(key)) fail('unexpected source map metadata: ' + key);
  }
  if (map.version !== 3) fail('source map version 3 required');
  if (!Array.isArray(map.sources) || map.sources.length === 0 || map.sources.length > inventory.size) {
    fail('bounded source map sources required');
  }
  if (!Array.isArray(map.sourcesContent) || map.sourcesContent.length !== map.sources.length) {
    fail('source content coverage differs');
  }
  if (typeof map.mappings !== 'string' || map.mappings.length === 0) fail('source map mappings required');
  if (!Array.isArray(map.names) || map.names.some(name => typeof name !== 'string' || name.length === 0 || name.length > 512)) {
    fail('source map names are malformed');
  }
  if (debugId !== undefined && map.debugId !== debugId) fail('source map debugId differs');

  const mappedPaths = new Set<string>();
  for (let index = 0; index < map.sources.length; index++) {
    const path = map.sources[index];
    const content = map.sourcesContent[index];
    if (!canonicalPath(path)) fail('non-canonical source path: ' + String(path));
    if (typeof content !== 'string') fail('source content required: ' + path);
    if (mappedPaths.has(path)) fail('duplicate mapped source: ' + path);
    const row = inventory.get(path);
    if (!row) fail('mapped source is absent from the input inventory: ' + path);
    if (row.bytesInOutput === 0) fail('zero-byte contribution source is mapped: ' + path);
    const bytes = Buffer.from(content, 'utf8');
    if (bytes.length !== row.bytes) fail('mapped source length differs: ' + path);
    const digest = sha256(bytes);
    if (digest !== row.sha256) fail('mapped source hash differs: ' + path);
    mappedPaths.add(path);
  }

  const json: MappedSource[] = [];
  for (const { path, sha256, bytes, bytesInOutput } of inventory.values()) {
    if (bytesInOutput === 0 || mappedPaths.has(path)) continue;
    const inlinedPackageJson = path === 'package.json' || path.endsWith('/package.json');
    if (debugId === undefined || !inlinedPackageJson) fail('positive-output source is not mapped: ' + path);
    json.push({ path, sha256, bytes });
  }
  return { mapped: mappedPaths.size, json };
}
