import { describe, expect, test } from 'bun:test';
import {
  parsePage,
  parsePageObject,
  requirePageInfo,
  validatePageResult,
} from '../src/host-sessions/history-protocol';

describe('versioned history contract', () => {
  test('keeps legacy mode and rejects incompatible page parameters', () => {
    expect(parsePage(undefined, undefined, undefined)).toBeUndefined();
    expect(parsePage('latest', undefined, undefined)).toEqual({ mode: 'latest' });
    expect(parsePage('before', 'abc', undefined)).toEqual({ mode: 'before', cursor: 'abc' });
    for (const args of [
      ['latest', 'x', undefined],
      ['before', undefined, undefined],
      ['after', 'x', 'legacy'],
      ['bad', undefined, undefined],
      ['', undefined, undefined],
    ]) {
      expect(() => parsePage(...args as [string | undefined, string | undefined, string | undefined])).toThrow();
    }
  });

  test('malformed RPC requests do not fall back to legacy', () => {
    for (const value of [null, {}, [], { mode: 'latest', x: 1 }]) {
      expect(() => parsePageObject(value, undefined)).toThrow();
    }
  });

  test('empty tail retains a usable watermark', () => {
    const empty = { version: 1 as const, oldestCursor: null, newestCursor: 'eof', hasOlder: false, hasNewer: false };
    expect(() => validatePageResult({ mode: 'latest' }, empty, 0)).not.toThrow();
    expect(() => validatePageResult({ mode: 'after', cursor: 'eof' }, empty, 0)).not.toThrow();
    expect(() => validatePageResult({ mode: 'after', cursor: 'other' }, empty, 0)).toThrow();
    expect(() => validatePageResult({ mode: 'latest' }, { ...empty, newestCursor: null }, 0)).toThrow();
  });

  test('old workers cannot impersonate a successful latest page', () => {
    expect(() => requirePageInfo(undefined)).toThrow();
    expect(() => requirePageInfo({ version: 1, oldestCursor: null, newestCursor: null, hasOlder: false })).toThrow();
    const info = { version: 1, oldestCursor: 'a', newestCursor: 'b', hasOlder: true, hasNewer: false };
    expect(requirePageInfo(info).newestCursor).toBe('b');
    expect(requirePageInfo({ ...info, uncertainMirrors: true }).uncertainMirrors).toBe(true);
    expect(() => requirePageInfo({ ...info, uncertainMirrors: 'yes' })).toThrow();
    expect(() => requirePageInfo({ ...info, unexpected: 'content' })).toThrow();
  });
});
