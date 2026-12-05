import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { encode } from '@jridgewell/sourcemap-codec';
import { normalizePiDurableEsbuildMap, omitEsbuildLinkedInputMap } from '../../scripts/pi-durable/esbuild-source-map';

import { piDurableEmittedMapBinding } from '../../scripts/pi-durable/build-provenance';
import { piDurableEsbuildCompilerBinding } from '../../scripts/pi-durable/esbuild-compiler-originals';
import { verifyPiDurableEsbuildBuildSources } from '../../scripts/pi-durable/emitted-source-map';

const inputPath = 'node_modules/example/source.js';
const original = 'const answer = 42;\n//# sourceMappingURL=résultat.map\r\n';
const compilerInput = omitEsbuildLinkedInputMap(original).text;
const input = { path: inputPath, original, compilerInput };
const entry = Buffer.from('const answer = 42;\n');
const directory = 'preview';

const fixture = (replacements: Record<string, unknown> = {}) => Buffer.from(JSON.stringify({
  version: 3, sources: ['../' + inputPath], sourcesContent: [compilerInput],
  mappings: encode([[[0, 0, 0, 0]]]), names: [], ...replacements,
}));

describe('Pi Durable direct esbuild source map', () => {
  it('restores exact published source bytes without moving any mapped column', () => {
    expect(Buffer.byteLength(compilerInput)).toBe(Buffer.byteLength(original));
    expect(omitEsbuildLinkedInputMap(original).line).toBe(1);
    const normalized = JSON.parse(normalizePiDurableEsbuildMap(fixture(), entry, directory, [input]).toString());
    expect(normalized.sources).toEqual([inputPath]);
    expect(normalized.sourcesContent).toEqual([original]);
    expect(normalized.mappings).toBe(encode([[[0, 0, 0, 0]]]));
  });

  it('binds the canonical output to the notice inventory without a Bun debug ID', () => {
    const sha256 = createHash('sha256').update(original).digest('hex');
    const row = { path: inputPath, bytes: Buffer.byteLength(original), bytesInOutput: 1, sha256 };
    const normalized = normalizePiDurableEsbuildMap(fixture(), entry, directory, [input]);
    expect(verifyPiDurableEsbuildBuildSources(normalized, [row])).toEqual({ mapped: 1 });
    expect(() => verifyPiDurableEsbuildBuildSources(normalized, [{ ...row, sha256: 'a'.repeat(64) }]))
      .toThrow('mapped source hash differs');
    expect(() => verifyPiDurableEsbuildBuildSources(normalized, [row, { ...row, path: 'package.json' }]))
      .toThrow('positive-output source is not mapped');
    const withDebugId = Buffer.from(JSON.stringify({ ...JSON.parse(normalized.toString()), debugId: 'A'.repeat(32) }));
    expect(() => verifyPiDurableEsbuildBuildSources(withDebugId, [row]))
      .toThrow('unexpected source map metadata: debugId');
  });

  it('leaves executable and mid-file text unchanged', () => {
    for (const text of [
      'console.log("sourceMappingURL=bait");\n',
      '//# sourceMappingURL=bait.map\nconst answer = 42;\n',
      'const answer = 42;',
    ]) expect(omitEsbuildLinkedInputMap(text)).toEqual({ text });
  });

  it('rejects a previously chained input and relocated inputs outside the given graph', () => {
    for (const sources of [['../node_modules/example/source.ts'], ['../../' + inputPath], ['https://example.invalid/source.js']]) {
      expect(() => normalizePiDurableEsbuildMap(fixture({ sources }), entry, directory, [input]))
        .toThrow('unexpected or duplicate compiler source');
    }
  });

  it('rejects mismatched contents and unapproved prebuild mutation', () => {
    expect(() => normalizePiDurableEsbuildMap(fixture({ sourcesContent: [original] }), entry, directory, [input]))
      .toThrow('compiler input content differs');
    const mutated = compilerInput.replace('42', '49');
    expect(() => normalizePiDurableEsbuildMap(fixture({ sourcesContent: [mutated] }), entry, directory,
      [{ ...input, compilerInput: mutated }])).toThrow('unverified transformation');
  });

  it('rejects a mapping into the restored comment', () => {
    const mappings = encode([[[0, 0, 1, 0]]]);
    expect(() => normalizePiDurableEsbuildMap(fixture({ mappings }), entry, directory, [input]))
      .toThrow('invalid original compiler position');
  });

  it('requires valid generated positions and real coverage for every label', () => {
    expect(() => normalizePiDurableEsbuildMap(fixture({ mappings: encode([[[0]]]) }), entry, directory, [input]))
      .toThrow('mapped compiler source has no generated position');
    expect(() => normalizePiDurableEsbuildMap(fixture({ mappings: encode([[[1000, 0, 0, 0]]]) }), entry, directory, [input]))
      .toThrow('invalid generated position');
    expect(() => normalizePiDurableEsbuildMap(fixture({ sourceRoot: '../' }), entry, directory, [input]))
      .toThrow('direct v3 compiler map required');
  });
});

describe('retained Pi Durable map provenance', () => {
  const sha256 = 'b'.repeat(64);
  const debugId = 'A'.repeat(32);
  const target = 'darwin-arm64';
  const compiler = piDurableEsbuildCompilerBinding(target);

  it('keeps historical Bun maps and binds direct maps to the exact compiler target', () => {
    expect(piDurableEmittedMapBinding({})).toBeUndefined();
    expect(piDurableEmittedMapBinding({ emittedSourceMap: { sha256, debugId } }))
      .toEqual({ compiler: 'bun', sha256, debugId });
    expect(piDurableEmittedMapBinding({ target, compiler, emittedSourceMap: { sha256 } }))
      .toEqual({ compiler: 'esbuild', sha256 });
  });

  it('rejects cross-target claims, tampered compiler members and fabricated debug IDs', () => {
    expect(() => piDurableEmittedMapBinding({ target: 'linux-arm64', compiler, emittedSourceMap: { sha256 } }))
      .toThrow('exact esbuild compiler declaration');
    const changed = { ...compiler, executable: { ...compiler.executable, sha256 } };
    expect(() => piDurableEmittedMapBinding({ target, compiler: changed, emittedSourceMap: { sha256 } }))
      .toThrow('exact esbuild compiler declaration');
    expect(() => piDurableEmittedMapBinding({ target, compiler, emittedSourceMap: { sha256, debugId } }))
      .toThrow('esbuild direct map accepts only its retained digest');
    expect(() => piDurableEmittedMapBinding({ target, compiler })).toThrow('exact detached map digest required');
  });
});
