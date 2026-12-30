/**
 * Whether a node has a public entry: an inbound path from the internet to its
 * canonical URL (a connected tunnel provider, or a DDNS record pointing at a
 * public address).
 *
 * The node is the only party that knows this, so it reports the fact (device
 * status and heartbeat) and every route builder reads the same shape. A node
 * that reports `configured: false` has no public entry: its canonical domain
 * may not even resolve, so offering it as `public-direct` sends clients to a
 * dead end.
 */
export interface PublicRouteState {
  /** The node has a public entry set up (tunnel provider or direct DDNS). */
  configured: boolean;
  /** The entry is confirmed proxy-ready right now. */
  available: boolean;
  provider?: string;
  endpoint?: string;
}

export type ReachabilityIssueCode = 'public-route-missing';

export interface ReachabilityIssue {
  code: ReachabilityIssueCode;
  message: string;
}

export const PUBLIC_ROUTE_MISSING_ISSUE: ReachabilityIssue = {
  code: 'public-route-missing',
  message: 'The node has no public entry (no tunnel or public DNS record); '
    + 'its canonical URL cannot be reached from outside this device. Configure a tunnel or a public address.',
};

/** Reads a reported public route state, ignoring anything that is not one. */
export function parsePublicRouteState(value: unknown): PublicRouteState | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.configured !== 'boolean') {
    return undefined;
  }
  return {
    configured: record.configured,
    available: record.available === true,
    ...(typeof record.provider === 'string' && record.provider ? { provider: record.provider } : {}),
    ...(typeof record.endpoint === 'string' && record.endpoint ? { endpoint: record.endpoint } : {}),
  };
}

/** True only when the node positively reported that it has no public entry. */
export function isPublicRouteMissing(state: PublicRouteState | undefined): boolean {
  return state?.configured === false;
}

export function publicRouteIssues(state: PublicRouteState | undefined): ReachabilityIssue[] {
  return isPublicRouteMissing(state) ? [ PUBLIC_ROUTE_MISSING_ISSUE ] : [];
}
