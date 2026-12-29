import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createRegistry, DEFAULT_RETRY_POLICY, type HarnessSettings } from '@earendil-works/pi-durable';
import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import type { SqliteDatabase } from '../../storage/SqliteRuntime';
import { createServerSolidFsPodRequest, solidAuthFromContext } from '../../solidfs/PodSolidFsHttpClient';
import type { Models } from '@earendil-works/pi-ai';
import sdk from '@earendil-works/pi-durable/package.json';
import { normalizeVerifiedPodRoot } from '../ai-gateway/pod/normalizeVerifiedPodRoot';
import type { OpenLocalPiDeviceOptions } from './openLocalPiDevice';
import type { LocalPiRunDevice, LocalPiRunDeviceOptions } from './LocalPiRunDevice';
import { LocalRunDispatchStore } from './LocalRunDispatchStore';
import { PiDurableHarnessHost, type PiDurableHarnessHostOptions } from './PiDurableHarnessHost';
import { PI_DURABLE_DEVICE_INTERFACE_VERSION } from './PiDurableDeviceInterface';
import { createLocalPiWorkerMessageTools } from './LocalPiWorkerMessageTools';
import { createLocalPiApprovalTool } from './PiDurableToolRecovery';
import {
  createLocalWorkspaceListTool,
  createLocalWorkspaceReadTool,
  type LocalWorkspaceReadAuthority,
  type LocalWorkspaceReadBindingSource,
} from './PiDurableWorkspaceTools';
import { createLocalWorkspaceEditTool, createLocalWorkspaceWriteTool } from './PiDurableWorkspaceWriteTool';
import { createPiWorkerSpecificationTools, createWorkspaceSpecificationCheck, type PiWorkerSpecificationOptions } from './PiWorkerSpecificationTools';
import { runExecutionScopeKey, type RunProjectionScope } from './RunProjectionIdentity';
import type { RunProjectionOutbox } from './RunProjectionOutbox';

export const sdkVersion = sdk.version;
export const deviceInterfaceVersion = PI_DURABLE_DEVICE_INTERFACE_VERSION;

/**
 * The Gateway owns the model request attempt budget: its transport already
 * classifies and schedules retries. Letting the Harness schedule more attempts
 * would spend that budget again per durable generation, so this installed
 * writer only disables `settings.retry`; checkpoint resume, `restartLimit`,
 * compaction and the other Harness defaults stay in force.
 */
const INSTALLED_HARNESS_SETTINGS: HarnessSettings = {
  retry: { ...DEFAULT_RETRY_POLICY, enabled: false, maxRetries: 0 },
};

type DurableDeviceOptions = Omit<OpenLocalPiDeviceOptions, 'gateway'> & {
  models: Models;
  defaultModel: { provider: string; modelId: string };
  logger: NonNullable<LocalPiRunDeviceOptions['logger']>;
  tryAcquireWriter: NonNullable<PiDurableHarnessHostOptions['tryAcquireWriter']>;
  /** Called only after the device has acquired the writer lock. */
  openRunStorage(file: string): { database: SqliteDatabase; outbox: RunProjectionOutbox };
};

/**
 * The exact accepted Run behind one workspace tool call, read from the same
 * durable dispatch rows the approval gate uses. One instance serves both the
 * read and the list tool, so they share the identity rules. The lookup is
 * deliberately lazy: the dispatch store is bound only after the writer lock is
 * held, while the tools are installed with the Harness.
 */
function workspaceReadBinding(
  scope: RunProjectionScope,
  current: () => LocalRunDispatchStore | undefined,
): LocalWorkspaceReadBindingSource {
  return {
    listCandidates: conversationId => current()?.approvalCandidates(conversationId) ?? [],
    acceptedRun(runId) {
      const dispatch = current();
      if (!dispatch) return undefined;
      const accepted = dispatch.findProjection(runId, scope);
      if (!accepted) return undefined;
      return {
        receipt: accepted.receipt,
        workspace: accepted.seed.workspace,
        runner: accepted.seed.runner,
        task: accepted.seed.task,
        specification: accepted.seed.specification,
        submission: dispatch.confirmedSubmission(accepted.receipt),
      };
    },
  };
}

/** Open the installed Pi writer for one already verified device, owner and Pod. */
export async function openPiDurableDevice(options: DurableDeviceOptions): Promise<{
  sdkVersion: string;
  device: LocalPiRunDevice;
  close(): Promise<void>;
} | undefined> {
  const { scope, pod, models, defaultModel } = options;
  const root = normalizeVerifiedPodRoot(scope.podIri);
  // The configured owner transport authenticates every request from the
  // re-resolved local device context. Without it the read tool stays installed
  // but refuses every call: it never falls back to a caller token or to
  // reading Pod data through the store's private session.
  const podRequest = options.podAccess ? createServerSolidFsPodRequest({ podAccess: options.podAccess }) : undefined;
  const authorizedContext = async (signal: AbortSignal) => {
    const context = await options.resolvePodContext(signal);
    signal.throwIfAborted();
    if (!context) return undefined;
    const auth = solidAuthFromContext(context);
    // Only this device's owner can read this device's Run workspace, and only
    // through the Pod root that local execution was verified against.
    if (!auth || auth.webId !== scope.webId || !auth.authorizedPodUrl) return undefined;
    let authorizedRoot: string;
    try {
      authorizedRoot = normalizeVerifiedPodRoot(auth.authorizedPodUrl);
    } catch {
      // A malformed binding is not this device's verified Pod: fail closed
      // instead of reading through a spelling that only looks authorized.
      return undefined;
    }
    if (authorizedRoot !== root) return undefined;
    return context;
  };
  const authorize = async (signal: AbortSignal): Promise<LocalWorkspaceReadAuthority | undefined> => {
    if (!podRequest) return undefined;
    const context = await authorizedContext(signal);
    if (!context) return undefined;
    return {
      root,
      fetch: (input, init) => podRequest(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
        init ?? {},
        context,
      ),
    };
  };
  const workspaceBinding = workspaceReadBinding(scope, () => dispatch);
  const workerSpecification: PiWorkerSpecificationOptions = {
    scope, binding: workspaceBinding,
    async sync(input, signal) {
      const context = await authorizedContext(signal);
      if (!context || !dispatch || !pod.syncWorkerSpecification) throw new Error('Worker specification access is unavailable');
      // Pi submission and the projection outbox run independently. The first
      // tool must publish its accepted Run before the specification CAS can
      // read it. Never recreate a previously confirmed Run from a failed read.
      if (!dispatch.isProjectionInitialized(input.runId, input.attemptId)) {
        if (!pod.initializeAcceptedRun) throw new Error('Worker Run publication is unavailable');
        await pod.initializeAcceptedRun(dispatch, input.runId, scope, context);
        signal.throwIfAborted();
      }
      return pod.syncWorkerSpecification(context, input, signal);
    },
  };
  const checkSpecification = createWorkspaceSpecificationCheck(workerSpecification);
  const scopeKey = createHash('sha256').update(runExecutionScopeKey(scope)).digest('hex');
  const storageDir = path.join(options.storageRoot, scopeKey);
  await mkdir(storageDir, { recursive: true, mode: 0o700 });
  let db: SqliteDatabase | undefined;
  let dispatch: LocalRunDispatchStore | undefined;
  try {
    const opened = await PiDurableHarnessHost.open({
      storageDir, models, tryAcquireWriter: options.tryAcquireWriter, registry: createRegistry(), settings: INSTALLED_HARNESS_SETTINGS,
      tools: [
        createLocalPiApprovalTool({ binding: {
          listCandidates: id => dispatch?.approvalCandidates(id) ?? [],
        } }),
        ...createLocalPiWorkerMessageTools({
          listCandidates: id => (dispatch?.approvalCandidates(id) ?? []).filter(candidate =>
            Boolean(dispatch?.findProjection(candidate.runId, scope)?.seed.task)),
        }, () => dispatch),
        ...createPiWorkerSpecificationTools(workerSpecification),
        createLocalWorkspaceReadTool({ scope, binding: workspaceBinding, authorize }),
        createLocalWorkspaceListTool({ scope, binding: workspaceBinding, authorize }),
        // Complete and targeted changes share the same approved conditional
        // write and recovery path.
        createLocalWorkspaceWriteTool({ scope, binding: workspaceBinding, authorize, checkSpecification }),
        createLocalWorkspaceEditTool({ scope, binding: workspaceBinding, authorize, checkSpecification }),
      ],
      localRunDevice: () => {
        const { database, outbox } = options.openRunStorage(path.join(storageDir, 'device.sqlite'));
        db = database;
        const runs = new LocalRunDispatchStore(database, scope);
        dispatch = runs;
        return {
          dispatch: runs, outbox, logger: options.logger,
          async configureConversation(conversation) {
            const agent = await conversation.agent(BACKGROUND_CONTEXT);
            if (!agent.model) {
              await conversation.configure({ model: defaultModel }, BACKGROUND_CONTEXT);
            }
          },
          async syncNextProjection(signal) {
            const context = await options.resolvePodContext(signal);
            signal.throwIfAborted();
            if (!context) throw new Error('Local execution is awaiting authorized Pod access');
            return pod.syncNextLocalRunProjection(outbox, runs, scope, context);
          },
          async resolveApprovals({ runId, attemptId }, signal) {
            const context = await options.resolvePodContext(signal);
            signal.throwIfAborted();
            return context ? pod.createRunApprovalSource({ runId, scope: { ...scope, attemptId } }, context) : undefined;
          },
          async resolveCancellation({ runId, attemptId }, signal) {
            const context = await options.resolvePodContext(signal);
            signal.throwIfAborted();
            return context && pod.isProjectedRunCancellationRequested(runId, { ...scope, attemptId }, context, signal);
          },
        };
      },
    }, BACKGROUND_CONTEXT);
    if (!opened.localRuns) {
      await opened.host.close();
      return undefined;
    }
    let closing: Promise<void> | undefined;
    return {
      sdkVersion,
      device: opened.localRuns,
      close: () => closing ??= opened.host.close().finally(() => db?.close()),
    };
  } catch (error) {
    db?.close();
    throw error;
  }
}
