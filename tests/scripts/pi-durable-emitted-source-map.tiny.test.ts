import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { PI_DURABLE_EMITTED_MAP_LIMIT } from '../../scripts/pi-durable/product-contract';
import { removePiDurableBuildDebugId, verifyPiDurableBuildSources } from '../../scripts/pi-durable/emitted-source-map';

const debugId = '0123456789ABCDEF0123456789ABCDEF';
const trailer = `\n//# debugId=${debugId}\n`;
const sourceA = 'export const a: number = 1;\n';
const sourceB = 'export const b: number = 2;\n';
const unusedSource = 'export type Unused = string;\n';
const packageSource = '{"name":"@example/pkg","version":"1.0.0"}\n';
const entryBody = Buffer.from('// src/a.ts\nvar a = 1;\n\nexport {\n  a\n};\n');
const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

interface Expected {
  path: string;
  sha256: string;
  bytes: number;
  bytesInOutput: number;
}

const expectedEntries = (): Expected[] => [
  { path: 'src/a.ts', sha256: sha256(sourceA), bytes: Buffer.byteLength(sourceA), bytesInOutput: 40 },
  { path: 'packages/example/src/b.ts', sha256: sha256(sourceB), bytes: Buffer.byteLength(sourceB), bytesInOutput: 40 },
  { path: 'node_modules/@example/pkg/package.json', sha256: sha256(packageSource),
    bytes: Buffer.byteLength(packageSource), bytesInOutput: 80 },
  { path: 'src/unused.ts', sha256: sha256(unusedSource), bytes: Buffer.byteLength(unusedSource), bytesInOutput: 0 },
];

function mapBytes(overrides: Record<string, unknown> = {}, omit: string[] = []): Buffer {
  const value: Record<string, unknown> = {
    version: 3,
    sources: ['src/a.ts', 'packages/example/src/b.ts'],
    sourcesContent: [sourceA, sourceB],
    mappings: ';AAAA,CAAC;AACA',
    debugId,
    names: [],
    ...overrides,
  };
  for (const key of omit) delete value[key];
  return Buffer.from(JSON.stringify(value) + '\n', 'utf8');
}

describe('Pi Durable emitted entry debug id', () => {
  it('strips only the exact terminal bytes and preserves the entry bytes', () => {
    const entry = Buffer.concat([entryBody, Buffer.from(trailer)]);
    const stripped = removePiDurableBuildDebugId(entry);
    expect(stripped.debugId).toBe(debugId);
    expect(stripped.entry.equals(entryBody)).toBe(true);
    expect(entry.subarray(0, entryBody.length).equals(stripped.entry)).toBe(true);
  });

  it('rejects suffix drift instead of re-encoding the entry', () => {
    for (const bytes of [
      entryBody,
      Buffer.concat([entryBody, Buffer.from('\n')]),
      Buffer.concat([entryBody, Buffer.from(`\n//# debugId=${debugId.toLowerCase()}\n`)]),
      Buffer.concat([entryBody, Buffer.from(`\n//# debugId=${'A'.repeat(31)}\n`)]),
      Buffer.concat([entryBody, Buffer.from(`\n//# debugId=${debugId}\n\n`)]),
      Buffer.concat([entryBody, Buffer.from(`\r\n//# debugId=${debugId}\r\n`)]),
    ]) {
      expect(() => removePiDurableBuildDebugId(bytes)).toThrow('exact terminal debugId trailer required');
    }
  });
});

describe('Pi Durable detached external source map', () => {
  it('checks all mapped sources and returns the remaining inlined package manifests', () => {
    const result = verifyPiDurableBuildSources(mapBytes(), expectedEntries(), debugId);
    expect(result.mapped).toBe(2);
    expect(result.json).toEqual([
      { path: 'node_modules/@example/pkg/package.json', sha256: sha256(packageSource), bytes: Buffer.byteLength(packageSource) },
    ]);
  });

  it('rejects missing or changed debugId', () => {
    expect(() => verifyPiDurableBuildSources(mapBytes({}, ['debugId']), expectedEntries(), debugId))
      .toThrow('source map debugId differs');
    expect(() => verifyPiDurableBuildSources(mapBytes({ debugId: 'A'.repeat(32) }), expectedEntries(), debugId))
      .toThrow('source map debugId differs');
    expect(() => verifyPiDurableBuildSources(mapBytes(), expectedEntries(), debugId.toLowerCase()))
      .toThrow('exact uppercase debugId required');
  });

  it('rejects malformed, non-v3 and unbounded map JSON', () => {
    const cases: readonly [Buffer, string][] = [
      [Buffer.from('not json\n'), 'valid v3 source map JSON required'],
      [mapBytes({ version: 2 }), 'source map version 3 required'],
      [mapBytes({ sourcesContent: [sourceA] }), 'source content coverage differs'],
      [mapBytes({ mappings: '' }), 'source map mappings required'],
      [mapBytes({ names: [1] }), 'source map names are malformed'],
      [mapBytes({ sourceRoot: '' }), 'unexpected source map metadata: sourceRoot'],
      [Buffer.alloc(0), 'bounded detached source map required'],
      [Buffer.alloc(PI_DURABLE_EMITTED_MAP_LIMIT + 1), 'bounded detached source map required'],
    ];
    for (const [bytes, message] of cases) {
      expect(() => verifyPiDurableBuildSources(bytes, expectedEntries(), debugId)).toThrow(message);
    }
  });

  it('rejects path aliases, duplicate sources and malformed inventory entries', () => {
    const b = 'packages/example/src/b.ts';
    expect(() => verifyPiDurableBuildSources(
      mapBytes({ sources: ['./src/a.ts', b], sourcesContent: [sourceA, sourceB] }), expectedEntries(), debugId))
      .toThrow('non-canonical source path');
    expect(() => verifyPiDurableBuildSources(
      mapBytes({ sources: ['src/a.ts', 'src/a.ts'], sourcesContent: [sourceA, sourceA] }), expectedEntries(), debugId))
      .toThrow('duplicate mapped source: src/a.ts');

    const duplicate = expectedEntries();
    duplicate.push({ ...duplicate[0]! });
    expect(() => verifyPiDurableBuildSources(mapBytes(), duplicate, debugId))
      .toThrow('duplicate source inventory entry');

    for (const patch of [{ path: 'src/../src/a.ts' }, { sha256: 'A'.repeat(64) },
      { bytes: -1 }, { bytesInOutput: 1.5 }, { path: '/src/a.ts' }] as const) {
      const malformed = expectedEntries();
      malformed[0] = { ...malformed[0]!, ...patch };
      expect(() => verifyPiDurableBuildSources(mapBytes(), malformed, debugId))
        .toThrow('malformed source inventory entry');
    }
  });

  it('rejects unknown, zero-byte and uncovered non-JSON sources', () => {
    expect(() => verifyPiDurableBuildSources(mapBytes({
      sources: ['src/a.ts', 'src/unknown.ts', 'packages/example/src/b.ts'],
      sourcesContent: [sourceA, sourceB, sourceB],
    }), expectedEntries(), debugId)).toThrow('mapped source is absent from the input inventory');

    expect(() => verifyPiDurableBuildSources(mapBytes({
      sources: ['src/a.ts', 'packages/example/src/b.ts', 'src/unused.ts'],
      sourcesContent: [sourceA, sourceB, unusedSource],
    }), expectedEntries(), debugId)).toThrow('zero-byte contribution source is mapped');

    expect(() => verifyPiDurableBuildSources(mapBytes({
      sources: ['src/a.ts'], sourcesContent: [sourceA],
    }), expectedEntries(), debugId)).toThrow('positive-output source is not mapped: packages/example/src/b.ts');
  });

  it('rejects source text, hash and length differences', () => {
    const sameLength = sourceA.replace('1', '3');
    expect(() => verifyPiDurableBuildSources(
      mapBytes({ sourcesContent: [sameLength, sourceB] }), expectedEntries(), debugId))
      .toThrow('mapped source hash differs: src/a.ts');

    expect(() => verifyPiDurableBuildSources(
      mapBytes({ sourcesContent: [sourceA + '\n', sourceB] }), expectedEntries(), debugId))
      .toThrow('mapped source length differs: src/a.ts');

    const hashDrift = expectedEntries();
    hashDrift[0] = { ...hashDrift[0]!, sha256: '0'.repeat(64) };
    expect(() => verifyPiDurableBuildSources(mapBytes(), hashDrift, debugId))
      .toThrow('mapped source hash differs: src/a.ts');

    const byteDrift = expectedEntries();
    byteDrift[0] = { ...byteDrift[0]!, bytes: byteDrift[0]!.bytes + 1 };
    expect(() => verifyPiDurableBuildSources(mapBytes(), byteDrift, debugId))
      .toThrow('mapped source length differs: src/a.ts');
  });
});
