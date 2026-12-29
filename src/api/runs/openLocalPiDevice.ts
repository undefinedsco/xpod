import { getLoggerFor } from 'global-logger-factory';
import { getSqliteRuntime } from '@undefineds.co/xpod-afs/sqlite/SqliteRuntime';
import type { PodChatKitStore } from '../chatkit/pod-store';
import type { StoreContext } from '../chatkit/store';
import type { PodAccessFetchProvider } from '../ai-gateway/pod/OwnerPodAccess';
import { createLocalPiGatewayModels, LOCAL_PI_GATEWAY_PROVIDER } from './LocalPiGatewayModels';
import type { PiDurableDeviceLibrary } from './PiDurableDeviceInterface';
import { tryAcquirePiDurableWriter } from './PiDurableStorageLock';
import { RunProjectionOutbox, type RunProjectionScope } from './RunProjectionOutbox';

export interface OpenLocalPiDeviceOptions {
  /** Installation-private path outside the served Pod file tree. */
  storageRoot: string;
  scope: RunProjectionScope;
  /** Devices without document sync can run only Tasks with no specification. */
  pod: Pick<PodChatKitStore, 'createRunApprovalSource' | 'isProjectedRunCancellationRequested' | 'syncNextLocalRunProjection'> &
    Partial<Pick<PodChatKitStore, 'initializeAcceptedRun' | 'syncWorkerSpecification'>>;
  /**
   * The host's configured owner-bound Pod transport for workspace reads. It is
   * re-asked for a fetch on every call with the currently resolved device
   * context, so no token is stored here. Absent means workspace reads are
   * unavailable rather than authorized some other way.
   */
  podAccess?: PodAccessFetchProvider;
  /** Re-resolve the authorized Pod session without storing a caller's token. */
  resolvePodContext(signal: AbortSignal): Promise<StoreContext | undefined>;
  gateway: Omit<Parameters<typeof createLocalPiGatewayModels>[0], 'podIri'> & { defaultModelId: string };
}

/** Load the durable writer on the first authorized use of a local execution device. */
export async function openLocalPiDevice(
  options: OpenLocalPiDeviceOptions,
  load: () => Promise<PiDurableDeviceLibrary>,
) {
  const { gateway, scope } = options;
  const models = await createLocalPiGatewayModels({ ...gateway, podIri: scope.podIri });
  if (!models.getModel(LOCAL_PI_GATEWAY_PROVIDER, gateway.defaultModelId)) {
    throw new Error('The selected local Pi model is unavailable');
  }
  const runtime = await load();
  return runtime.openPiDurableDevice({
    storageRoot: options.storageRoot,
    scope,
    pod: options.pod,
    ...(options.podAccess ? { podAccess: options.podAccess } : {}),
    resolvePodContext: options.resolvePodContext,
    models,
    defaultModel: { provider: LOCAL_PI_GATEWAY_PROVIDER, modelId: gateway.defaultModelId },
    logger: getLoggerFor('LocalPiRunDevice'),
    tryAcquireWriter: tryAcquirePiDurableWriter,
    openRunStorage(file) {
      const database = getSqliteRuntime().openDatabase(file);
      try {
        return { database, outbox: new RunProjectionOutbox(database, scope) };
      } catch (error) {
        database.close();
        throw error;
      }
    },
  });
}
