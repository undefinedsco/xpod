import path from 'node:path';
import { decode, encode } from '@jridgewell/sourcemap-codec';
import { PI_DURABLE_EMITTED_MAP_LIMIT } from './product-contract';

const MAX_INPUTS = 8192;
const LINKED_MAP = /(?:^|(?<=\n))\/\/([#@])[ \t]*sourceMappingURL=[^\r\n]+(?=\r?\n?[ \t\r\n]*$)/u;
const FIELDS = ['version', 'sources', 'sourcesContent', 'mappings', 'names'];

interface Input {
  readonly path: string;
  readonly original: string;
  readonly compilerInput: string;
}

function fail(message: string): never {
  throw Error('Pi Durable esbuild source map: ' + message);
}

function relativeName(value: string): boolean {
  return value.length > 0 && value.length <= 512 && !/[\\\x00-\x1f\x7f:?#]/u.test(value)
    && value.split('/').every(part => part && part !== '.' && part !== '..');
}

function byteBound(bytes: Buffer, name: string): string {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > PI_DURABLE_EMITTED_MAP_LIMIT) {
    fail('bounded ' + name + ' required');
  }
  try {
    // Preserve a literal BOM so canonical source/entry byte hashing can detect it.
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    fail('valid UTF-8 required for ' + name);
  }
}

/**
 * Stop esbuild chaining a published JS file into the dependency's original map.
 * Replace only the map-directive marker. The source is still a comment and all
 * UTF-8 lengths and UTF-16 columns stay identical.
 */
export function omitEsbuildLinkedInputMap(original: string): { text: string; line?: number } {
  const match = LINKED_MAP.exec(original);
  if (!match) return { text: original };
  const marker = match.index + 2;
  return {
    text: original.slice(0, marker) + ' ' + original.slice(marker + 1),
    line: original.slice(0, marker).split('\n').length - 1,
  };
}

/**
 * Use original repository-relative paths and contents for exactly the byte-
 * contributing files. The producer supplies those files from its compiler graph.
 * Map labels only address the supplied inventory. They never trigger file reads.
 */
export function normalizePiDurableEsbuildMap(
  mapBytes: Buffer,
  entry: Buffer,
  mapDirectory: string,
  inputs: readonly Input[],
): Buffer {
  if (!relativeName(mapDirectory) || !Array.isArray(inputs) || !inputs.length || inputs.length > MAX_INPUTS) {
    fail('bounded map directory and input inventory required');
  }
  const map = JSON.parse(byteBound(mapBytes, 'compiler map'));
  if (!map || typeof map !== 'object' || Array.isArray(map) || Object.keys(map).length !== FIELDS.length
    || FIELDS.some(key => !Object.prototype.hasOwnProperty.call(map, key)) || map.version !== 3) fail('direct v3 compiler map required');
  if (!Array.isArray(map.sources) || !Array.isArray(map.sourcesContent) || map.sources.length !== inputs.length
    || map.sourcesContent.length !== inputs.length || !Array.isArray(map.names)
    || map.names.some((name: unknown) => typeof name !== 'string' || name.length > 512)
    || typeof map.mappings !== 'string' || !map.mappings.length || /[^A-Za-z0-9+/;,]/u.test(map.mappings)) {
    fail('compiler map inventory differs');
  }
  const labels = new Map<string, Input>();
  for (const input of inputs) {
    if (!relativeName(input.path)) fail('non-canonical input path');
    const label = path.posix.relative(mapDirectory, input.path);
    if (labels.has(label)) fail('duplicate input path: ' + input.path);
    labels.set(label, input);
  }
  const seen = new Set<string>();
  const lines: string[][] = [];
  const ignored = new Map<number, number>();
  const canonicalInputs = map.sources.map((label: unknown, index: number) => {
    const candidate = typeof label === 'string' ? labels.get(label) : undefined;
    if (!candidate || seen.has(candidate.path)) fail('unexpected or duplicate compiler source');
    if (map.sourcesContent[index] !== candidate.compilerInput) fail('compiler input content differs: ' + candidate.path);
    if (candidate.original !== candidate.compilerInput) {
      const allowed = omitEsbuildLinkedInputMap(candidate.original);
      if (!candidate.path.startsWith('node_modules/') || allowed.text !== candidate.compilerInput || allowed.line === undefined) {
        fail('unverified transformation of input: ' + candidate.path);
      }
      ignored.set(index, allowed.line);
    }
    seen.add(candidate.path);
    lines.push(candidate.original.split('\n'));
    return candidate;
  }) as Input[];

  // Decode and round-trip to reject malformed, non-canonical and reordered VLQ.
  const mappings = decode(map.mappings);
  if (encode(mappings) !== map.mappings) fail('non-canonical compiler mapping segments');
  const outputLines = byteBound(entry, 'emitted entry').split('\n');
  if (mappings.length > outputLines.length) fail('compiler map points beyond emitted entry');
  const covered = new Set<number>();
  for (const [line, segments] of mappings.entries()) {
    let previous = -1;
    for (const segment of segments) {
      const column = segment[0];
      if (column < previous || column < 0 || column > outputLines[line]!.length) fail('invalid generated position');
      previous = column;
      if (segment.length === 1) continue;
      if (segment.length !== 4 && segment.length !== 5) fail('invalid compiler mapping segment');
      const [, source, sourceLine, sourceColumn, name] = segment;
      const text = lines[source]?.[sourceLine];
      if (text === undefined || sourceColumn < 0 || sourceColumn > text.length || ignored.get(source) === sourceLine) {
        fail('invalid original compiler position');
      }
      if (name !== undefined && (name < 0 || name >= map.names.length)) fail('invalid compiler mapping name');
      covered.add(source);
    }
  }
  if (covered.size !== inputs.length) fail('mapped compiler source has no generated position');
  const canonical = Buffer.from(JSON.stringify({
    version: 3, sources: canonicalInputs.map(input => input.path),
    sourcesContent: canonicalInputs.map(input => input.original), mappings: map.mappings, names: map.names,
  }) + '\n');
  if (canonical.length > PI_DURABLE_EMITTED_MAP_LIMIT) fail('canonical map exceeds size bound');
  return canonical;
}
