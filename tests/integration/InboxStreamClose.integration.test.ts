import { randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  BaseIdentifierStrategy, BasicConditions, BasicRepresentation, RdfToQuadConverter, INTERNAL_QUADS,
  type AuxiliaryIdentifierStrategy, type AuxiliaryStrategy, type Representation,
  type ResourceIdentifier, type ResourceStore,
} from '@solid/community-server';
import { expect, it } from 'vitest';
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
