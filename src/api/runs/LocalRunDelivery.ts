import { assertWorkerSpecificationLocation } from './WorkerSpecification';
import { isRunProjectionIri, type LocalRunDispatch, type LocalRunDispatchReceipt, type LocalRunDispatchStore, type PendingLocalRunDispatch } from './LocalRunDispatchStore';
import { parseRunnerReference } from './AgentRuntimeTypes';
import type { ScheduledLocalRunReceipt, ScheduledLocalRunReference } from './ScheduledLocalRun';

export const LOCAL_RUN_DELIVERY_PATH = '/v1/runs/dispatch';
export const LOCAL_RUN_CONTINUATION_CHECK_PATH = '/v1/runs/continuation-check';
export const PENDING_RUN_PROJECTION_PATH = '/v1/runs/pending';

export type LocalRunTransport = (
  request: Readonly<LocalRunDispatch>,
  signal?: AbortSignal,
) => Promise<LocalRunDispatchReceipt>;

export type ResolveLocalRunTransport = (
  deviceId: string,
) => LocalRunTransport | undefined | Promise<LocalRunTransport | undefined>;

export type ScheduledLocalRunTransport = (
  reference: Readonly<ScheduledLocalRunReference>,
  signal?: AbortSignal,
) => Promise<ScheduledLocalRunReceipt>;

/** The destination and credentials come from the selected device's authenticated connection. */
export function createLocalRunHttpTransport(baseUrl: URL, deviceFetch: typeof fetch): LocalRunTransport {
  return createRunHttpTransport(baseUrl, deviceFetch, readReceipt);
}

export function createScheduledRunHttpTransport(baseUrl: URL, deviceFetch: typeof fetch): ScheduledLocalRunTransport {
  return createRunHttpTransport(baseUrl, deviceFetch, readScheduledReceipt);
}

function createRunHttpTransport<T>(baseUrl: URL, deviceFetch: typeof fetch, read: (received: unknown) => T): (
  request: Readonly<LocalRunDispatch | ScheduledLocalRunReference>,
  signal?: AbortSignal,
) => Promise<T> {
  const endpoint = new URL(LOCAL_RUN_DELIVERY_PATH, baseUrl);
  return async (request, signal) => {
    const response = await deviceFetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      redirect: 'error',
      cache: 'no-store',
      body: JSON.stringify(request),
      signal,
    });
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Execution device did not acknowledge the Run (HTTP ${response.status})`);
    }
    return read(await response.json());
  };
}

function readReceipt(receipt: unknown): LocalRunDispatchReceipt {
  if (!receipt || typeof receipt !== 'object' ||
      !('requestId' in receipt) || typeof receipt.requestId !== 'string' ||
      !('runId' in receipt) || typeof receipt.runId !== 'string' ||
      !('targetDeviceId' in receipt) || typeof receipt.targetDeviceId !== 'string' ||
      !('attemptId' in receipt) || typeof receipt.attemptId !== 'string') {
    throw new Error('Execution device returned an invalid Run receipt');
  }
  return {
    requestId: receipt.requestId, runId: receipt.runId,
    targetDeviceId: receipt.targetDeviceId, attemptId: receipt.attemptId,
  };
}

function readScheduledReceipt(received: unknown): ScheduledLocalRunReceipt {
  const receipt = readReceipt(received);
  const projection = (received as { projection?: unknown }).projection;
  if (typeof projection !== 'object' || projection === null ||
      !('thread' in projection) || !isRunProjectionIri(projection.thread) ||
      !('workspace' in projection) || !isRunProjectionIri(projection.workspace) ||
      !('runner' in projection) || typeof projection.runner !== 'string' || !parseRunnerReference(projection.runner) ||
      !('createdAt' in projection) || typeof projection.createdAt !== 'number' ||
      !Number.isSafeInteger(projection.createdAt) || projection.createdAt < 0) {
    throw new Error('Execution device returned an invalid scheduled Run projection');
  }
  const { thread, workspace, runner, createdAt } = projection;
  const specification = 'specification' in projection ? projection.specification : undefined;
  if (specification !== undefined) {
    if (!isRunProjectionIri(specification) || runner !== 'pi:pi') {
      throw new Error('Execution device returned an invalid specification projection');
    }
    // The transport has no Pod authority. Check syntax and containment here;
    // the receiving Pod projection boundary verifies its own trusted root.
    assertWorkerSpecificationLocation(specification, workspace, workspace);
  }
  return { ...receipt, projection: { thread, workspace, runner, createdAt,
    ...(specification !== undefined && { specification }) } };
}

/** Origin-side delivery over the authenticated, direct connection to the execution device. */
export class LocalRunDelivery {
  /** Each destination drains in submission order; unrelated destinations stay independent. */
  private readonly drains = new Map<string, Promise<void>>();

  public constructor(
    private readonly outgoing: Pick<LocalRunDispatchStore, 'stage' | 'pendingTo' | 'acknowledge' | 'outgoingReceipt' | 'pendingProjection' | 'pendingTargets'>,
    private readonly resolveTransport: ResolveLocalRunTransport,
  ) {}

  public stage(request: LocalRunDispatch): PendingLocalRunDispatch | undefined {
    this.outgoing.stage(request);
    return this.outgoing.pendingProjection(request.requestId);
  }

  public async dispatch(request: LocalRunDispatch, signal?: AbortSignal): Promise<LocalRunDispatchReceipt> {
    this.outgoing.stage(request);
    const alreadyAccepted = this.outgoing.outgoingReceipt(request.requestId);
    if (alreadyAccepted) return alreadyAccepted;
    return this.serialize(request.targetDeviceId, async () => {
      await this.drain(request.targetDeviceId, signal, request.requestId);
      const receipt = this.outgoing.outgoingReceipt(request.requestId);
      if (!receipt) throw new Error('Run delivery is still awaiting its committed receipt');
      return receipt;
    });
  }

  /** Retry the same ordered submissions when the target becomes reachable. */
  public async flush(deviceId: string, signal?: AbortSignal): Promise<void> {
    return this.serialize(deviceId, () => this.drain(deviceId, signal));
  }

  /** Each target retries independently when the origin reconnects or restarts. */
  public async resumePending(signal?: AbortSignal): Promise<string[]> {
    const targets = this.outgoing.pendingTargets();
    const results = await Promise.allSettled(targets.map(target => this.flush(target, signal)));
    signal?.throwIfAborted();
    return targets.filter((_target, index) => results[index].status === 'rejected');
  }

  /** Queue one operation behind this destination's in-flight drain, if any. */
  private serialize<T>(deviceId: string, operation: () => Promise<T>): Promise<T> {
    const queued = (this.drains.get(deviceId) ?? Promise.resolve()).then(operation);
    const tail = queued.then(() => undefined, () => undefined);
    this.drains.set(deviceId, tail);
    return queued.finally(() => {
      if (this.drains.get(deviceId) === tail) this.drains.delete(deviceId);
    });
  }

  private async drain(deviceId: string, signal?: AbortSignal, stopAt?: string): Promise<void> {
    for (;;) {
      // A dispatch whose exact receipt is durable must not be rejected by later queued work.
      if (stopAt && this.outgoing.outgoingReceipt(stopAt)) return;
      signal?.throwIfAborted();
      const pending = this.outgoing.pendingTo(deviceId);
      if (!pending) return;
      const send = await this.resolveTransport(deviceId);
      if (!send) throw new Error('Execution device has no authenticated connection');
      signal?.throwIfAborted();
      const receipt = await send(pending, signal);
      if (receipt.requestId !== pending.requestId || receipt.runId !== pending.runId ||
          receipt.targetDeviceId !== pending.targetDeviceId) {
        throw new Error('Run receipt does not match the dispatch in flight');
      }
      this.outgoing.acknowledge(receipt);
    }
  }
}
