import type { MixDataAccessor } from '../../src/storage/accessors/MixDataAccessor';
import type { HierarchyLockingResourceStore } from '../../src/storage/HierarchyLockingResourceStore';
import { BasicConditionsParser, BasicRepresentation, type HttpRequest, HH, type AuxiliaryStrategy, type ChangeMap, type OperationHandlerInput, type Representation, type ResourceStore } from '@solid/community-server';
import { expect, it } from 'vitest';
import { StoragePutOperationHandler } from '../../src/http/StoragePutOperationHandler';
import { StorageETagHandler } from '../../src/storage/conditions/StorageETagHandler';
import { captureStorageVersion, stampStorageVersion } from '../../src/storage/StorageVersion';

const target = { path: 'https://candidate.example/pod/file.txt' };
const etags = new StorageETagHandler();
const auxiliary = { isAuxiliaryIdentifier: () => false } as unknown as AuxiliaryStrategy;
const input = (body: Representation): OperationHandlerInput => ({ operation: { method: 'PUT', target, body, preferences: {} } });

it('returns its own persisted version when another request writes before the first response finishes', async () => {
  let entered!: () => void;
  let resume!: () => void;
  const firstEntered = new Promise<void>((resolve) => { entered = resolve; });
  const firstResume = new Promise<void>((resolve) => { resume = resolve; });
  let writes = 0;
  const source = {
    hasResource: async () => false,
    setRepresentation: async (_id: unknown, body: Representation) => {
      stampStorageVersion(body.metadata);
      captureStorageVersion(body.metadata);
      if (++writes === 1) { entered(); await firstResume; }
      return new Map() as ChangeMap;
    },
    getRepresentation: () => { throw new Error('A later read cannot supply a mutation receipt'); },
  } as unknown as ResourceStore;
  const handler = new StoragePutOperationHandler(source, auxiliary, etags);
  const firstBody = new BasicRepresentation('first', target, 'text/plain');
  const secondBody = new BasicRepresentation('second', target, 'text/plain');
  const first = handler.handle(input(firstBody));
  await firstEntered;
  const firstVersion = etags.getETag(firstBody.metadata);
  const second = await handler.handle(input(secondBody));
  resume();
  expect((await first).metadata!.get(HH.terms.etag)!.value).toBe(firstVersion);
  expect(second.metadata!.get(HH.terms.etag)!.value).toBe(etags.getETag(secondBody.metadata));
  expect(second.metadata!.get(HH.terms.etag)!.value).not.toBe(firstVersion);
});

it('does not emit a validator for transformed RDF without a persisted representation content type', async () => {
  const source = {
    hasResource: async () => false,
    setRepresentation: async (_id: unknown, body: Representation) => {
      body.metadata.contentType = undefined;
      stampStorageVersion(body.metadata);
      captureStorageVersion(body.metadata);
      return new Map() as ChangeMap;
    },
  } as unknown as ResourceStore;
  const response = await new StoragePutOperationHandler(source, auxiliary, etags)
    .handle(input(new BasicRepresentation('<#a> <#b> <#c>.', target, 'text/turtle')));
  expect(response.statusCode).toBe(201);
  expect(response.metadata?.get(HH.terms.etag)).toBeUndefined();
});

it('only dispatches cold migration for a single strong Xpod precondition', async () => {
  const revisions: string[] = [];
  const locker = { withMutationLocks: async <T>(_id: typeof target, action: () => Promise<T>) => action() };
  const migrator: Pick<MixDataAccessor, 'migrateToColdStorage'> = {
    async migrateToColdStorage(_store, identifier, revision) {
      expect(identifier).toEqual(target);
      revisions.push(revision);
    },
  };
  const handler = new StoragePutOperationHandler({} as ResourceStore, auxiliary, etags,
    migrator as MixDataAccessor, locker as HierarchyLockingResourceStore);
  const parser = new BasicConditionsParser(etags);
  const makeOperation = async (tag?: string): Promise<OperationHandlerInput> => {
    const value = input(new BasicRepresentation('', target, 'application/vnd.xpod.cold-migration'));
    value.operation.conditions = await parser.handle({
      method: 'PUT', headers: tag ? { 'if-match': tag } : {},
    } as HttpRequest);
    return value;
  };
  const revision = 'a'.repeat(32);
  for (const tag of [undefined, '*', `W/"xpod-${revision}-png"`, `"xpod-${revision}-png", "other"`]) {
    await expect(handler.handle(await makeOperation(tag))).rejects.toMatchObject({ statusCode: 412 });
  }
  expect(revisions).toEqual([]);
  const response = await handler.handle(await makeOperation(`"xpod-${revision}-png"`));
  expect(response.statusCode).toBe(204);
  expect(revisions).toEqual([revision]);
});
