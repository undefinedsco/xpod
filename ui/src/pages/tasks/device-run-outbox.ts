export interface ApprovedDeviceWorkspace {
  runner: string;
  workspace: string;
  label: string;
  restoresSession?: true;
}

export interface RunDevicePairing {
  id: string;
  origin: string;
}

export interface ApprovedRunDevice {
  deviceId: string;
  /** Declared by the catalogue; a hosted location keeps its session content in the Pod. */
  hosting?: 'cloud';
  pairing?: RunDevicePairing;
  acceptsManagedSchedules?: true;
  continuesPi?: true;
  workspaces: ApprovedDeviceWorkspace[];
}

export interface BrowserRunProjection extends Pick<ApprovedDeviceWorkspace, 'runner' | 'workspace'> {
  thread: string;
  createdAt: number;
  createThread?: true;
  continueFrom?: string;
}

export interface BrowserRunDispatch {
  requestId: string;
  runId: string;
  targetDeviceId: string;
  projection: BrowserRunProjection;
}

interface QueuedRun extends BrowserRunDispatch {
  scope: string;
  pairing?: RunDevicePairing;
  locateDevice?: true;
  body?: string;
  attemptId?: string;
  podRecorded: boolean;
}

export interface BrowserRunStatus extends BrowserRunDispatch {
  pairing?: RunDevicePairing;
  accepted: boolean;
  podRecorded: boolean;
}

interface Receipt {
  requestId: string;
  runId: string;
  targetDeviceId: string;
  attemptId: string;
}

function transactionResult(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error('Run outbox transaction aborted'));
    transaction.onerror = () => reject(transaction.error ?? new Error('Run outbox transaction failed'));
  });
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Run outbox storage unavailable'));
  });
}

function readReceipt(value: unknown, pending: BrowserRunDispatch): Receipt {
  const receipt = value as Partial<Receipt> | undefined;
  if (!receipt || receipt.requestId !== pending.requestId || receipt.runId !== pending.runId ||
      receipt.targetDeviceId !== pending.targetDeviceId || typeof receipt.attemptId !== 'string' ||
      !receipt.attemptId || receipt.attemptId.length > 256 || receipt.attemptId.trim() !== receipt.attemptId) {
    throw new Error('Execution device returned a different Run receipt');
  }
  return receipt as Receipt;
}

function dispatchMetadata(row: BrowserRunDispatch): BrowserRunDispatch {
  const { requestId, runId, targetDeviceId, projection } = row;
  return { requestId, runId, targetDeviceId, projection };
}

export interface RunContinuation {
  runId: string;
  targetDeviceId: string;
  pairing?: RunDevicePairing;
  locateDevice?: true;
  projection: Pick<BrowserRunProjection, 'thread' | 'workspace' | 'runner'>;
}

function executionWorkspace(device: ApprovedRunDevice, run: RunContinuation): ApprovedDeviceWorkspace | undefined {
  if (device.deviceId !== run.targetDeviceId || (!run.locateDevice &&
      (device.pairing?.id !== run.pairing?.id || device.pairing?.origin !== run.pairing?.origin))) return undefined;
  return device.workspaces.find(choice => choice.runner === run.projection.runner && choice.workspace === run.projection.workspace);
}

export function canContinueRun(device: ApprovedRunDevice, run: RunContinuation): boolean {
  const workspace = executionWorkspace(device, run);
  return Boolean(workspace && (workspace.runner === 'pi:pi' ? device.continuesPi : workspace.restoresSession));
}

function matchesDevice(device: ApprovedRunDevice, run: QueuedRun): boolean {
  return run.projection.continueFrom ? canContinueRun(device, run) : Boolean(executionWorkspace(device, run));
}

/** Keeps private input in the browser until the exact target commits it. */
export class BrowserDeviceRunOutbox {
  private database?: Promise<IDBDatabase>;
  private readonly scope: string;
  private readonly storage: IDBFactory;
  private closed = false;

  public constructor(webId: string, podIri: string, storage: IDBFactory = indexedDB) {
    this.storage = storage;
    this.scope = JSON.stringify([webId, podIri]);
  }

  public async stage(run: BrowserRunDispatch, body: string, route?: Pick<RunContinuation, 'pairing' | 'locateDevice'>): Promise<void> {
    const row: QueuedRun = { ...dispatchMetadata(run), scope: this.scope, ...route, body, podRecorded: false };
    const db = await this.open();
    const tx = db.transaction('runs', 'readwrite', { durability: 'strict' });
    const committed = transactionResult(tx);
    tx.objectStore('runs').add(row);
    await committed;
  }

  public async statuses(): Promise<BrowserRunStatus[]> {
    return (await this.orderedRows()).map(row => ({
      ...dispatchMetadata(row), pairing: row.pairing, accepted: row.attemptId !== undefined, podRecorded: row.podRecorded,
    })).reverse();
  }

  public async rememberDevices(devices: readonly ApprovedRunDevice[]): Promise<void> {
    const db = await this.open();
    const tx = db.transaction('devices', 'readwrite');
    const committed = transactionResult(tx);
    const store = tx.objectStore('devices');
    if (devices.length) store.put(devices, this.scope);
    else store.delete(this.scope);
    await committed;
  }

  public async rememberedDevices(): Promise<ApprovedRunDevice[]> {
    const db = await this.open();
    const value = await requestResult(db.transaction('devices').objectStore('devices').get(this.scope)) as
      ApprovedRunDevice | ApprovedRunDevice[] | undefined;
    return Array.isArray(value) ? value : value ? [value] : [];
  }

  /** Metadata and body travel independently. Failure leaves the same entry available for reconnect. */
  public async flush(options: {
    devices: readonly ApprovedRunDevice[];
    publish(run: BrowserRunDispatch): Promise<void>;
    checkNativeContinuation(run: BrowserRunDispatch, device: ApprovedRunDevice): Promise<boolean>;
    deliver(run: BrowserRunDispatch & { body: string }, device: ApprovedRunDevice): Promise<unknown>;
    onProgress(): Promise<void>;
    signal: AbortSignal;
  }): Promise<void> {
    for (const row of await this.orderedRows()) {
      options.signal.throwIfAborted();
      if (row.podRecorded && row.body === undefined) continue;
      const metadata = dispatchMetadata(row);
      const candidates = options.devices.filter(candidate => matchesDevice(candidate, row));
      const device = row.locateDevice && candidates.length !== 1 ? undefined : candidates[0];
      const recordProgress = async (published: boolean, receipt?: Receipt) => {
        options.signal.throwIfAborted();
        await this.confirm(row.requestId, published, receipt);
        await options.onProgress();
      };
      const deliver = async () => {
        if (!device || row.body === undefined) return;
        // A continuation opened from Pod metadata carries no device route, so
        // the verified provider must prove it still owns the exact settled
        // predecessor before the route is pinned and the private body released.
        // ACP keeps its existing preflight. Pi checks while the route is still
        // being discovered (locateDevice) and repeats it once a paired route is
        // pinned, so a revoked grant fails closed instead of retrying blindly.
        // A Pi continuation that never left this device keeps its original
        // binding and is validated by the receiver's own admission instead.
        const pi = row.projection.runner === 'pi:pi';
        const needsPreflight = Boolean(row.projection.continueFrom) && (row.projection.runner.startsWith('acp:') ||
          (pi && Boolean(row.locateDevice || row.pairing)));
        if (needsPreflight && !await options.checkNativeContinuation(metadata, device)) return;
        options.signal.throwIfAborted();
        if (row.locateDevice && !await this.pinRoute(row.requestId, device)) return;
        const response = await options.deliver({ ...metadata, body: row.body }, device);
        return readReceipt(response, row);
      };
      const results = await Promise.allSettled([
        row.podRecorded ? undefined : options.publish(metadata).then(() => recordProgress(true), () => undefined),
        deliver().then(receipt => receipt && recordProgress(false, receipt), () => undefined),
      ]);
      const failure = results.find(result => result.status === 'rejected');
      if (failure) throw failure.reason;
    }
  }

  private async pinRoute(requestId: string, device: ApprovedRunDevice): Promise<boolean> {
    const db = await this.open();
    const tx = db.transaction('runs', 'readwrite', { durability: 'strict' });
    const committed = transactionResult(tx);
    const runs = tx.objectStore('runs');
    const current = runs.get([this.scope, requestId]);
    let pinned = false;
    current.onsuccess = () => {
      const row = current.result as QueuedRun | undefined;
      if (!row || row.body === undefined || !matchesDevice(device, row)) return;
      if (row.locateDevice) {
        row.pairing = device.pairing;
        delete row.locateDevice;
        runs.put(row);
      }
      pinned = true;
    };
    await committed;
    return pinned;
  }

  public close(): void {
    this.closed = true;
    const database = this.database;
    this.database = undefined;
    void database?.then(db => db.close(), () => undefined);
  }

  private async orderedRows(): Promise<QueuedRun[]> {
    const db = await this.open();
    const rows: QueuedRun[] = await requestResult(db.transaction('runs').objectStore('runs').index('scope').getAll(this.scope));
    return rows.sort((a, b) => a.projection.createdAt - b.projection.createdAt || a.requestId.localeCompare(b.requestId));
  }

  private async confirm(requestId: string, published: boolean, receipt?: Receipt): Promise<void> {
    const db = await this.open();
    const tx = db.transaction('runs', 'readwrite', { durability: 'strict' });
    const committed = transactionResult(tx);
    const runs = tx.objectStore('runs');
    const current = runs.get([this.scope, requestId]);
    current.onsuccess = () => {
      const row = current.result as QueuedRun | undefined;
      if (!row || (receipt && row.attemptId && receipt.attemptId !== row.attemptId)) {
        tx.abort();
        return;
      }
      if (published) row.podRecorded = true;
      if (receipt) {
        row.attemptId = receipt.attemptId;
        delete row.body;
      }
      runs.put(row);
    };
    await committed;
  }

  private open(): Promise<IDBDatabase> {
    if (this.closed) return Promise.reject(new Error('Run outbox session ended'));
    return this.database ??= new Promise((resolve, reject) => {
      const request = this.storage.open('xpod-device-runs', 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore('runs', { keyPath: ['scope', 'requestId'] }).createIndex('scope', 'scope');
        request.result.createObjectStore('devices');
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('Run outbox storage unavailable'));
    });
  }
}
