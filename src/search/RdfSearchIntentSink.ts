import { PodLookupRepository, type PodLookupResult } from '../identity/drizzle/PodLookupRepository';
import { normalizeVerifiedPodRoot } from '../api/ai-gateway/pod/PodBaseUrlResolver';
import { getIdentityDatabase } from '../identity/drizzle/db';
import type { RdfTextSourceInput } from '../storage/rdf';
import { RdfSearchReconciliationRepository } from './RdfSearchReconciliationRepository';

/**
 * Narrow CSS-side durable intent sink for text-index commits.
 *
 * The sink records only Pod/source/profile coordination state in the identity
 * database. It does not persist provider API keys, access tokens, or client
 * secrets. Pod ownership is resolved through the canonical Pod lookup table.
 * Sources that cannot be mapped to a known Pod fail closed by skipping durable
 * background work rather than blocking the already-authorized resource write.
 */
export class RdfSearchReconciliationIntentSink {
  private readonly repository: RdfSearchReconciliationRepository;
  private readonly podLookupRepository: PodLookupRepository;

  public constructor(identityDbUrl: string) {
    const db = getIdentityDatabase(identityDbUrl);
    this.repository = new RdfSearchReconciliationRepository(db);
    this.podLookupRepository = new PodLookupRepository(db);
  }

  public async recordTextCommitted(source: RdfTextSourceInput): Promise<void> {
    const sourceKey = source.sourceKey ?? source.source;
    const pod = await this.podLookupRepository.findByResourceIdentifier(source.source);
    if (!pod) {
      return;
    }
    const podRoot = pod.storageUrl ?? pod.baseUrl;
    if (!podRoot) {
      return;
    }

    const binding = resolveRdfSearchSourceBinding(pod, source.source);
    const intent = {
      sourceKey,
      sourceUri: source.source,
      podRoot: binding?.podUrl ?? podRoot,
      sourceHash: source.sourceHash,
      sourceVersion: source.sourceVersion,
      reason: 'text-source-committed',
    };
    if (binding) {
      await this.repository.enqueueOwnedSource({ ...intent, ownerWebId: binding.webId });
    } else {
      await this.repository.waitForConfig(intent);
    }
  }

  public async recordSourceDeleted(sourceKey: string): Promise<void> {
    await this.repository.deleteSource(sourceKey);
  }
}

/** Registry ownership identifies the task grant to verify, and grants no access by itself. */
export function resolveRdfSearchSourceBinding(
  pod: PodLookupResult | undefined,
  sourceUri: string,
): { webId: string; podUrl: string } | undefined {
  if (!pod) return undefined;
  const owners = new Set([pod.webId, ...(pod.webIds ?? [])].filter(Boolean));
  const webId = owners.values().next().value;
  if (owners.size !== 1 || !webId) return undefined;

  try {
    const owner = new URL(webId);
    const podUrl = normalizeVerifiedPodRoot(pod.storageUrl ?? pod.baseUrl);
    const source = new URL(sourceUri);
    if (!['https:', 'http:'].includes(owner.protocol) || owner.username || owner.password ||
        source.href !== sourceUri || source.search || source.hash || source.username || source.password ||
        /%2f|%5c/iu.test(source.pathname) || source.href === podUrl || !source.href.startsWith(podUrl)) {
      return undefined;
    }
    return { webId, podUrl };
  } catch {
    return undefined;
  }
}
