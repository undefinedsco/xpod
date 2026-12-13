import { createHash } from 'node:crypto';
import { normalizeVerifiedPodRoot } from '../ai-gateway/pod/PodBaseUrlResolver';
import { isSolidAuth, type AuthContext } from '../auth/AuthContext';
import type { StoreContext } from '../chatkit/store';

export type RunAuthContextLookup = {
  webId?: string;
  userId?: string;
  podIri?: string;
};

export type RunQueueScope = { webId: string; podIri: string };

/** Inngest and the inline stream must deduplicate only within the same verified scope. */
export function scopedQueueId(id: string, scope?: RunAuthContextLookup): string {
  if (!scope?.webId || !scope.podIri) return id;
  const digest = createHash('sha256').update(JSON.stringify([scope.webId, scope.podIri])).digest('hex');
  return `${id}:scope:${digest.slice(0, 32)}`;
}

/**
 * Process-local bridge from durable queue payloads back to server-side auth
 * context. Queue events carry verified Pod identity; credentials
 * remain in the service process/session layer.
 */
export class RunAuthContextRegistry<TContext extends StoreContext = StoreContext> {
  private readonly byWebId = new Map<string, Map<string | undefined, TContext>>();
  private readonly byUserId = new Map<string, TContext>();

  public constructor(private readonly resolvePodRoot?: (context: TContext) => Promise<string>) {}

  public async record(context: TContext | undefined): Promise<RunQueueScope | undefined> {
    const auth = context?.auth as AuthContext | undefined;
    if (!context || !auth || !isSolidAuth(auth) || !this.resolvePodRoot) {
      this.remember(context);
      return undefined;
    }
    const podIri = normalizeVerifiedPodRoot(await this.resolvePodRoot(context));
    const scoped = { ...context, auth: { ...auth, authorizedPodUrl: podIri } };
    delete scoped.auth.requestedPodUrl;
    // The stored transport is still the caller's. Caches opened for the old
    // selection are request-scoped and are reacquired by the worker.
    for (const key of Object.keys(scoped)) {
      if (key.startsWith('_cached') || key.startsWith('_thread')) delete scoped[key];
    }
    this.remember(scoped, podIri);
    return { webId: auth.webId, podIri };
  }

  public remember(context: TContext | undefined, verifiedPodIri?: string): void {
    if (!context) {
      return;
    }

    const webId = this.webIdFromContext(context);
    if (webId) {
      let scopes = this.byWebId.get(webId);
      if (!scopes) {
        scopes = new Map();
        this.byWebId.set(webId, scopes);
      }
      scopes.set(verifiedPodIri, context);
      return;
    }

    const userId = this.userIdFromContext(context);
    if (userId) {
      this.byUserId.set(userId, context);
    }
  }

  public resolve(lookup: RunAuthContextLookup | undefined): TContext | undefined {
    if (!lookup) {
      return undefined;
    }
    if (lookup.podIri !== undefined) {
      return lookup.webId ? this.byWebId.get(lookup.webId)?.get(lookup.podIri) : undefined;
    }
    if (lookup.webId) {
      const scopes = this.byWebId.get(lookup.webId);
      return scopes?.size === 1 ? scopes.values().next().value : undefined;
    }
    return lookup.userId ? this.byUserId.get(lookup.userId) : undefined;
  }

  public list(): TContext[] {
    const seen = new Set<TContext>();
    const contexts: TContext[] = [];
    for (const context of [...Array.from(this.byWebId.values()).flatMap(scopes => [...scopes.values()]), ...this.byUserId.values()]) {
      if (!seen.has(context)) {
        seen.add(context);
        contexts.push(context);
      }
    }
    return contexts;
  }

  private webIdFromContext(context: TContext): string | undefined {
    const auth = context.auth as { type?: unknown; webId?: unknown } | undefined;
    return auth?.type === 'solid' && typeof auth.webId === 'string' ? auth.webId : undefined;
  }

  private userIdFromContext(context: TContext): string | undefined {
    return typeof context.userId === 'string' ? context.userId : undefined;
  }
}
