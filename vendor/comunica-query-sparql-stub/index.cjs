'use strict';
const S = Symbol.for('xpod.comunica-query-stub.calls');
const MARKER = 'XPOD_COMUNICA_QUERY_STUB_CALLED';
if (!globalThis[S]) globalThis[S] = { constructed: 0, invoked: 0 };
const counters = globalThis[S];
const fail = (method) => {
  counters.invoked += 1;
  throw new Error(MARKER + ': unsupported QueryEngine method ' + String(method));
};
class QueryEngine {
  constructor() {
    counters.constructed += 1;
    return new Proxy(this, {
      get(target, key, receiver) {
        if (key === 'then') return undefined;
        if (typeof key === 'symbol' || key in target) return Reflect.get(target, key, receiver);
        return function unstubbedMethod() { return fail(key); };
      },
    });
  }
  query() { return fail('query'); }
  queryBindings() { return fail('queryBindings'); }
  queryBoolean() { return fail('queryBoolean'); }
  queryQuads() { return fail('queryQuads'); }
  queryVoid() { return fail('queryVoid'); }
  queryResult() { return fail('queryResult'); }
  invalidateHttpCache() { return fail('invalidateHttpCache'); }
}
function getStubStats() {
  return { constructed: counters.constructed, invoked: counters.invoked };
}
exports.QueryEngine = QueryEngine;
exports.getStubStats = getStubStats;
exports.XPOD_COMUNICA_QUERY_STUB_CALLED = MARKER;
