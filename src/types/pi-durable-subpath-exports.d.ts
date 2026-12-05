/**
 * `@earendil-works/pi-durable` publishes its SQLite/node subpath through an
 * `exports` map. The repository's primary `tsconfig.json` uses
 * `moduleResolution: "node"`, which ignores `exports`, so the public subpath is
 * declared here for that program. The runtime still loads the published
 * specifier. Remove this shim when the TypeScript configuration moves to
 * `node16`/`bundler` resolution.
 */
declare module '@earendil-works/pi-durable/storage/sqlite/node' {
  import type { SqliteStorage as PublishedSqliteStorage } from '@earendil-works/pi-durable/dist/storage/sqlite/storage.js';
  import type { NodeSqliteStorageOptions as PublishedNodeSqliteStorageOptions } from '@earendil-works/pi-durable/dist/storage/sqlite/node.js';
  export type NodeSqliteStorageOptions = PublishedNodeSqliteStorageOptions;
  export function openNodeSqliteStorage(
    path: string,
    options?: PublishedNodeSqliteStorageOptions,
  ): Promise<PublishedSqliteStorage>;
}
