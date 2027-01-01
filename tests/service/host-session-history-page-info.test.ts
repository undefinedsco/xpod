import { expect, it } from 'vitest';
import { requirePageInfo } from '../../packages/xpod-client/src/host-sessions/history-protocol';
const value = {
  version: 1,
  oldestCursor: null,
  newestCursor: 'cursor',
  hasOlder: false,
  hasNewer: false
};
it('retains boolean uncertainty and rejects non-boolean or extra fields', () => {
  expect(requirePageInfo({
    ...value,
    uncertainMirrors: true
  })).toMatchObject({
    uncertainMirrors: true
  });
  expect(() => requirePageInfo({
    ...value,
    uncertainMirrors: 'true'
  })).toThrow();
  expect(() => requirePageInfo({
    ...value,
    privateField: 'synthetic'
  })).toThrow();
});
