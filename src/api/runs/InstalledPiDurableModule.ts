import type {
  LibraryFirstUseOptions,
  LibraryLease,
  LibraryStore,
} from '../../runtime/capability-library';
import { loadPiSubpath } from '../ai-gateway/providers/PiRuntimeSupport';
import { PI_DURABLE_DEVICE_INTERFACE_VERSION, type PiDurableDeviceLibrary } from './PiDurableDeviceInterface';

// Bundled hosts fold away the development import. Plain tsc hosts also use the module store.
declare const __XPOD_PACKAGED_CAPABILITIES__: boolean;

type DeviceLibrary = PiDurableDeviceLibrary;
function validate(value: unknown, expectedVersion: string): DeviceLibrary {
  if (!value || typeof value !== 'object' || !('openPiDurableDevice' in value) ||
      typeof value.openPiDurableDevice !== 'function' || !('sdkVersion' in value) || value.sdkVersion !== expectedVersion ||
      !('deviceInterfaceVersion' in value) ||
      (value.deviceInterfaceVersion !== 1 && value.deviceInterfaceVersion !== PI_DURABLE_DEVICE_INTERFACE_VERSION)) {
    throw new Error('Incompatible Pi durable device module. Install the module for this Xpod version.');
  }
  return value as DeviceLibrary;
}

/** Genuine, verified absence is the only result an authorized first use may upgrade. */
function absence(error: unknown): boolean {
  return (error as { code?: unknown } | undefined)?.code === 'module_not_staged';
}

const CLOSED = 'Pi durable module has been closed';

/**
 * The ONE admission this instance owns. `lease` is a strict passive lookup, or
 * the canonical first-use entry itself when first use found no admission to
 * reuse. `upgrade` is the single installer run an absence may claim, shared by
 * every consumer that observed that exact absence.
 */
interface AdmissionFlow {
  lease: Promise<LibraryLease<DeviceLibrary>>;
  /** 'passive' may still be upgraded; 'first-use' already contains the installer. */
  readonly kind: 'passive' | 'first-use';
  upgrade?: Promise<LibraryLease<DeviceLibrary>>;
  /** True once the passive lease settled without a lease. */
  failed?: boolean;
}

/**
 * One admitted module per installed execution service, shared by all of its scopes.
 *
 * Admission has exactly one owner per instance: the single `flow` below. Every
 * passive lookup and every authorized first-use consumer joins that same promise,
 * so an absence can never start two upgrades, issue a second lock request or
 * overwrite a live lease. Shutdown closes the one lease that flow produced, and
 * marks the instance closed first, so a pending absence can never become a late
 * acquisition afterwards.
 */
export class InstalledPiDurableModule {
  private flow?: AdmissionFlow;
  private admitted?: DeviceLibrary;
  private closing?: Promise<void>;
  private closed = false;

  /**
   * A caller-owned store is authoritative for BOTH paths. Load-only consumers may
   * inject just the read contract; the first-use path validates the provisioning
   * operations only when it is actually used, so a passive instance never needs
   * the installer.
   */
  constructor(private readonly store?: LibraryStore) {}

  /**
   * The normal load path. It keeps the verified-offline semantics exactly:
   * no registry access, bundled CSS/API seed pinning, and every corruption or
   * mismatch error surfaces unchanged. It NEVER provisions.
   */
  async load(): Promise<DeviceLibrary> {
    this.refuseWhenClosed();
    if (this.admitted) return this.admitted;
    const developmentModule = this.developmentModule();
    if (developmentModule) return developmentModule;
    // Join whatever this instance already owns, including an in-flight first-use
    // admission or its claimed upgrade, instead of racing it with a second lock
    // request. Only a settled plain passive failure is deliberately retried, and
    // its replacement becomes the one flow.
    const flow = this.flow;
    if (flow?.upgrade) return this.admit(await flow.upgrade);
    if (flow && !flow.failed) return this.admit(await flow.lease);
    return this.admit(await this.openPassive().lease);
  }

  /**
   * OPT-IN first authorized use of the optional Pi durable module.
   *
   * Call this only at the already-authorized Pi execution admission boundary,
   * never from startup, status or recovery. A live or in-flight strict lookup
   * decides without any network; only its genuine `module_not_staged` absence is
   * upgraded once through the canonical installer on the SAME owned root. Every
   * consumer shares that one upgrade, so it cannot be started twice.
   *
   * With no existing admission, the canonical first-use entry performs both the
   * strict lookup and the conditional install itself. The root defaults to the
   * packaged context's absolute owned root (or the injected store's own root);
   * callers never reconfigure a second location. A successful provision never
   * fetches a second copy; a corrupt or ambiguous seed/current record, an
   * incompatible module or any other error propagates without downgrade or
   * fallback and is retryable.
   */
  async loadFirstUse(options: LibraryFirstUseOptions = {}): Promise<DeviceLibrary> {
    this.refuseWhenClosed();
    if (this.admitted) return this.admitted;
    const developmentModule = this.developmentModule();
    if (developmentModule) return developmentModule;
    if (!this.flow) return this.admit(await this.startFirstUse(options));
    return this.join(this.flow, options);
  }

  /**
   * Keep the import in the branch removed by the packaged build. Development
   * hosts can load source when no module store was supplied.
   */
  private developmentModule(): Promise<DeviceLibrary> | undefined {
    if (typeof __XPOD_PACKAGED_CAPABILITIES__ === 'undefined' || !__XPOD_PACKAGED_CAPABILITIES__) {
      if (!this.store && __filename.endsWith('.ts')) return import('./PiDurableDeviceModule');
    }
    return undefined;
  }

  private openPassive(): AdmissionFlow {
    const flow: AdmissionFlow = { kind: 'passive', lease: this.acquire() };
    flow.lease.catch(() => { flow.failed = true; });
    this.flow = flow;
    return flow;
  }

  private startFirstUse(options: LibraryFirstUseOptions): Promise<LibraryLease<DeviceLibrary>> {
    const flow: AdmissionFlow = { kind: 'first-use', lease: this.acquireFirstUse(options) };
    this.flow = flow;
    // A failed first use owns no lease, so it leaves no poisoned flow and a later
    // authorized attempt retries deliberately, with its own options.
    flow.lease.catch(() => { if (this.flow === flow) this.flow = undefined; });
    return flow.lease;
  }

  /**
   * Await the existing flow's strict result. Only a passive flow that ended in
   * genuine absence is upgraded, and the claim is assigned synchronously, so
   * every other consumer of the same absence joins this exact promise.
   */
  private async join(flow: AdmissionFlow, options: LibraryFirstUseOptions): Promise<DeviceLibrary> {
    if (flow.upgrade) return this.admit(await flow.upgrade);
    try {
      return this.admit(await flow.lease);
    } catch (error) {
      if (this.admitted) return this.admitted;
      if (this.closed) {
        // Shutdown won the race: a pending absence must never become a late
        // acquisition, so report the closure instead of the stale miss.
        throw absence(error) ? new Error(CLOSED) : error;
      }
      // A newer flow replaced a settled failure; decide on the current owner.
      if (this.flow !== flow) {
        if (!this.flow) throw error;
        return this.join(this.flow, options);
      }
      // A first-use flow already owns its installer; never upgrade it again.
      if (flow.kind === 'first-use' || !absence(error)) throw error;
      // Claim synchronously, so concurrent consumers of this absence share one
      // run. A consumer arriving after a *failed* upgrade starts a deliberate
      // retry, because the failed claim clears itself.
      const claimed = flow.upgrade ?? this.acquireFirstUse(options);
      if (!flow.upgrade) {
        flow.upgrade = claimed;
        claimed.catch(() => { if (flow.upgrade === claimed) flow.upgrade = undefined; });
      }
      return this.admit(await claimed);
    }
  }

  private admit(lease: LibraryLease<DeviceLibrary>): DeviceLibrary {
    this.refuseWhenClosed();
    this.admitted = lease.library;
    return this.admitted;
  }

  private refuseWhenClosed(): void {
    if (this.closed) throw new Error(CLOSED);
  }

  private async acquire() {
    const [client, version] = await Promise.all([
      import('../../runtime/capability-library'),
      loadPiSubpath('utils/version') as Promise<typeof import('@earendil-works/pi-ai/utils/version')>,
    ]);
    return client.acquireModuleLibrary('pi-durable', value => validate(value, version.PI_AI_VERSION), this.store);
  }

  private async acquireFirstUse(options: LibraryFirstUseOptions) {
    const [client, version] = await Promise.all([
      import('../../runtime/capability-library'),
      loadPiSubpath('utils/version') as Promise<typeof import('@earendil-works/pi-ai/utils/version')>,
    ]);
    return client.acquireModuleLibraryFirstUse('pi-durable', value => validate(value, version.PI_AI_VERSION), {
      ...options,
      ...(this.store === undefined ? {} : { store: options.store ?? this.store }),
    });
  }

  async close(): Promise<void> {
    this.closing ??= this.teardown();
    return this.closing;
  }

  /**
   * Shutdown owns exactly-once cleanup even while an admission is pending. It
   * marks the instance closed first, which forbids any later upgrade, then
   * settles the one flow it owns and closes the single lease that flow produced.
   * Concurrent and repeated closes share `closing`, so no lease is closed twice.
   */
  private async teardown(): Promise<void> {
    this.closed = true;
    this.admitted = undefined;
    const flow = this.flow;
    this.flow = undefined;
    if (!flow) return;
    // An upgrade can only be claimed before `closed` was set, and `join` reads
    // `flow.upgrade` after the strict result, so capture it after that settlement
    // to close a just-claimed installer lease too.
    const settled = await flow.lease.catch(() => undefined);
    const upgraded = flow.upgrade ? await flow.upgrade.catch(() => undefined) : undefined;
    await (settled ?? upgraded)?.close();
  }
}
