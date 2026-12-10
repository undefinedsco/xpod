export declare class QueryEngine {
  constructor(...args: unknown[]);
  query(...args: unknown[]): never;
  queryBindings(...args: unknown[]): never;
  queryBoolean(...args: unknown[]): never;
  queryQuads(...args: unknown[]): never;
  queryVoid(...args: unknown[]): never;
  queryResult(...args: unknown[]): never;
  invalidateHttpCache(...args: unknown[]): never;
}
export declare function getStubStats(): { constructed: number; invoked: number };
export declare const XPOD_COMUNICA_QUERY_STUB_CALLED = 'XPOD_COMUNICA_QUERY_STUB_CALLED';
