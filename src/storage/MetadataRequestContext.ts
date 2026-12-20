import { AsyncLocalStorage } from 'node:async_hooks';
import type { RepresentationMetadata } from '@solid/community-server';

type MetadataCacheEntry =
  | { kind: 'hit'; metadata: RepresentationMetadata }
  | { kind: 'miss' };

export interface MetadataRequestState {
  disconnected?: () => boolean;
  waitingForHierarchy?: boolean;
  hierarchyEntryPath?: string;
  metadataCache: Map<string, MetadataCacheEntry>;
}

// Cancel only while acquiring the hierarchy. The fresh context used by the action
// intentionally drops this guard so that a disconnect cannot interrupt commit.
export function checkHierarchyWait(): void {
  const state = metadataRequestContext.getStore();
  if (state?.waitingForHierarchy && state.disconnected?.()) {
    throw new DOMException('Client disconnected while waiting for hierarchy locks', 'AbortError');
  }
}

export const metadataRequestContext = new AsyncLocalStorage<MetadataRequestState>();
