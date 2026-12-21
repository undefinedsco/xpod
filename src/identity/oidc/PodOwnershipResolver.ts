import { randomUUID } from 'node:crypto';
import { getLoggerFor } from 'global-logger-factory';
import type { PodStore, WebIdStore } from '@solid/community-server';
import {
  createSignaledManagedClientFetch,
  type ManagedClientFetch,
  type SignaledManagedClientFetchOptions,
} from '../../edge/reachability/ManagedClientFetch';

export interface PodOwnershipTarget {
  storageUrl: string;
  lookupUrl?: string;
  serviceAccessToken?: string;
  signalApiUrl?: string;
  routeAccessToken?: string;
  routeAccessTokenExp?: number;
  nodeId?: string;
}

export interface OwnedWebIdEntry {
  webId: string;
  storageUrl: string;
  storageMode: 'cloud' | 'local' | 'custom';
}

export interface PodOwnershipResolver {
  listAccountWebIds(accountId: string): Promise<string[]>;
  resolveOwnedWebIds(input: {
    accountId: string;
    candidateWebIds: string[];
    target: PodOwnershipTarget;
  }): Promise<OwnedWebIdEntry[]>;
}

interface ResolverLogger {
  warn(message: string): void;
}

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface CssPodOwnershipResolverOptions {
  webIdStore: WebIdStore;
  podStore: PodStore;
  /** Optional fetch implementation for remote resolution; local resolution never uses it. */
  fetch?: FetchLike;
  /** Maximum duration for a remote ownership lookup before it is aborted. */
  remoteTimeoutMs?: number;
  logger?: ResolverLogger;
}

/**
 * Resolves account WebID ownership from the CSS identity stores in this process.
 *
 * This resolver deliberately does not inspect Pod data directories or open a
 * second database connection. A target carrying remote lookup credentials is
 * verified through the target SP's provision lookup endpoint.
 */
export class CssPodOwnershipResolver implements PodOwnershipResolver {
  private readonly logger: ResolverLogger;
  private readonly webIdStore: WebIdStore;
  private readonly podStore: PodStore;
  private readonly fetch: FetchLike;
  private readonly remoteTimeoutMs: number;

  public constructor(options: CssPodOwnershipResolverOptions) {
    this.webIdStore = options.webIdStore;
    this.podStore = options.podStore;
    this.fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.remoteTimeoutMs = options.remoteTimeoutMs ?? 15_000;
    this.logger = options.logger ?? getLoggerFor(this);
  }

  public async listAccountWebIds(accountId: string): Promise<string[]> {
    try {
      const links = await this.webIdStore.findLinks(accountId);
      if (!Array.isArray(links)) {
        return [];
      }

      return dedupeStrings(links
        .map((link) => link?.webId)
        .filter(isWebIdString));
    } catch {
      this.warnStoreFailure('WebID links');
      throw new Error('Pod ownership WebID links lookup failed');
    }
  }

  public async resolveOwnedWebIds({ accountId, candidateWebIds, target }: {
    accountId: string;
    candidateWebIds: string[];
    target: PodOwnershipTarget;
  }): Promise<OwnedWebIdEntry[]> {
    if (hasRemoteTarget(target)) {
      if (!target.lookupUrl || !target.serviceAccessToken) {
        this.logger.warn('Pod ownership remote target is missing verification credentials; refusing unverified WebIDs');
        return [];
      }
      if (hasManagedRouteField(target) && !hasManagedRoute(target)) {
        this.logger.warn('Pod ownership remote target has incomplete managed-route credentials; refusing unverified WebIDs');
        return [];
      }
      return this.resolveRemoteOwnedWebIds(candidateWebIds, target);
    }

    const accountWebIds = new Set(await this.listAccountWebIds(accountId));
    const candidates = new Set(dedupeStrings(candidateWebIds.filter(isWebIdString))
      .filter((webId) => accountWebIds.has(webId)));
    if (candidates.size === 0) {
      return [];
    }

    let pods: Array<{ id: string; baseUrl: string }>;
    try {
      pods = await this.podStore.findPods(accountId);
    } catch {
      this.warnStoreFailure('Pod list');
      return [];
    }

    const entries: OwnedWebIdEntry[] = [];
    const resolvedBindings = new Set<string>();

    for (const pod of pods ?? []) {
      if (!pod || typeof pod.id !== 'string' || typeof pod.baseUrl !== 'string' || pod.baseUrl.length === 0) {
        continue;
      }
      if (!matchesTargetStorage(pod.baseUrl, target.storageUrl)) {
        continue;
      }

      let owners: Array<{ webId: string; visible: boolean }> | undefined;
      try {
        owners = await this.podStore.getOwners(pod.id);
      } catch {
        this.warnStoreFailure('Pod owners');
        continue;
      }

      for (const owner of owners ?? []) {
        const webId = owner?.webId;
        if (!isWebIdString(webId) || !candidates.has(webId)) {
          continue;
        }

        const storageUrl = ensureTrailingSlash(pod.baseUrl);
        const bindingKey = ownedBindingKey(webId, storageUrl);
        if (resolvedBindings.has(bindingKey)) continue;
        entries.push({
          webId,
          storageUrl,
          storageMode: deriveStorageMode(webId, storageUrl),
        });
        resolvedBindings.add(bindingKey);
      }
    }

    return entries;
  }

  private async resolveRemoteOwnedWebIds(
    candidateWebIds: string[],
    target: PodOwnershipTarget,
  ): Promise<OwnedWebIdEntry[]> {
    const candidates = dedupeStrings(candidateWebIds.filter(isWebIdString));
    if (candidates.length === 0 || !target.lookupUrl || !target.serviceAccessToken) {
      return [];
    }

    let lookupUrl: string;
    try {
      lookupUrl = new URL('/provision/webids', target.lookupUrl).toString();
    } catch {
      this.warnRemoteFailure();
      return [];
    }

    const controller = new AbortController();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timeout = setTimeout(() => {
        controller.abort();
        reject(new Error('Remote Pod ownership lookup timed out'));
      }, this.remoteTimeoutMs);
    });
    let closeRemote = (): void => undefined;
    try {
      let response: Response;
      const remotePromise = this.openRemoteLookup(target, lookupUrl, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${target.serviceAccessToken}`,
          'Content-Type': 'application/json',
          'Accept': 'application/json',
        },
        body: JSON.stringify({ webIds: candidates }),
        signal: controller.signal,
      });
      try {
        const remote = await Promise.race([remotePromise, timeoutPromise]);
        closeRemote = remote.close;
        response = remote.response;
      } catch {
        void remotePromise.then((remote) => remote.close(), () => undefined);
        this.warnRemoteFailure();
        return [];
      }

      if (!response?.ok) {
        this.warnRemoteFailure();
        return [];
      }

      let body: unknown;
      try {
        body = await Promise.race([response.json(), timeoutPromise]);
      } catch {
        this.warnRemoteFailure();
        return [];
      }

      if (!isRecord(body) || !Array.isArray(body.entries)) {
        this.warnRemoteFailure();
        return [];
      }

      const allowedWebIds = new Set(candidates);
      const resolvedBindings = new Set<string>();
      const entries: OwnedWebIdEntry[] = [];
      for (const entry of body.entries) {
        if (!isRecord(entry)
          || typeof entry.webId !== 'string'
          || typeof entry.storageUrl !== 'string'
          || ('podUrl' in entry && entry.podUrl !== undefined && typeof entry.podUrl !== 'string')) {
          this.warnRemoteFailure();
          return [];
        }

        if (!allowedWebIds.has(entry.webId)) {
          continue;
        }

        const podUrl = entry.podUrl as string | undefined;
        if (!matchesTargetStorage(entry.storageUrl, target.storageUrl)
          || (podUrl !== undefined && !matchesTargetStorage(podUrl, target.storageUrl))) {
          continue;
        }

        const storageUrl = ensureTrailingSlash(entry.storageUrl);
        const bindingKey = ownedBindingKey(entry.webId, storageUrl);
        if (resolvedBindings.has(bindingKey)) continue;
        entries.push({
          webId: entry.webId,
          storageUrl,
          storageMode: deriveStorageMode(entry.webId, storageUrl),
        });
        resolvedBindings.add(bindingKey);
      }

      return entries;
    } finally {
      closeRemote?.();
      if (timeout !== undefined) {
        clearTimeout(timeout);
      }
    }
  }

  private async openRemoteLookup(
    target: PodOwnershipTarget,
    lookupUrl: string,
    init: RequestInit,
  ): Promise<{ response: Response; close: () => void }> {
    if (hasManagedRoute(target)) {
      const managed = await this.createManagedFetch({
        apiBaseUrl: target.signalApiUrl,
        nodeId: target.nodeId,
        token: target.routeAccessToken,
        clientId: `pod-ownership-${randomUUID()}`,
        fetchImpl: this.fetch,
      });
      try {
        return {
          response: await managed.fetch(lookupUrl, init),
          close: () => managed.close(),
        };
      } catch (error) {
        managed.close();
        throw error;
      }
    }

    return {
      response: await this.fetch(lookupUrl, init),
      close: () => undefined,
    };
  }

  protected async createManagedFetch(
    options: SignaledManagedClientFetchOptions,
  ): Promise<ManagedClientFetch> {
    return createSignaledManagedClientFetch(options);
  }

  private warnRemoteFailure(): void {
    // Never include the caught error, response body, or credentials: upstream
    // services can echo sensitive values in either.
    this.logger.warn('Remote Pod ownership lookup failed; refusing unverified WebIDs');
  }

  private warnStoreFailure(operation: string): void {
    // Never include the caught error: database drivers can echo connection
    // strings or credentials in their messages.
    this.logger.warn(`Pod ownership ${operation} lookup failed; refusing unverified WebIDs`);
  }
}

function hasRemoteTarget(target: PodOwnershipTarget): boolean {
  return Boolean(target.lookupUrl
    || target.serviceAccessToken
    || target.signalApiUrl
    || target.routeAccessToken
    || target.routeAccessTokenExp
    || target.nodeId);
}

function hasManagedRouteField(target: PodOwnershipTarget): boolean {
  return Boolean(target.signalApiUrl || target.routeAccessToken || target.routeAccessTokenExp || target.nodeId);
}

function hasManagedRoute(target: PodOwnershipTarget): target is PodOwnershipTarget & {
  signalApiUrl: string;
  routeAccessToken: string;
  routeAccessTokenExp: number;
  nodeId: string;
} {
  return Boolean(target.signalApiUrl
    && target.routeAccessToken
    && target.routeAccessTokenExp
    && target.nodeId);
}

/** Exact verified identity/storage pair; URI delimiters never collapse distinct bindings. */
function ownedBindingKey(webId: string, storageUrl: string): string {
  return JSON.stringify([webId, storageUrl]);
}

/**
 * Derives the same cloud/local/custom classification used by scoped consent.
 */
export function deriveStorageMode(webId: string, storageUrl: string): 'cloud' | 'local' | 'custom' {
  const webIdRoot = deriveStorageRoot(webId);
  const storageRoot = deriveStorageRoot(storageUrl);
  if (!webIdRoot || !storageRoot) {
    return 'custom';
  }
  return sameStorageRoot(webIdRoot, storageRoot) ? 'cloud' : 'local';
}

/**
 * Matches a Pod base URL against the selected storage root. Hostname aliases
 * for loopback (localhost, 127.0.0.1, and ::1) are intentionally equivalent.
 */
export function matchesTargetStorage(candidate: string, targetStorageUrl: string): boolean {
  const targetRoot = deriveStorageRoot(targetStorageUrl);
  if (!targetRoot) {
    return false;
  }

  const candidateRoot = deriveStorageRoot(candidate);
  if (candidateRoot && sameStorageRoot(candidateRoot, targetRoot)) {
    return true;
  }

  return sameStorageScope(candidate, targetRoot);
}

function deriveStorageRoot(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    const segments = parsed.pathname.split('/').filter(Boolean);
    if (segments.length === 0) {
      return ensureTrailingSlash(parsed.origin);
    }

    return ensureTrailingSlash(new URL(`/${segments[0]}/`, parsed.origin).toString());
  } catch {
    return undefined;
  }
}

function ensureTrailingSlash(url: string): string {
  return url.replace(/\/+$/u, '') + '/';
}

function dedupeStrings(values: string[]): string[] {
  return [...new Set(values)];
}

function isWebIdString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value === value.trim() && !/[\r\n\t]/u.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sameStorageRoot(left: string, right: string): boolean {
  if (ensureTrailingSlash(left) === ensureTrailingSlash(right)) {
    return true;
  }

  const leftUrl = parseUrl(left);
  const rightUrl = parseUrl(right);
  if (!leftUrl || !rightUrl) {
    return false;
  }

  return sameUrlAuthority(leftUrl, rightUrl)
    && normalizeUrlPath(leftUrl.pathname) === normalizeUrlPath(rightUrl.pathname);
}

function sameStorageScope(candidate: string, targetRoot: string): boolean {
  const candidateUrl = parseUrl(candidate);
  const targetUrl = parseUrl(targetRoot);
  if (!candidateUrl || !targetUrl || !sameUrlAuthority(candidateUrl, targetUrl)) {
    return false;
  }

  const candidatePath = normalizeUrlPath(candidateUrl.pathname);
  const targetPath = normalizeUrlPath(targetUrl.pathname);
  return candidatePath.startsWith(targetPath) || targetPath.startsWith(candidatePath);
}

function sameUrlAuthority(left: URL, right: URL): boolean {
  if (left.protocol !== right.protocol) {
    return false;
  }

  if (normalizePort(left) !== normalizePort(right)) {
    return false;
  }

  if (left.hostname === right.hostname) {
    return true;
  }

  return isLoopbackHostname(left.hostname) && isLoopbackHostname(right.hostname);
}

function parseUrl(url: string): URL | undefined {
  try {
    return new URL(url);
  } catch {
    return undefined;
  }
}

function normalizePort(url: URL): string {
  if (url.port) {
    return url.port;
  }

  if (url.protocol === 'http:') {
    return '80';
  }

  if (url.protocol === 'https:') {
    return '443';
  }

  return '';
}

function normalizeUrlPath(pathname: string): string {
  return ensureTrailingSlash(pathname || '/');
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}
