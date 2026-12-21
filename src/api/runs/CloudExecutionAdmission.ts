import type { StoreContext } from '../chatkit/store';
import type { AccountCapabilities, AccountQuota } from '../../quota/QuotaService';
import type { TaskExecutorReasonCode } from './AgentRuntimeTypes';

/**
 * Hosted Runs one account may have in flight at once on this deployment.
 *
 * A code constant on purpose: this is a phase-1 safety ceiling, not a
 * deployer decision, and no price or plan is attached to it.
 */
export const MAX_CONCURRENT_CLOUD_RUNS_PER_ACCOUNT = 2;

/** One verified owner/account/Pod triple a hosted Run is admitted and metered against. */
export interface CloudExecutionScope {
  webId: string;
  accountId: string;
  podId: string;
  /** The exact Pod IRI the caller selected (or the owner's only Pod). */
  podUrl: string;
}

export interface CloudExecutionPodRecord {
  podId: string;
  accountId: string;
  baseUrl: string;
  storageUrl?: string;
}

export type CloudExecutionDecision =
  | { admitted: true; scope: CloudExecutionScope }
  | { admitted: false; reason: TaskExecutorReasonCode };

function withSlash(url: string): string {
  return url.endsWith('/') ? url : `${url}/`;
}

/**
 * Resolve the account and Pod a context may act for.
 *
 * Only a Solid caller qualifies. A selected Pod must be one the identity store
 * links to this WebID; without a selection, exactly one linked Pod is required.
 * Nothing is inferred from URL shape.
 */
export async function resolveCloudExecutionScope(
  context: StoreContext,
  findPods: (webId: string) => Promise<readonly CloudExecutionPodRecord[]>,
): Promise<CloudExecutionScope | undefined> {
  const auth = context.auth as { type?: string; webId?: string; authorizedPodUrl?: string; requestedPodUrl?: string } | undefined;
  if (auth?.type !== 'solid' || !auth.webId) return undefined;
  const selected = auth.authorizedPodUrl ?? auth.requestedPodUrl;
  const pods = await findPods(auth.webId);
  const matches = selected
    ? pods.filter(pod => [pod.baseUrl, pod.storageUrl].some(url => url && withSlash(url) === withSlash(selected)))
    : pods;
  if (matches.length !== 1) return undefined;
  const [pod] = matches;
  return { webId: auth.webId, accountId: pod.accountId, podId: pod.podId, podUrl: selected ?? pod.baseUrl };
}

/**
 * Per-process count of hosted Runs currently executing, by account.
 *
 * It only counts; refusing is the admission's job. A multi-instance deployment
 * therefore enforces the ceiling per instance in phase 1.
 */
export class CloudRunSlots {
  private readonly active = new Map<string, number>();

  public count(accountId: string): number {
    return this.active.get(accountId) ?? 0;
  }

  /** Mark one Run as executing; the returned release is idempotent. */
  public enter(accountId: string): () => void {
    this.active.set(accountId, this.count(accountId) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.count(accountId) - 1;
      if (next > 0) this.active.set(accountId, next);
      else this.active.delete(accountId);
    };
  }
}

export interface CloudExecutionAdmissionOptions {
  findPods(webId: string): Promise<readonly CloudExecutionPodRecord[]>;
  capabilities: { getAccountCapabilities(accountId: string): Promise<AccountCapabilities> };
  quota: { getAccountQuota(accountId: string): Promise<Pick<AccountQuota, 'computeLimitSeconds' | 'tokenLimitMonthly'>> };
  usage: { getAccountUsage(accountId: string): Promise<{ computeSeconds: number; tokensUsed: number } | undefined> };
  /**
   * Evidence that the sandbox really isolates the network on this host.
   * `false` keeps the hosted device unavailable; there is no fallback.
   */
  networkIsolation(): Promise<boolean>;
  slots: CloudRunSlots;
  maxConcurrentRuns?: number;
}

/**
 * The single admission point for the hosted execution device.
 *
 * Checks run in a fixed order so an account that is not enrolled stops before
 * anything host-side is consulted or started: verified scope, then the
 * `cloudExecution` capability, then sandbox isolation evidence, then compute
 * and token allowance, then the per-account concurrency ceiling. Any lookup
 * failure propagates and callers treat it as "not admitted".
 */
export class CloudExecutionAdmission {
  private readonly maxConcurrentRuns: number;

  public constructor(private readonly options: CloudExecutionAdmissionOptions) {
    this.maxConcurrentRuns = options.maxConcurrentRuns ?? MAX_CONCURRENT_CLOUD_RUNS_PER_ACCOUNT;
  }

  public resolveScope(context: StoreContext): Promise<CloudExecutionScope | undefined> {
    return resolveCloudExecutionScope(context, this.options.findPods);
  }

  public async decide(context: StoreContext): Promise<CloudExecutionDecision> {
    const scope = await this.resolveScope(context);
    if (!scope) return { admitted: false, reason: 'scope-missing' };
    const { cloudExecution } = await this.options.capabilities.getAccountCapabilities(scope.accountId);
    if (!cloudExecution) return { admitted: false, reason: 'entitlement-required' };
    if (!await this.options.networkIsolation()) return { admitted: false, reason: 'isolation-failed' };
    const [quota, usage] = await Promise.all([
      this.options.quota.getAccountQuota(scope.accountId),
      this.options.usage.getAccountUsage(scope.accountId),
    ]);
    if (exhausted(quota.computeLimitSeconds, usage?.computeSeconds) || exhausted(quota.tokenLimitMonthly, usage?.tokensUsed)) {
      return { admitted: false, reason: 'quota-exhausted' };
    }
    if (this.options.slots.count(scope.accountId) >= this.maxConcurrentRuns) {
      return { admitted: false, reason: 'concurrency-limit' };
    }
    return { admitted: true, scope };
  }
}

/** `null` means unlimited; a number (including 0) is a hard ceiling. */
function exhausted(limit: number | null, used: number | undefined): boolean {
  return typeof limit === 'number' && (used ?? 0) >= limit;
}
