import { createRequire } from 'node:module';
import path from 'node:path';
import { moduleDefinition } from './module-catalog';
import { moduleStoreContext } from './module-store-context';
import { ModuleStore } from './module-store';

export { MODULE_VERSION_PATTERN } from './module-catalog';

// Node and Bun cache a loaded ESM entry by pathname for the life of the process.
const loadedManifests = new Map<string, string>();

export type LibraryModuleStore = Pick<ModuleStore, 'withAdmittedModules'>;
/**
 * The store operations the explicit first-use path needs. A caller that already
 * owns a provisioning store keeps it unwrapped, exactly like the read path.
 */
export type LibraryProvisioningStore = Pick<ModuleStore, 'withAdmittedModules' | 'installIfAbsent' | 'root'>;
/**
 * A caller-supplied store. Load-only consumers may inject just the read path;
 * authorized first use additionally requires the provisioning operations.
 */
export type LibraryStore = LibraryModuleStore & Partial<LibraryProvisioningStore>;

/**
 * Narrow an injected store to the provisioning contract without inventing one.
 * A read-only injected store stays valid for `acquireModuleLibrary`; first use
 * refuses it explicitly instead of silently reaching for another store.
 */
export function isLibraryProvisioningStore(store: LibraryStore | undefined): store is LibraryProvisioningStore {
  const candidate = store as Partial<LibraryProvisioningStore> | undefined;
  return !!candidate && typeof candidate.withAdmittedModules === 'function'
    && typeof candidate.installIfAbsent === 'function' && typeof candidate.root === 'string';
}

export interface LibraryFirstUseOptions {
  /**
   * The same absolute owned module root used by passive acquisition. The
   * packaged context takes precedence over the plain CLI's default store.
   */
  readonly root?: string;
  /** Exact version to provision; defaults to the registry's `latest` on install. */
  readonly version?: string;
  /** Injected metadata+archive transport for the canonical ModuleStore installer. */
  readonly fetch?: typeof fetch;
  /** Caller-owned store; when present it replaces the default stores. */
  readonly store?: LibraryStore;
}

export interface LibraryLease<T> {
  library: T;
  close(): Promise<void>;
}

/** Error codes that mean "verified bytes are absent", never "repair these bytes". */
function absentFromRuntime(cause: unknown): boolean {
  return (cause as { code?: unknown } | undefined)?.code === 'module_not_staged';
}

/** Hold the same verified inventory and lifecycle lock as an executable module. */
export async function acquireModuleLibrary<T>(
  id: string, readExports: (value: unknown) => T,
  // This entry is a passive read in both the packaged and plain CLI hosts.
  // Provisioning uses the explicit first-use entry below.
  store: LibraryModuleStore = new ModuleStore({ ...moduleStoreContext(), offline: true }),
): Promise<LibraryLease<T>> {
  if (moduleDefinition(id)?.kind !== 'library') throw new Error('Expected a registered library module');
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  let loaded!: (value: T) => void;
  let failed!: (reason: unknown) => void;
  const ready = new Promise<T>((resolve, reject) => { loaded = resolve; failed = reject; });
  const lifetime = store.withAdmittedModules([id], async ([module]) => {
    // Shipped library entries are synchronous ESM, supported by Bun and Node LTS.
    // Only the entry that ModuleStore verified under its held lock is loadable.
    const digest = module.installed.manifestSha256;
    const cached = loadedManifests.get(module.entry);
    if (cached && digest !== cached) throw new Error('Module bytes changed at a loaded entry. Restart the host to activate them.');
    const exports = createRequire(module.entry)(module.entry);
    loadedManifests.set(module.entry, digest);
    loaded(readExports(exports));
    await hold;
  });
  void lifetime.catch(failed);
  const library = await ready;
  return { library, close() { release(); return lifetime; } };
}

/**
 * Concurrent first-use callers for one root/id/version share ONE admitted lease.
 *
 * The verification lock is intentionally held for a lease's lifetime, so two
 * independent admissions of the same module would otherwise make the second one
 * `module_busy`. Sharing the exact lease avoids that, keeps a single verified
 * copy, and still closes it only when every caller has closed its handle.
 *
 * The lease itself shares only the RAW verified exports: each caller applies its
 * own `readExports` transform, so two consumers with different result shapes or
 * validators never receive each other's typed value.
 */
const sharedFirstUse = new Map<string, { refs: number; ready: Promise<LibraryLease<unknown>> }>();

/**
 * Stable per-instance identity for a caller-injected store.
 *
 * Two different injected stores can point at the same root with different
 * transports/state, so they must never share one cached admission. The packaged
 * default is the single process-wide context and shares by root alone.
 */
let injectedSequence = 0;
const injectedIdentities = new WeakMap<LibraryStore, string>();
function provisioningIdentity(store: LibraryStore | undefined): string {
  if (!store) return 'packaged';
  let identity = injectedIdentities.get(store);
  if (!identity) {
    identity = `injected-${++injectedSequence}`;
    injectedIdentities.set(store, identity);
  }
  return identity;
}

/**
 * OPT-IN first authorized use of one absent registered optional library.
 *
 * The normal `acquireModuleLibrary` remains strict offline and never fetches.
 * This entry first performs that exact admission; only `module_not_staged` (the
 * module is genuinely absent) enables one canonical `ModuleStore.installIfAbsent`
 * on the SAME owned root, using the existing SRI, identity, manifest, inventory
 * and lifecycle-lock validation. A corrupt/ambiguous seed or current record, an
 * incompatible module and every other error propagate untouched: nothing is
 * replaced and no second copy is fetched after a successful provision.
 *
 * Deliberately NOT called by startup, status or recovery. A product caller opts
 * in at the authorized first execution boundary only.
 */
export async function acquireModuleLibraryFirstUse<T>(
  id: string,
  readExports: (value: unknown) => T,
  options: LibraryFirstUseOptions = {},
): Promise<LibraryLease<T>> {
  if (moduleDefinition(id)?.kind !== 'library') throw new Error('Expected a registered library module');

  let provisioning: LibraryProvisioningStore;
  let offline: LibraryModuleStore;
  let root: string;
  if (options.store !== undefined) {
    // A caller-injected store is authoritative and is used UNWRAPPED for both the
    // strict admission and the provisioning install; no second store is invented.
    if (!isLibraryProvisioningStore(options.store)) {
      throw new Error('First-use library acquisition requires a provisioning store');
    }
    provisioning = options.store;
    offline = options.store;
    root = options.store.root;
  } else {
    const context = moduleStoreContext();
    const reader = new ModuleStore({ ...context, offline: true });
    root = reader.root;
    offline = reader;
    // Only this explicitly requested store may reach the registry. A packaged
    // seed and the reader's exact owned root also govern that installation.
    provisioning = new ModuleStore({ ...context, root, offline: false, ...(options.fetch ? { fetch: options.fetch } : {}) });
  }
  if (!path.isAbsolute(root)) throw new Error('First-use library acquisition requires the absolute owned module root');
  if (options.root !== undefined && path.resolve(options.root) !== path.resolve(root)) {
    throw new Error('First-use library acquisition must use the owned module root');
  }

  const version = options.version ?? 'latest';
  // Two callers of the same owned root/version share one admission. An injected
  // store is a distinct authority bound to its own transport, so it gets its own
  // key rather than silently reusing another caller's verified lease.
  const key = `${provisioningIdentity(options.store)}\0${path.resolve(root)}\0${id}\0${version}`;
  const existing = sharedFirstUse.get(key);
  if (existing) {
    existing.refs += 1;
    return sharedHandle(key, existing, readExports);
  }
  const entry = { refs: 1, ready: provisionAndAcquire(id, offline, provisioning, version) };
  sharedFirstUse.set(key, entry);
  // A failed admission or installation must be retryable, so it leaves no cache.
  entry.ready.catch(() => { if (sharedFirstUse.get(key) === entry) sharedFirstUse.delete(key); });
  return sharedHandle(key, entry, readExports);
}

function sharedHandle<T>(
  key: string,
  entry: { refs: number; ready: Promise<LibraryLease<unknown>> },
  readExports: (value: unknown) => T,
): Promise<LibraryLease<T>> {
  return entry.ready.then(async lease => {
    let library: T;
    try {
      // Each consumer owns its validation/transform: sharing raw exports keeps a
      // second caller from receiving the first caller's typed result.
      library = readExports(lease.library);
    } catch (cause) {
      // A rejecting consumer releases only its own reference; any other live
      // handle keeps the shared verified lease open.
      entry.refs -= 1;
      if (entry.refs <= 0) {
        if (sharedFirstUse.get(key) === entry) sharedFirstUse.delete(key);
        await lease.close();
      }
      throw cause;
    }
    let closed = false;
    return {
      library,
      async close() {
        if (closed) return;
        closed = true;
        entry.refs -= 1;
        if (entry.refs > 0) return;
        if (sharedFirstUse.get(key) === entry) sharedFirstUse.delete(key);
        await lease.close();
      },
    };
  }, error => {
    // Every waiter of a failed attempt releases its reference; the final one drops
    // the cache so a later authorized use can retry a corrected installation.
    entry.refs -= 1;
    if (entry.refs <= 0 && sharedFirstUse.get(key) === entry) sharedFirstUse.delete(key);
    throw error;
  });
}

async function provisionAndAcquire(
  id: string,
  offline: LibraryModuleStore,
  provisioning: LibraryProvisioningStore,
  version: string,
): Promise<LibraryLease<unknown>> {
  // Raw exports only; each caller's transform is applied by sharedHandle.
  const raw = (value: unknown) => value;
  try {
    // Strict existing semantics first: an already verified current record, or a
    // present bundle seed, or its corruption result, decides without any network.
    return await acquireModuleLibrary(id, raw, offline);
  } catch (cause) {
    // Only genuine absence from this runtime may trigger the one explicit install.
    // Corruption, mismatch, ambiguity, incompatibility and lifecycle conflicts all
    // keep their original error and are never healed or retried with a download.
    if (!absentFromRuntime(cause)) throw cause;
  }
  try {
    // Absence check AND installation share one lifecycle lock, so a concurrent
    // provisioner that just committed is reused instead of downloaded again.
    await provisioning.installIfAbsent(id, version);
  } catch (cause) {
    if ((cause as { code?: unknown } | undefined)?.code !== 'module_busy') throw cause;
    // The lock is zero-wait. If another owner committed before releasing, this
    // strict re-read succeeds with no network; otherwise its absence stands and
    // the caller sees the same busy error as every other lifecycle operation.
    try {
      return await acquireModuleLibrary(id, raw, offline);
    } catch (readCause) {
      throw absentFromRuntime(readCause) ? cause : readCause;
    }
  }
  // One more STRICT offline admission: this is the same verifier and lock as any
  // other library load, and it cannot fetch even if the install just used network.
  return acquireModuleLibrary(id, raw, offline);
}
