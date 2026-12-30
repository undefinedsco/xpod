import { AsyncLocalStorage } from 'node:async_hooks';
import type { DatasetCore, Quad } from '@rdfjs/types';
import type { RepresentationMetadata } from '@solid/community-server';

type MetadataCacheEntry =
  | { kind: 'hit'; metadata: RepresentationMetadata }
  | { kind: 'miss' };

export type AuthorizationDataCacheEntry = Promise<DatasetCore | Quad[] | undefined>;

export interface MetadataRequestState {
  disconnected?: () => boolean;
  waitingForHierarchy?: boolean;
  hierarchyEntryPath?: string;
  metadataCache: Map<string, MetadataCacheEntry>;
  authorizationDataCache?: Map<string, AuthorizationDataCacheEntry>;
}

// The HTTP handler replaces metadata state inside its lifecycle callback.
// Keep the enclosing shutdown signal scoped to that locker and async chain.
export const lifecycleClosing = new AsyncLocalStorage<() => boolean>();

// Cancel only while acquiring the hierarchy. The fresh context used by the action
// intentionally drops this guard so that a disconnect cannot interrupt commit.
export function checkHierarchyWait(): void {
  const state = metadataRequestContext.getStore();
  if (!state?.waitingForHierarchy || !state.disconnected) return;
  if (lifecycleClosing.getStore()?.()) {
    throw new DOMException('Pod lifecycle closing while waiting for hierarchy locks', 'AbortError');
  }
  if (state.disconnected()) {
    throw new DOMException('Client disconnected while waiting for hierarchy locks', 'AbortError');
  }
}

export const metadataRequestContext = new AsyncLocalStorage<MetadataRequestState>();
