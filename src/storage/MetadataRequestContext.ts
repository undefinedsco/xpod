import { AsyncLocalStorage } from 'node:async_hooks';
import type { RepresentationMetadata } from '@solid/community-server';

type MetadataCacheEntry =
  | { kind: 'hit'; metadata: RepresentationMetadata }
  | { kind: 'miss' };

export interface MetadataRequestState {
  disconnected?: () => boolean;
  waitingForMutation?: boolean;
  metadataCache: Map<string, MetadataCacheEntry>;
}

// Only cancel before mutation begins. The fresh context used by the action
// intentionally drops this guard so that a disconnect cannot interrupt commit.
export function checkMutationWait(): void {
  const state = metadataRequestContext.getStore();
  if (state?.waitingForMutation && state.disconnected?.()) {
    throw new DOMException('Client disconnected while waiting for mutation locks', 'AbortError');
  }
}

export const metadataRequestContext = new AsyncLocalStorage<MetadataRequestState>();
