import { DataFactory } from 'n3';
import {
  BaseIdentifierStrategy,
  BasicRepresentation,
  NotFoundHttpError,
  type AuxiliaryIdentifierStrategy,
  type ResourceIdentifier,
  type ResourceStore,
} from '@solid/community-server';
import { describe, expect, it, vi } from 'vitest';
import { RequestScopedAuthorizationManager } from '../../src/authorization/RequestScopedAuthorizationManager';
import { metadataRequestContext } from '../../src/storage/MetadataRequestContext';

const ROOT = 'http://localhost/';

class TestIdentifierStrategy extends BaseIdentifierStrategy {
  public supportsIdentifier(id: ResourceIdentifier): boolean {
    return id.path.startsWith(ROOT);
  }

  public isRootContainer(id: ResourceIdentifier): boolean {
    return id.path === ROOT;
  }
}

const authStrategy = {
  getAuxiliaryIdentifier: (id: ResourceIdentifier) => ({ path: `${id.path}.acr` }),
  isAuxiliaryIdentifier: (id: ResourceIdentifier) => id.path.endsWith('.acr'),
  getSubjectIdentifier: (id: ResourceIdentifier) => ({ path: id.path.replace(/\.acr$/u, '') }),
  usesOwnAuthorization: () => false,
} as unknown as AuxiliaryIdentifierStrategy;

function makeQuad(subject: string, object: string) {
  return DataFactory.quad(
    DataFactory.namedNode(subject),
    DataFactory.namedNode('http://www.w3.org/ns/solid/acp#allow'),
    DataFactory.namedNode(object),
  );
}

describe('RequestScopedAuthorizationManager', () => {
  it('deduplicates repeated and concurrent ACR reads (hits and misses) within one request', async () => {
    const acrMap = new Map<string, ReturnType<typeof makeQuad>[]>([
      [`${ROOT}.acr`, [ makeQuad(`${ROOT}.acr#p`, 'http://www.w3.org/ns/solid/acp#Read') ]],
      [`${ROOT}pod/.acr`, [ makeQuad(`${ROOT}pod/.acr#p`, 'http://www.w3.org/ns/solid/acp#Write') ]],
    ]);
    const getRepresentation = vi.fn(async (id: ResourceIdentifier) => {
      const quads = acrMap.get(id.path);
      if (!quads) throw new NotFoundHttpError();
      return new BasicRepresentation(quads as unknown as any, 'internal/quads', false);
    });
    const manager = new RequestScopedAuthorizationManager(
      new TestIdentifierStrategy(),
      authStrategy,
      { getRepresentation } as unknown as ResourceStore,
    );

    const targets = [
      `${ROOT}pod/a/b/c/messages.ttl`,
      `${ROOT}pod/a/b/c/`,
      `${ROOT}pod/a/b/`,
      `${ROOT}pod/a/`,
      `${ROOT}pod/`,
      ROOT,
    ];

    await metadataRequestContext.run({ metadataCache: new Map(), authorizationDataCache: new Map() }, async () => {
      // Simulate repeated ancestor walks across target + parent + grandparent checks.
      for (let round = 0; round < 3; round++) {
        for (const t of targets) {
          await manager.getAuthorizationData(t);
        }
      }
      // Concurrent lookups for the same id share a single in-flight read.
      const [ first, second ] = await Promise.all([
        manager.getAuthorizationData(`${ROOT}pod/`),
        manager.getAuthorizationData(`${ROOT}pod/`),
      ]);
      expect(Array.isArray(first) && Array.isArray(second)).toBe(true);
      // Caller mutating returned array does not corrupt cached entry.
      if (Array.isArray(first)) {
        first.pop();
      }
      const afterMutation = await manager.getAuthorizationData(`${ROOT}pod/`);
      expect(Array.isArray(afterMutation) ? afterMutation.length : 0).toBe(1);
    });

    // Only one store read per unique identifier despite 21 total lookups.
    expect(getRepresentation).toHaveBeenCalledTimes(targets.length);
  });

  it('never caches across separate requests so permission changes take effect immediately', async () => {
    let version = 'http://www.w3.org/ns/solid/acp#Read';
    const getRepresentation = vi.fn(async () =>
      new BasicRepresentation([ makeQuad(`${ROOT}pod/.acr#p`, version) ] as unknown as any, 'internal/quads', false),
    );
    const manager = new RequestScopedAuthorizationManager(
      new TestIdentifierStrategy(),
      authStrategy,
      { getRepresentation } as unknown as ResourceStore,
    );

    const first = await metadataRequestContext.run(
      { metadataCache: new Map(), authorizationDataCache: new Map() },
      () => manager.getAuthorizationData(`${ROOT}pod/`),
    );
    version = 'http://www.w3.org/ns/solid/acp#Write';
    const second = await metadataRequestContext.run(
      { metadataCache: new Map(), authorizationDataCache: new Map() },
      () => manager.getAuthorizationData(`${ROOT}pod/`),
    );

    expect(getRepresentation).toHaveBeenCalledTimes(2);
    expect((first as any[])[0].object.value).toBe('http://www.w3.org/ns/solid/acp#Read');
    expect((second as any[])[0].object.value).toBe('http://www.w3.org/ns/solid/acp#Write');
  });

  it('does not cache outside any request context', async () => {
    const getRepresentation = vi.fn(async () =>
      new BasicRepresentation([ makeQuad(`${ROOT}pod/.acr#p`, 'http://www.w3.org/ns/solid/acp#Read') ] as unknown as any, 'internal/quads', false),
    );
    const manager = new RequestScopedAuthorizationManager(
      new TestIdentifierStrategy(),
      authStrategy,
      { getRepresentation } as unknown as ResourceStore,
    );

    await manager.getAuthorizationData(`${ROOT}pod/`);
    await manager.getAuthorizationData(`${ROOT}pod/`);
    expect(getRepresentation).toHaveBeenCalledTimes(2);
  });

  it('evicts failed reads so subsequent calls in the same request retry', async () => {
    let attempt = 0;
    const getRepresentation = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error('transient backend error');
      return new BasicRepresentation([ makeQuad(`${ROOT}pod/.acr#p`, 'http://www.w3.org/ns/solid/acp#Read') ] as unknown as any, 'internal/quads', false);
    });
    const manager = new RequestScopedAuthorizationManager(
      new TestIdentifierStrategy(),
      authStrategy,
      { getRepresentation } as unknown as ResourceStore,
    );

    await metadataRequestContext.run({ metadataCache: new Map(), authorizationDataCache: new Map() }, async () => {
      await expect(manager.getAuthorizationData(`${ROOT}pod/`)).rejects.toThrow('transient backend error');
      const recovered = await manager.getAuthorizationData(`${ROOT}pod/`);
      expect(Array.isArray(recovered) ? recovered.length : 0).toBe(1);
    });
    expect(getRepresentation).toHaveBeenCalledTimes(2);
  });
});
