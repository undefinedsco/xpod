import { randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  BaseIdentifierStrategy, BasicConditions, BasicRepresentation, RdfToQuadConverter, INTERNAL_QUADS,
  type AuxiliaryIdentifierStrategy, type AuxiliaryStrategy, type Representation,
  type ResourceIdentifier, type ResourceStore,
} from '@solid/community-server';
import { expect, it, vi } from 'vitest';
import { StorageETagHandler } from '../../src/storage/conditions/StorageETagHandler';
import { HierarchyLockingResourceStore } from '../../src/storage/HierarchyLockingResourceStore';
import { RepresentationPartialConvertingStore } from '../../src/storage/RepresentationPartialConvertingStore';
import { UrlAwareRedisLocker } from '../../src/storage/locking/UrlAwareRedisLocker';

const redisClient = process.env.XPOD_AGENT_DIRECTORY_TEST_REDIS_URL;
const root = 'https://pod.example/alice/';
class Strategy extends BaseIdentifierStrategy {
  public supportsIdentifier(): boolean { return true; }
  public isRootContainer(id: ResourceIdentifier): boolean { return id.path === root; }
}

it.skipIf(!redisClient).each([
  [ 'POST', 'before' ], [ 'POST', 'during' ], [ 'PUT', 'before' ], [ 'PUT', 'during' ],
])('%s silent close %s JSON-LD conversion releases the Inbox hierarchy', async (method, timing) => {
  const locks = new UrlAwareRedisLocker({ redisClient, namespacePrefix: randomUUID(), attemptSettings_retryCount: 0 });
  const id = { path: root + '.data/linx-relay/test/inbox/' + (method === 'POST' ? '' : 'notice') };
  const input = new PassThrough();
  const aux = { isAuxiliaryIdentifier: () => false } as unknown as AuxiliaryStrategy & AuxiliaryIdentifierStrategy;
  let converted: Representation | undefined;
  let committed = 0;
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const backend = new RepresentationPartialConvertingStore({
    async [method === 'POST' ? 'addResource' : 'setRepresentation'](_id: ResourceIdentifier, body: Representation) {
      converted = body;
      started();
      for await (const quad of body.data) void quad;
      committed++;
      return {};
    },
  } as unknown as ResourceStore, aux, {
    inConverter: new RdfToQuadConverter(), inPreferences: { type: { [INTERNAL_QUADS]: 1 } },
  });
  const store = new HierarchyLockingResourceStore(backend, locks, aux, new Strategy());
  const write = (body: BasicRepresentation) => method === 'POST' ?
    store.addResource(id, body) : store.setRepresentation(id, body, new BasicConditions(new StorageETagHandler(), { notMatchesETag: [ '*' ] }));
  if (timing === 'before') {
    input.destroy();
    await sleep(10);
  }
  const pending = write(new BasicRepresentation(input, 'application/ld+json'))
    .then(() => 'committed', () => 'rejected');
  try {
    await Promise.race([ready, pending]);
    expect(converted?.metadata.contentType).toBe(INTERNAL_QUADS);
    if (timing === 'during') {
      await expect(locks.withReadLock({ path: root }, () => undefined)).rejects.toThrow('acquisition exhausted');
      input.write('{"@type":');
      await sleep(10);
      input.destroy();
    }
    expect(await Promise.race([pending, sleep(1000, 'stuck')])).toBe('rejected');
    expect(committed).toBe(0);
    await write(new BasicRepresentation('{"@type":"https://example.org/Offer"}', 'application/ld+json'));
    expect(committed).toBe(1);
  } finally {
    input.destroy();
    converted?.data.destroy();
    await pending;
    await locks.finalize();
  }
});

it.skipIf(!redisClient)('lets the next writer enter after an already-closed Inbox read, but not a buffered read', async () => {
  const namespacePrefix = randomUUID();
  const locks = new UrlAwareRedisLocker({ redisClient, namespacePrefix });
  const writer = new UrlAwareRedisLocker({ redisClient, namespacePrefix, attemptSettings_retryCount: 0 });
  const id = { path: root + '.data/linx-relay/test/inbox/notice' };
  const closed = new PassThrough();
  const buffered = new PassThrough();
  const backend = {
    getRepresentation: async () => {
      const data = closed.closed ? buffered : closed;
      const result = new BasicRepresentation(data, 'application/octet-stream', true);
      if (data === closed) {
        const done = new Promise<void>(resolve => data.once('close', resolve));
        data.destroy();
        await done;
      } else {
        data.end('still unread');
      }
      return result;
    },
  } as unknown as ResourceStore;
  const store = new HierarchyLockingResourceStore(backend, locks,
    { isAuxiliaryIdentifier: () => false } as unknown as AuxiliaryIdentifierStrategy, new Strategy());
  const tryWrite = (target: ResourceIdentifier) => writer.withWriteLock(target, () => 'entered');
  try {
    await store.getRepresentation(id, {});
    await vi.waitFor(() => expect(tryWrite(id)).resolves.toBe('entered'));
    await vi.waitFor(() => expect(tryWrite({ path: root })).resolves.toBe('entered'));
    const live = await store.getRepresentation(id, {});
    await expect(tryWrite(id)).rejects.toThrow('acquisition exhausted');
    await expect(tryWrite({ path: root })).rejects.toThrow('acquisition exhausted');
    let text = '';
    for await (const chunk of live.data) text += chunk;
    expect(text).toBe('still unread');
    await vi.waitFor(() => expect(tryWrite(id)).resolves.toBe('entered'));
    await vi.waitFor(() => expect(tryWrite({ path: root })).resolves.toBe('entered'));
  } finally {
    buffered.destroy();
    closed.destroy();
    await Promise.all([locks.finalize(), writer.finalize()]);
  }
});
