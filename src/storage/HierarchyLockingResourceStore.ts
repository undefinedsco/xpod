import {
  InternalServerError, LockingResourceStore, PreconditionFailedHttpError,
  type AuxiliaryIdentifierStrategy, type ChangeMap, type Conditions, type ExpiringReadWriteLocker,
  type IdentifierStrategy, type Patch, type Representation, type ResourceIdentifier, type ResourceStore,
} from '@solid/community-server';
import { checkHierarchyWait, metadataRequestContext } from './MetadataRequestContext';
import { LegacyStorageVersionError, storageVersionReadContext } from './StorageVersion';

/**
 * How often a held ancestor lock is renewed while downstream lock acquisition or
 * representation creation is still pending. The production lease is 6s, so a 1s
 * cadence keeps every acquired layer alive without touching the lease budget.
 */
const PENDING_LOCK_RENEWAL_MS = 1000;

/**
 * Operation-local state for one root-first read acquisition. `pending` holds the
 * clear callbacks of every renewal interval currently running in the operation
 * so a single lost layer can stop all of them at once.
 */
interface ReadOperation {
  streamEnd?: Promise<void>;
  readonly renewals: (() => void)[];
  active: boolean;
  readonly pending: Set<() => void>;
  abort: () => void;
}

/** Root-first ancestor locks protect parent membership and empty-container deletion. */
export class HierarchyLockingResourceStore extends LockingResourceStore {
  public constructor(
    private readonly mutationSource: ResourceStore,
    private readonly hierarchyLocks: ExpiringReadWriteLocker,
    auxiliaryStrategy: AuxiliaryIdentifierStrategy,
    private readonly identifierStrategy: IdentifierStrategy,
  ) {
    super(mutationSource, hierarchyLocks, auxiliaryStrategy);
  }

  public override async setRepresentation(id: ResourceIdentifier, body: Representation, conditions?: Conditions): Promise<ChangeMap> {
    return this.mutateExistingDocument(id, conditions, () => this.mutationSource.setRepresentation(id, body, conditions));
  }

  public override async addResource(id: ResourceIdentifier, body: Representation, conditions?: Conditions): Promise<ChangeMap> {
    return this.withMutationLocks(id, () => this.mutationSource.addResource(id, body, conditions));
  }

  public override async deleteResource(id: ResourceIdentifier, conditions?: Conditions): Promise<ChangeMap> {
    return this.withMutationLocks(id, () => this.mutationSource.deleteResource(id, conditions));
  }

  public override async modifyResource(id: ResourceIdentifier, patch: Patch, conditions?: Conditions): Promise<ChangeMap> {
    const write = () => this.mutationSource.modifyResource(id, patch, conditions);
    if (isTargetOnlyPatch(id, patch)) {
      return this.mutateExistingDocument(id, conditions, write);
    }
    return this.withMutationLocks(id, write);
  }

  private async mutateExistingDocument(
    id: ResourceIdentifier,
    conditions: Conditions | undefined,
    write: () => Promise<ChangeMap>,
  ): Promise<ChangeMap> {
    if (!id.path.endsWith('/') && this.getLockIdentifier(id).path === id.path &&
        (conditions?.matchesETag?.length || !conditions?.notMatchesETag?.includes('*'))) {
      // Existing document PUT/PATCH does not change container membership. Check under
      // the target write lock, with fresh metadata and all ancestors read-locked.
      const result = await this.lockMutation(id, true, async beforeCommit => {
        const exists = await this.mutationSource.hasResource(id);
        beforeCommit();
        if (exists) return { changes: await write() };
        if (conditions?.matchesETag?.length) throw new PreconditionFailedHttpError();
        return undefined;
      });
      if (result) return result.changes;
      // No body consumed. Drop all shared locks before acquiring the full
      // hierarchy for creation. CSS revalidates conditions under those locks.
    }
    return this.withMutationLocks(id, write);
  }

  protected override async lockedRepresentationRun(id: ResourceIdentifier, action: () => Promise<Representation>): Promise<Representation> {
    const identifiers = [...this.ancestors(id), id];
    for (;;) {
      // Operation-local coordination for one acquisition attempt. The wrapped
      // lease race does not cancel the callback, so when any layer loses its
      // lease every still-pending renewal interval in this attempt must stop at
      // once, and any late lock callback must refuse to start a timer or run the
      // source action. A fresh operation is created inside the legacy retry loop
      // so an aborted attempt cannot poison the retry; it never crosses
      // operations or instances.
      const operation: ReadOperation = {
        active: true,
        pending: new Set(),
        renewals: [],
        abort(): void {
          if (!operation.active) return;
          operation.active = false;
          for (const stop of operation.pending) stop();
          operation.pending.clear();
        },
      };
      const acquire = async (index: number): Promise<Representation> => {
        checkHierarchyWait();
        if (!operation.active) throw new InternalServerError('Resource read lock expired');
        return index === identifiers.length
          ? this.withFreshMetadata(() => storageVersionReadContext.run(true, action))
          : this.readLockWithPendingRenewal(identifiers[index], operation, () => acquire(index + 1));
      };
      try {
        return await this.acquireHierarchy(identifiers[0], acquire);
      } catch (error) {
        if (!(error instanceof LegacyStorageVersionError)) throw error;
        // acquire() has rejected only after every read lock was released. Never upgrade a held lock.
        await this.withMutationLocks(error.identifier, error.initialize);
      }
    }
  }

  /**
   * Acquire a single layer's read lock and keep it alive while the downstream
   * acquisition and representation creation are still pending.
   *
   * The wrapped locker's lease race does not cancel the callback, so a slow
   * descendant can otherwise let an already-held ancestor lease expire before
   * the representation exists. Renewal starts only after this layer owns the
   * lock and stops as soon as a representation is produced, at which point the
   * original CSS stream-read renewal takes over. If any layer loses its lease
   * the whole operation aborts immediately: every pending interval is cleared
   * (even those whose callback is still blocked on a descendant), a late child
   * acquisition refuses to start a timer or the source, and any late
   * representation is destroyed so the physical lock releases. The original
   * error identity and release order are preserved.
   */
  private async readLockWithPendingRenewal(
    identifier: ResourceIdentifier,
    operation: ReadOperation,
    whileLocked: () => Promise<Representation>,
  ): Promise<Representation> {
    return new Promise((resolve, reject) => {
      let representation: Representation | undefined;
      let lost = false;
      this.hierarchyLocks.withReadLock(identifier, async (maintainLock: () => void) => {
        // A layer whose own or an ancestor's lease was already lost must not
        // start renewing or run the source even though its lock was granted late.
        if (!operation.active) throw new InternalServerError('Resource read lock expired');
        operation.renewals.push(maintainLock);
        const pending = setInterval(maintainLock, PENDING_LOCK_RENEWAL_MS);
        const stopRenewal = (): void => { clearInterval(pending); operation.pending.delete(stopRenewal); };
        operation.pending.add(stopRenewal);
        try {
          representation = await whileLocked();
        } catch (error: unknown) {
          // Our own lease already rejected; swallow the late failure instead of
          // throwing a second rejection into the settled race.
          if (lost) return;
          throw error;
        } finally {
          stopRenewal();
        }
        // Our own lease was lost while the child was still pending: the late
        // representation must not be handed out, and must be destroyed so the
        // held lock releases.
        if (lost) {
          representation?.data.destroy(new InternalServerError('Resource read lock expired'));
          return;
        }
        // An ancestor lost its lease while this layer's descendant was pending:
        // destroy the late representation and settle this layer so nothing hangs.
        if (!operation.active) {
          representation.data.destroy(new InternalServerError('Resource read lock expired'));
          reject(new InternalServerError('Resource read lock expired'));
          return;
        }
        // All ancestor leases protect the same stream. Wrap it once so CSS
        // installs its error guard before the shared completion listener.
        if (!operation.streamEnd) {
          const wrapped = this.createExpiringRepresentation(representation, () => {
            for (const renew of operation.renewals) renew();
          });
          // CSS waits for future events. A source can already have emitted
          // end or close before getRepresentation resolves. Only terminal
          // read states release here, never a buffered or still-closing stream.
          const { data } = representation;
          operation.streamEnd = data.readableEnded || data.closed
            ? Promise.resolve()
            : this.waitForStreamToEnd(data);
          resolve(wrapped);
        } else {
          resolve(representation);
        }
        await operation.streamEnd;
      }).catch((error: unknown) => {
        // Stop every pending renewal interval in this operation on any loss.
        operation.abort();
        if (lost) return;
        lost = true;
        representation?.data.destroy(error instanceof Error ? error : new Error('Resource read lock lost'));
        reject(error);
      });
    });
  }

  private acquireHierarchy<T>(entry: ResourceIdentifier, acquire: (index: number) => Promise<T>): Promise<T> {
    const state = metadataRequestContext.getStore();
    if (!state?.disconnected) return acquire(0);
    // Only the first lock of an outer HTTP operation has no ancestors to hold up.
    const hierarchyEntryPath = state.waitingForHierarchy ? undefined : entry.path;
    return metadataRequestContext.run({ ...state, waitingForHierarchy: true, hierarchyEntryPath }, () => acquire(0));
  }

  private async withFreshMetadata<T>(action: () => Promise<T>): Promise<T> {
    // Permission/existence checks may have cached an older version before the lock was acquired.
    metadataRequestContext.getStore()?.metadataCache.clear();
    return metadataRequestContext.run({ metadataCache: new Map() }, action);
  }

  public async withMutationLocks<T>(identifier: ResourceIdentifier, action: () => Promise<T>): Promise<T> {
    return this.lockMutation(identifier, false, () => action());
  }

  private async lockMutation<T>(identifier: ResourceIdentifier, sharedAncestors: boolean,
    action: (assertHeld: () => void) => Promise<T>): Promise<T> {
    const target = this.getLockIdentifier(identifier);
    const ancestors = this.ancestors(target);
    const identifiers = [...ancestors, target];
    const renewals = new Set<() => void>();
    let active = true;
    const started = performance.now();
    let acquired = 0;
    let rootAt: number | undefined;
    let waitEnd: number | undefined;
    let actionEnd: number | undefined;
    // Existing Local wrappers use leases of at least 6s; Cloud owner locks do not expire.
    const timer = setInterval(() => { for (const renew of renewals) renew(); }, PENDING_LOCK_RENEWAL_MS);
    const assertHeld = (): void => {
      if (!active) throw new Error('Resource mutation lock expired');
    };
    const acquire = async (index: number): Promise<T> => {
      assertHeld();
      checkHierarchyWait();
      if (index === identifiers.length) {
        waitEnd = performance.now();
        const waiting = metadataRequestContext.getStore();
        const beforeCommit = (): void => {
          assertHeld();
          if (waiting?.waitingForHierarchy) metadataRequestContext.run(waiting, checkHierarchyWait);
        };
        waiting?.authorizationDataCache?.clear();
        try { return await this.withFreshMetadata(() => storageVersionReadContext.run(false, action, beforeCommit)); }
        finally {
          waiting?.authorizationDataCache?.clear();
          actionEnd = performance.now();
        }
      }
      const callback = async (renew: () => void): Promise<T> => {
        if (!active) throw new Error('Resource mutation lock expired');
        if (index === 0) rootAt = performance.now();
        acquired++;
        renewals.add(renew);
        try { return await acquire(index + 1); }
        finally {
          waitEnd ??= performance.now();
          renewals.delete(renew);
        }
      };
      try {
        if (sharedAncestors && index < ancestors.length) {
          return await this.hierarchyLocks.withReadLock(identifiers[index], callback);
        }
        return await this.hierarchyLocks.withWriteLock(identifiers[index], callback);
      } catch (error) {
        active = false;
        throw error;
      }
    };
    try {
      return await this.acquireHierarchy(identifiers[0], acquire);
    }
    finally {
      active = false;
      clearInterval(timer);
      const ended = performance.now();
      // Log after releasing locks. A request may have disconnected during acquisition.
      if (ended - started >= 1000) {
        const ready = waitEnd ?? ended;
        const done = actionEnd ?? ready;
        const message = `[timing] hierarchy.write layers=${identifiers.length} acquired=${acquired}` +
          ` waitMs=${Math.round(ready - started)} rootMs=${Math.round((rootAt ?? ready) - started)}` +
          ` actionMs=${Math.round(done - ready)} releaseMs=${Math.round(ended - done)}`;
        try {
          if (ready - started >= 1000) this.logger.warn(message);
          else this.logger.info(message);
        } catch {
          // Diagnostics must preserve the commit result and the original lock or action error.
        }
      }
    }
  }

  private ancestors(target: ResourceIdentifier): ResourceIdentifier[] {
    const ancestors: ResourceIdentifier[] = [];
    if (this.identifierStrategy.supportsIdentifier(target)) {
      let current = target;
      while (!this.identifierStrategy.isRootContainer(current)) {
        current = this.identifierStrategy.getParentContainer(current);
        ancestors.unshift(current);
      }
    }
    return ancestors;
  }
}

interface TermLike {
  termType?: string;
  value?: string;
}

interface QuadLike {
  type?: string;
  graph?: TermLike;
}

interface AlgebraLike {
  type?: string;
  updates?: unknown;
  delete?: unknown;
  insert?: unknown;
  where?: unknown;
  patterns?: unknown;
}

function isTargetGraphTerm(term: TermLike | undefined, targetPath: string): boolean {
  return term?.termType === 'DefaultGraph' || (term?.termType === 'NamedNode' && term.value === targetPath);
}

/**
 * Strict fail-closed whitelist for WHERE clauses generated by
 * `sparqlalgebrajs.translate(sparql, { quads: true, baseIRI })`.
 * In quads mode, graph bindings live directly on `pattern.graph` / `path.graph`
 * and `USING` / `SERVICE` / `OPTIONAL` / `UNION` / `MINUS` / `FILTER EXISTS` /
 * subqueries / paths use their own operator nodes; anything outside `undefined`,
 * `nop`, or a pure `bgp` of single-target `pattern` entries falls back to full
 * exclusive ancestor write locks.
 */
function isTargetOnlyWhere(node: unknown, targetPath: string): boolean {
  if (node === undefined) return true;
  if (!node || typeof node !== 'object') return false;
  const current = node as AlgebraLike;
  if (current.type === 'nop') return true;
  if (current.type === 'bgp') {
    return Array.isArray(current.patterns) && current.patterns.every((entry: unknown) => {
      if (!entry || typeof entry !== 'object') return false;
      const pattern = entry as QuadLike;
      return pattern.type === 'pattern' && isTargetGraphTerm(pattern.graph, targetPath);
    });
  }
  return false;
}

function isTargetOnlySparqlOp(op: unknown, targetPath: string): boolean {
  if (!op || typeof op !== 'object') return false;
  const current = op as AlgebraLike;
  if (current.type === 'nop') return true;
  if (current.type === 'compositeupdate') {
    return Array.isArray(current.updates) && current.updates.every(child => isTargetOnlySparqlOp(child, targetPath));
  }
  if (current.type === 'deleteinsert') {
    if (current.delete !== undefined && !Array.isArray(current.delete)) return false;
    if (current.insert !== undefined && !Array.isArray(current.insert)) return false;
    const deletes = (current.delete ?? []) as unknown[];
    const inserts = (current.insert ?? []) as unknown[];
    const isTargetQuad = (entry: unknown): boolean =>
      Boolean(entry && typeof entry === 'object' && isTargetGraphTerm((entry as QuadLike).graph, targetPath));
    return deletes.every(isTargetQuad) &&
      inserts.every(isTargetQuad) &&
      isTargetOnlyWhere(current.where, targetPath);
  }
  return false;
}

function isTargetOnlyPatch(id: ResourceIdentifier, patch: Patch): boolean {
  if (!patch || typeof patch !== 'object') return false;
  const candidate = patch as { deletes?: unknown; inserts?: unknown; conditions?: unknown; algebra?: unknown };
  if (Array.isArray(candidate.deletes) && Array.isArray(candidate.inserts) && Array.isArray(candidate.conditions)) {
    return true;
  }
  return isTargetOnlySparqlOp(candidate.algebra, id.path);
}
