import type { DatasetCore, Quad } from '@rdfjs/types';
import {
  BaseAuthorizationManager,
  type AuxiliaryIdentifierStrategy,
  type IdentifierStrategy,
  type ResourceStore,
} from '@solid/community-server';
import { metadataRequestContext } from '../storage/MetadataRequestContext';

/**
 * Deduplicates authorization document (ACR/ACL) reads within a single HTTP request scope.
 * Never caches across requests or when no request context is active.
 */
export class RequestScopedAuthorizationManager extends BaseAuthorizationManager {
  public constructor(
    identifierStrategy: IdentifierStrategy,
    authStrategy: AuxiliaryIdentifierStrategy,
    store: ResourceStore,
  ) {
    super(identifierStrategy, authStrategy, store);
  }

  public override async getAuthorizationData(id: string): Promise<DatasetCore | Quad[] | undefined> {
    const cache = metadataRequestContext.getStore()?.authorizationDataCache;
    if (!cache) {
      return super.getAuthorizationData(id);
    }

    const cached = cache.get(id);
    if (cached) {
      const value = await cached;
      return Array.isArray(value) ? [ ...value ] : value;
    }

    const pending = super.getAuthorizationData(id);
    cache.set(id, pending);
    try {
      const value = await pending;
      return Array.isArray(value) ? [ ...value ] : value;
    } catch (error) {
      if (cache.get(id) === pending) {
        cache.delete(id);
      }
      throw error;
    }
  }
}
