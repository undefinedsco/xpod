import { randomBytes, createHash } from 'node:crypto';
import { accessSync, constants, existsSync, readFileSync, writeFileSync, renameSync, chmodSync, mkdirSync, rmSync } from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { getLoggerFor, setGlobalLoggerFactory } from 'global-logger-factory';
import {
  DEFAULT_HOST_SESSION_SYNC_INTERVAL_MS,
  getClientCredentials,
  loadCredentials,
  normalizeBaseUrl,
  resolvePodRootFromWebId,
  runHostSessionContinueWorkerLoop,
  runHostSessionSyncLoop,
  type HostHarnessScannerRegistry,
  type HostSessionSyncCycleResult,
} from '@undefineds.co/xpod-client';
import { ConfigurableLoggerFactory } from '../logging/ConfigurableLoggerFactory';
import { resolveLogFilePattern } from '../logging/log-file';
import { loadOrGenerateDeviceId } from '../provision/device-id';
import { loadRuntimeIdentity } from '../provision/local-identity';
import { AesInvocationTokenCodec } from '../api/ai-gateway/auth/InvocationTokenCodec';
import { AiConnectionsInvocationKeyIssuer } from '../api/ai-gateway/auth/AiConnectionsInvocationKeyIssuer';
import { OwnerPodAccess, type TaskCredentialSource } from '../api/ai-gateway/pod/OwnerPodAccess';
import { normalizeVerifiedPodRoot, type PodBaseUrlResolver } from '../api/ai-gateway/pod/PodBaseUrlResolver';
import { SolidSessionFactory } from '../api/auth/SolidSessionFactory';
import { PodChatKitStore } from '../api/chatkit/pod-store';
import type { StoreContext } from '../api/chatkit/store';
import { loadApprovedNativeAcpReview } from '../api/runs/ApprovedNativeAcpReview';
import { createReviewedAcpInstallation, nativeAcpRuntimeRoot, type ReviewedAcpInstallationOptions } from '../api/runs/createReviewedAcpInstallation';
import { InlineRunExecutionBackend } from '../api/runs/InlineRunExecutionBackend';
import { InstalledAcpDevices, nativeAcpDeviceStorageRoot, type LocalAcpInstallation } from '../api/runs/InstalledAcpDevices';
import { InstalledPiDevices } from '../api/runs/InstalledPiDevices';
import { InstalledTaskDevices } from '../api/runs/InstalledTaskDevices';
import { openManagedRunPodAuthority, type ManagedRunPodBinding } from '../api/runs/ManagedRunPodBindings';
import { createRunDevicePairingReconciler, registeredRunDeviceOrigin } from '../api/runs/RunDevicePairing';
import type { RunProjectionScope } from '../api/runs/RunProjectionOutbox';
import { InngestTaskScheduler } from '../api/tasks/InngestTaskScheduler';
import type { TaskEventReference } from '../api/tasks/LocalTaskEventStore';
import { TaskAuthBindingService } from '../api/tasks/TaskAuthBinding';
import { TASK_CREDENTIAL_REF_PREFIX } from '../api/tasks/TaskCredentialStore';
import { TaskService } from '../api/tasks/TaskService';

export const HEADLESS_RUNNER_ACP_CLIS = ['agy', 'claude', 'codex', 'codebuddy', 'dsh'] as const;
export type HeadlessRunnerAcpCli = typeof HEADLESS_RUNNER_ACP_CLIS[number];

export const HEADLESS_RUNNER_STATUS_FILENAME = 'runner.json';
const DEFAULT_POLL_INTERVAL_MS = 15_000;
const RUNNER_CREDENTIAL_VERSION = 1;
const CLI_BEARER_TOKEN_EXPIRY_SKEW_MS = 30_000;
const CLI_BEARER_DEFAULT_LIFETIME_SECONDS = 300;
const HOST_SESSION_WARN_THROTTLE_MS = 60_000;

export interface HeadlessRunnerHarnessReport {
  id: 'pi' | HeadlessRunnerAcpCli;
  runner: string;
  kind: 'builtin' | 'acp';
  detected: boolean;
  executable?: string;
  probed: boolean;
}

export interface HeadlessRunnerStatusSnapshot {
  mode: 'runner';
  active: boolean;
  pid: number;
  deviceId: string;
  dataDir: string;
  cloudUrl?: string;
  startedAt: string;
  updatedAt: string;
  cssStarted: false;
  localPodStorage: false;
  listenPort?: number;
  pairingActive: boolean;
  lastPairingSyncAt?: string;
  lastPairingError?: string;
  harnesses: HeadlessRunnerHarnessReport[];
}

export interface HeadlessRunnerOptions {
  /** Remote Cloud / Xpod Pod gateway URL (e.g. https://id.undefineds.cn). */
  cloudUrl?: string;
  /** Runner-only state directory (default: ~/.xpod/runner). Holds NO CSS / Quadstore / local Pod data. */
  dataDir?: string;
  /** Explicit deviceId override (defaults to XPOD_NODE_ID or <dataDir>/.device-id). */
  deviceId?: string;
  /** Device node token for Cloud pairing reconciliation (defaults to XPOD_NODE_TOKEN or persisted local setup state). */
  nodeToken?: string;
  /** Optional registered public HTTPS origin of this runner for pairing reconciliation. */
  publicUrl?: string;
  /** Optional loopback-only HTTP status/health port (never defaults to 3000; omitted binds no TCP port). */
  port?: number;
  /** Optional pre-reviewed ACP installation override (for embeddings and tests). */
  reviewedAcpInstallation?: Omit<ReviewedAcpInstallationOptions, 'storageRoot'>;
  /** Optional task credential source override for Pi/ACP execution against remote Pods. */
  taskCredentials?: Pick<TaskCredentialSource, 'activeFor' | 'forRef'>;
  /** Optional additional Pod resolver merged ahead of managedRunPodAuthority. */
  localPodResolver?: PodBaseUrlResolver;
  /** Optional OwnerPodAccess override. */
  ownerPodAccess?: OwnerPodAccess;
  /** Optional fetch implementation (for tests). */
  fetch?: typeof fetch;
  /** Background poll interval in ms (default: 15_000; 0 disables automatic timer). */
  pollIntervalMs?: number;
  /** Scan and sync local host harness sessions to the remote Pod by default (default: true). */
  syncHostSessions?: boolean;
  /** Host session sync scan interval in ms (default: 30_000). */
  hostSessionSyncIntervalMs?: number;
  /** Optional scanner registry override for host session sync (for tests). */
  hostSessionRegistry?: HostHarnessScannerRegistry;
  /** Optional homeDir override for host session scanning (for tests). */
  hostSessionHomeDir?: string;
  /** Optional PATH override for local CLI harness detection (for tests). */
  probePath?: string;
  /** Optional log callback for CLI foreground output. */
  onLog?: (message: string) => void;
  /** Initialize global logger when running standalone (default: true). */
  initializeLogger?: boolean;
}

export interface HeadlessRunnerHandle {
  readonly mode: 'runner';
  readonly deviceId: string;
  readonly dataDir: string;
  readonly cloudUrl?: string;
  readonly listenPort?: number;
  readonly authority: Awaited<ReturnType<typeof openManagedRunPodAuthority>>;
  readonly taskStore?: PodChatKitStore;
  readonly pi?: InstalledPiDevices;
  readonly acp?: InstalledAcpDevices;
  readonly taskDevices: InstalledTaskDevices;
  readonly scheduler: InngestTaskScheduler<StoreContext>;
  status(): HeadlessRunnerStatusSnapshot;
  pollNow(): Promise<void>;
  stop(): Promise<void>;
}

export function defaultHeadlessRunnerDataDir(): string {
  return path.join(os.homedir(), '.xpod', 'runner');
}

/**
 * Probe local ACP CLIs on PATH without executing them or reading any secrets.
 * Always includes the built-in `pi:pi` runner declaration.
 */
export function probeLocalRunnerHarnesses(
  pathEnv: string | undefined = process.env.PATH,
  probedAcpIds: ReadonlySet<string> = new Set(),
  piAvailable = false,
): HeadlessRunnerHarnessReport[] {
  const dirs = (pathEnv ?? '').split(path.delimiter).filter(dir => path.isAbsolute(dir));
  const findExecutable = (name: string): string | undefined => {
    for (const dir of dirs) {
      const candidate = path.join(dir, name);
      try {
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        // continue scanning PATH
      }
    }
    return undefined;
  };
  return [
    { id: 'pi', runner: 'pi:pi', kind: 'builtin', detected: true, probed: piAvailable },
    ...HEADLESS_RUNNER_ACP_CLIS.map((id): HeadlessRunnerHarnessReport => {
      const executable = findExecutable(id);
      return {
        id,
        runner: `acp:${id}`,
        kind: 'acp',
        detected: Boolean(executable),
        ...(executable ? { executable } : {}),
        probed: probedAcpIds.has(id),
      };
    }),
  ];
}

function validateCloudUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error(`Invalid --cloud URL: ${raw}`);
  }
  const isLoopback = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !isLoopback) {
    throw new Error('Headless runner --cloud URL must use https:// (or loopback http:// for local tests)');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('Headless runner --cloud URL must not include credentials, query parameters, or fragments');
  }
  return url.origin;
}

function writeStatusSnapshot(dataDir: string, snapshot: HeadlessRunnerStatusSnapshot): void {
  const target = path.join(dataDir, HEADLESS_RUNNER_STATUS_FILENAME);
  const temporary = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const payload = JSON.stringify(snapshot, null, 2) + '\n';
  try {
    writeFileSync(temporary, payload, { mode: 0o600 });
    renameSync(temporary, target);
    chmodSync(target, 0o600);
  } catch {
    try { rmSync(temporary, { force: true }); } catch { /* ignore */ }
  }
}

function runnerLoginCredentialRef(issuer: string, webId: string): string {
  return TASK_CREDENTIAL_REF_PREFIX + createHash('sha256').update(`${issuer}\0${webId}`).digest('hex').slice(0, 32);
}

/**
 * Reuse an existing `xpod auth login` client-credentials entry when the caller
 * did not supply an explicit TaskCredentialSource. Secrets are read on demand
 * and never persisted into the runner state directory or status snapshot.
 */
function createCliLoginCredentialSource(cloudOrigin?: string): {
  issuer: string;
  podIri?: string;
  source: Pick<TaskCredentialSource, 'activeFor' | 'forRef'>;
} | undefined {
  let initial: ReturnType<typeof loadCredentials>;
  try {
    initial = loadCredentials();
  } catch {
    return undefined;
  }
  if (!initial || !getClientCredentials(initial)) return undefined;
  const issuer = normalizeBaseUrl(initial.url);
  if (cloudOrigin) {
    try {
      if (new URL(issuer).origin !== new URL(cloudOrigin).origin) return undefined;
    } catch {
      return undefined;
    }
  }
  const expectedWebId = initial.webId;
  const expectedRef = runnerLoginCredentialRef(issuer, expectedWebId);
  const lease = (webId: string) => {
    if (webId !== expectedWebId) return undefined;
    const current = loadCredentials();
    if (!current || current.webId !== expectedWebId || normalizeBaseUrl(current.url) !== issuer) return undefined;
    const creds = getClientCredentials(current);
    return creds ? { ...creds, credentialRef: expectedRef, version: RUNNER_CREDENTIAL_VERSION } : undefined;
  };
  return {
    issuer,
    podIri: safeResolveCliPodIri(initial.podUrl, initial.webId),
    source: {
      activeFor: async ownerWebId => lease(ownerWebId),
      forRef: async ({ credentialRef, ownerWebId, version }) =>
        credentialRef === expectedRef && (version === undefined || version === RUNNER_CREDENTIAL_VERSION)
          ? lease(ownerWebId)
          : undefined,
    },
  };
}

function safeUrlOrigin(raw: string | undefined): string | undefined {
  if (!raw?.trim()) return undefined;
  try {
    return new URL(raw.trim()).origin;
  } catch {
    return undefined;
  }
}

function safeNormalizePodRoot(value: string): string | undefined {
  try {
    return normalizeVerifiedPodRoot(value);
  } catch {
    return undefined;
  }
}

function safeResolveCliPodIri(podUrl: string | undefined, webId: string): string | undefined {
  if (podUrl) {
    const normalized = safeNormalizePodRoot(podUrl);
    if (normalized) return normalized;
  }
  try {
    return safeNormalizePodRoot(resolvePodRootFromWebId(webId));
  } catch {
    return undefined;
  }
}

function sanitizeErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw
    .replace(/Bearer\s+\S+/giu, 'Bearer [redacted]')
    .replace(/Basic\s+\S+/giu, 'Basic [redacted]')
    .replace(/XpodNode\s+\S+/giu, 'XpodNode [redacted]')
    .replace(/\bsk-[A-Za-z0-9._~+/=-]{8,}/gu, 'sk-[redacted]')
    .replace(/(clientSecret|client_secret|nodeToken|apiKey|authorization|access_token|refresh_token)\s*[:=]\s*\S+/giu, '$1=[redacted]')
    .slice(0, 240);
}

/**
 * Exchange CLI client credentials for a plain Bearer access token (without a
 * DPoP header) so host-session sync and continuation endpoints can verify the
 * token and forward caller Bearer authority to the user's Pod.
 */
function createCliBearerTokenProvider(
  issuer: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): (credential: { clientId: string; clientSecret: string }) => Promise<string> {
  const tokenEndpoint = new URL('.oidc/token', issuer.endsWith('/') ? issuer : `${issuer}/`).href;
  let cached: { key: string; accessToken: string; expiresAt: number } | undefined;
  let pending: { key: string; promise: Promise<string> } | undefined;

  return async (credential) => {
    const secretFingerprint = createHash('sha256').update(credential.clientSecret).digest('hex');
    const key = `${tokenEndpoint}\0${credential.clientId}\0${secretFingerprint}`;
    if (cached && cached.key === key && cached.expiresAt > Date.now() + CLI_BEARER_TOKEN_EXPIRY_SKEW_MS) {
      return cached.accessToken;
    }
    if (pending && pending.key === key) {
      return pending.promise;
    }

    const requestPromise = (async () => {
      const response = await fetchImpl(tokenEndpoint, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: `Basic ${Buffer.from(`${credential.clientId}:${credential.clientSecret}`, 'utf8').toString('base64')}`,
        },
        body: new URLSearchParams({
          grant_type: 'client_credentials',
          scope: 'webid',
        }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      });
      if (!response.ok) {
        throw new Error(`CLI token exchange failed: HTTP ${response.status}`);
      }
      const raw = await response.json().catch(() => undefined) as {
        access_token?: unknown;
        expires_in?: unknown;
      } | undefined;
      if (typeof raw?.access_token !== 'string' || !raw.access_token.trim()) {
        throw new Error('CLI token exchange returned no access token');
      }
      const expiresInSeconds = typeof raw.expires_in === 'number' && Number.isFinite(raw.expires_in) && raw.expires_in > 0
        ? raw.expires_in
        : CLI_BEARER_DEFAULT_LIFETIME_SECONDS;
      const accessToken = raw.access_token.trim();
      cached = {
        key,
        accessToken,
        expiresAt: Date.now() + expiresInSeconds * 1000,
      };
      return accessToken;
    })().finally(() => {
      if (pending?.promise === requestPromise) {
        pending = undefined;
      }
    });

    pending = { key, promise: requestPromise };
    return requestPromise;
  };
}

function createThrottledWarnLogger(
  logger: ReturnType<typeof getLoggerFor>,
  windowMs = HOST_SESSION_WARN_THROTTLE_MS,
  now: () => number = Date.now,
): {
  warn: (channel: string, rawMessage: unknown) => void;
  reset: (channel: string) => void;
} {
  const state = new Map<string, { lastMessage: string; lastLoggedAt: number; suppressed: number }>();
  return {
    warn(channel: string, rawMessage: unknown) {
      const message = sanitizeErrorMessage(rawMessage);
      const currentTime = now();
      const prev = state.get(channel);
      if (prev && prev.lastMessage === message && currentTime - prev.lastLoggedAt < windowMs) {
        prev.suppressed += 1;
        logger.debug(message);
        return;
      }
      const suffix = prev && prev.suppressed > 0
        ? ` (suppressed ${prev.suppressed} repeated warnings)`
        : '';
      state.set(channel, {
        lastMessage: message,
        lastLoggedAt: currentTime,
        suppressed: 0,
      });
      logger.warn(`${message}${suffix}`);
    },
    reset(channel: string) {
      state.delete(channel);
    },
  };
}

function v1Endpoint(origin: string): string {
  return new URL('/v1', origin.endsWith('/') ? origin : `${origin}/`).toString().replace(/\/$/u, '');
}

/**
 * Boot a decoupled headless AI runner process with ZERO local CSS, ZERO
 * Quadstore, ZERO RDF Index, and ZERO local Pod storage.
 *
 * All task/run state lives in the remote Cloud/Xpod Pod reached through
 * `managedRunPodAuthority` + `PodChatKitStore`. The local `dataDir` holds only
 * `.device-id`, `runner.json`, pairing binding cache, and executor lock/outbox
 * state.
 */
export async function startHeadlessRunner(options: HeadlessRunnerOptions = {}): Promise<HeadlessRunnerHandle> {
  if (options.initializeLogger !== false) {
    setGlobalLoggerFactory(new ConfigurableLoggerFactory(process.env.CSS_LOGGING_LEVEL || 'info', {
      fileName: resolveLogFilePattern(),
      showLocation: true,
    }));
  }
  const logger = getLoggerFor('HeadlessRunner');
  const dataDir = path.resolve(options.dataDir ?? process.env.XPOD_RUNNER_DATA_DIR ?? defaultHeadlessRunnerDataDir());
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  chmodSync(dataDir, 0o700);

  const identity = loadRuntimeIdentity(process.env, 'local', dataDir);
  const deviceId = loadOrGenerateDeviceId(options.deviceId ?? process.env.XPOD_NODE_ID ?? identity.nodeId, dataDir);
  if (!deviceId) {
    throw new Error('Could not resolve a stable runner deviceId');
  }

  const rawCloud = options.cloudUrl ?? process.env.XPOD_CLOUD_URL ?? process.env.XPOD_CLOUD_API_ENDPOINT ?? identity.localSetupState?.cloudApiUrl;
  const cloudUrl = rawCloud?.trim() ? validateCloudUrl(rawCloud) : undefined;
  const nodeToken = options.nodeToken ?? identity.nodeToken;
  const publicUrl = options.publicUrl ?? identity.publicUrl;
  const fetchImpl = options.fetch ?? fetch;
  const nodeTokenFromLocalSetup = !options.nodeToken && !process.env.XPOD_NODE_TOKEN && Boolean(identity.localSetupState?.nodeToken);
  const localSetupCloudOrigin = safeUrlOrigin(identity.localSetupState?.cloudApiUrl);
  const nodeTokenMatchesCloud = !nodeTokenFromLocalSetup
    || !localSetupCloudOrigin
    || (cloudUrl !== undefined && localSetupCloudOrigin === cloudUrl);

  const registeredOrigin = publicUrl ? registeredRunDeviceOrigin(publicUrl) : undefined;
  // Pure pull-only runners without a public HTTPS origin still need a strict,
  // deterministic authority namespace so bindings never cross devices/clouds.
  const authorityOrigin = registeredOrigin ?? `headless-runner://${encodeURIComponent(deviceId)}`;
  const authorityCloud = cloudUrl ?? 'headless-runner://unconfigured';

  const cliLogin = options.taskCredentials ? undefined : createCliLoginCredentialSource(cloudUrl);
  const taskCredentials = options.taskCredentials ?? cliLogin?.source;
  const podResolver: PodBaseUrlResolver = options.localPodResolver ?? (async () => undefined);

  const authority = await openManagedRunPodAuthority({
    storageRoot: dataDir,
    deviceId,
    cloudApiEndpoint: authorityCloud,
    origin: authorityOrigin,
    local: podResolver,
  });

  const controller = new AbortController();
  let localAcpInstallation: LocalAcpInstallation | undefined;
  let piDevices: InstalledPiDevices | undefined;
  let acpDevices: InstalledAcpDevices | undefined;
  let taskStore: PodChatKitStore | undefined;
  let statusServer: http.Server | undefined;
  let listenPort: number | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let inFlightPoll: Promise<void> | undefined;
  let continueWorkerPromise: Promise<unknown> | undefined;
  let syncLoopPromise: Promise<unknown> | undefined;
  let stopPromise: Promise<void> | undefined;

  const startedAt = new Date().toISOString();
  let active = true;
  let lastPairingSyncAt: string | undefined;
  let lastPairingError: string | undefined;

  const runBackend = new InlineRunExecutionBackend({
    durableDelivery: false,
    executeInline: true,
  });

  const issuer = cloudUrl ?? cliLogin?.issuer;
  let solidSessions: SolidSessionFactory | undefined;
  if (issuer && taskCredentials) {
    solidSessions = new SolidSessionFactory({
      tokenEndpoint: new URL('.oidc/token', issuer).href,
      publicBaseUrl: issuer,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
    const ownerPodAccess = options.ownerPodAccess ?? new OwnerPodAccess({
      sessions: solidSessions,
      taskCredentials,
    });
    taskStore = new PodChatKitStore({
      podAccess: ownerPodAccess,
      podBaseUrlResolver: authority.resolveKnown,
      deployment: 'local',
    });

    // Open reviewed native ACP installation (if provided or present on disk).
    try {
      const review = options.reviewedAcpInstallation ?? await loadApprovedNativeAcpReview({
        storageRoot: dataDir,
        deviceId,
        resolvePod: authority.resolveKnown,
        taskCredentials,
      });
      if (review) {
        localAcpInstallation = await createReviewedAcpInstallation({
          ...review,
          storageRoot: nativeAcpRuntimeRoot(dataDir),
        });
      }
    } catch (error) {
      logger.warn(`Headless runner could not open reviewed ACP installation: ${sanitizeErrorMessage(error)}`);
    }

    if (localAcpInstallation) {
      const bindings = new TaskAuthBindingService({
        repository: taskStore,
        podBaseUrlResolver: authority.resolveKnown,
        taskCredentials,
      });
      acpDevices = new InstalledAcpDevices({
        storageRoot: nativeAcpDeviceStorageRoot(dataDir),
        deviceId,
        installation: localAcpInstallation,
        pod: taskStore,
        resolvePod: authority.resolveAdmission,
        managedPairings: true,
        ownsRemoteTaskScope: authority.ownsRemoteScope,
        authorizeScheduledTask: async (task, context) => Boolean(
          task.authBinding && await bindings.resolveRunContext(task.authBinding.id, context),
        ),
      });
    }

    // Pi execution targets the remote Cloud gateway (no local Pod server!).
    const invocationKeys = new AiConnectionsInvocationKeyIssuer({
      codec: new AesInvocationTokenCodec({
        active: { kid: 'active', secret: randomBytes(32).toString('hex') },
      }),
      deployment: 'local',
      baseUrl: v1Endpoint(issuer),
      audience: new URL(issuer).origin,
      issuer: new URL(issuer).origin,
    });
    piDevices = new InstalledPiDevices({
      storageRoot: path.join(dataDir, 'pi-runs'),
      deviceId,
      pod: taskStore,
      resolvePod: authority.resolveAdmission,
      recoveryPod: authority.resolveKnown,
      managedPairings: true,
      ownsRemoteTaskScope: authority.ownsRemoteScope,
      // Intentionally omit localPodOrigin: a headless runner hosts NO local Pod.
      podAccess: ownerPodAccess,
      grants: taskCredentials,
      invocationKeys,
      gateway: {
        canonicalBaseUrl: v1Endpoint(issuer),
        runtimeBaseUrl: v1Endpoint(issuer),
        ...(options.fetch ? { fetch: options.fetch } : {}),
      },
    });
  }

  const taskDevices = new InstalledTaskDevices({ deviceId, pi: piDevices, acp: acpDevices });

  const taskService = taskStore
    ? new TaskService({
      store: taskStore,
      executionBackend: runBackend,
      bindExecutionDevice: taskDevices.bindTaskExecution,
      verifyTaskExecutionBinding: taskDevices.verifyTaskExecutionBinding,
      resolveScheduledDevice: taskDevices.resolveScheduledDevice.bind(taskDevices),
      listScheduledTasks: (listOptions, context) => taskDevices.managedTasks(taskStore!, listOptions, context),
      acceptsScheduledTask: (task, context) => taskDevices.acceptsManagedTask(task, context),
    })
    : new TaskService({
      store: {
        createTask: async () => { throw new Error('Headless runner is not connected to a remote Pod'); },
      } as unknown as PodChatKitStore,
    });

  const scheduler = new InngestTaskScheduler<StoreContext>({
    backend: runBackend,
    taskService,
    durableDelivery: false,
    executeInline: true,
    readStagedEvent: taskDevices.readStagedEvent.bind(taskDevices),
    managedTasks: taskStore ? {
      service: taskService,
      contexts: () => taskDevices.managedScheduleContexts(),
      identifyEvent: async (context, targetDeviceId) => {
        const scoped = await taskDevices.managedTaskContext(context, targetDeviceId);
        const auth = scoped?.auth as { type?: string; webId?: string; authorizedPodUrl?: string } | undefined;
        return auth?.type === 'solid' && auth.authorizedPodUrl
          ? { webId: auth.webId!, podIri: auth.authorizedPodUrl }
          : undefined;
      },
      resolveEvent: data => taskDevices.managedTaskContextFor(data),
    } : undefined,
  });

  const approvers: Array<(scope: RunProjectionScope, signal: AbortSignal) => Promise<boolean>> = [
    ...(acpDevices ? [(scope: RunProjectionScope, signal: AbortSignal) => acpDevices!.approvesRemotePairing(scope, signal)] : []),
    ...(piDevices ? [(scope: RunProjectionScope, signal: AbortSignal) => piDevices!.approvesRemotePairing(scope, signal)] : []),
  ];
  const verifyPairing = approvers.length > 0
    ? async (scope: RunProjectionScope, signal: AbortSignal): Promise<boolean> => {
      for (const approve of approvers) {
        if (await approve(scope, signal)) return true;
      }
      return false;
    }
    : undefined;

  const rawReconcilePairings = verifyPairing && nodeToken && nodeTokenMatchesCloud && cloudUrl && publicUrl
    ? createRunDevicePairingReconciler(
      { deviceId, nodeToken, cloudApiEndpoint: cloudUrl, publicUrl },
      verifyPairing,
      fetchImpl,
      (confirmed: readonly ManagedRunPodBinding[]) => {
        authority.update(confirmed);
      },
    )
    : undefined;
  const pairingActive = Boolean(rawReconcilePairings);

  const computeProbedAcpIds = (): Set<string> => {
    const probed = new Set<string>();
    const statuses = localAcpInstallation?.registry.taskExecutorStatuses?.() ?? [];
    for (const entry of statuses) {
      if (entry.probed && entry.runner.startsWith('acp:')) {
        probed.add(entry.runner.slice(4));
      }
    }
    return probed;
  };

  const buildSnapshot = (): HeadlessRunnerStatusSnapshot => ({
    mode: 'runner',
    active,
    pid: process.pid,
    deviceId,
    dataDir,
    ...(cloudUrl ? { cloudUrl } : {}),
    startedAt,
    updatedAt: new Date().toISOString(),
    cssStarted: false,
    localPodStorage: false,
    ...(listenPort !== undefined ? { listenPort } : {}),
    pairingActive,
    ...(lastPairingSyncAt ? { lastPairingSyncAt } : {}),
    ...(lastPairingError ? { lastPairingError } : {}),
    harnesses: probeLocalRunnerHarnesses(options.probePath, computeProbedAcpIds(), Boolean(piDevices)),
  });

  const persistStatus = () => {
    writeStatusSnapshot(dataDir, buildSnapshot());
  };

  const reconcilePairings = rawReconcilePairings
    ? async (signal: AbortSignal): Promise<void> => {
      try {
        await rawReconcilePairings(signal);
        lastPairingSyncAt = new Date().toISOString();
        lastPairingError = undefined;
      } catch (error) {
        lastPairingError = sanitizeErrorMessage(error);
        throw error;
      } finally {
        if (!controller.signal.aborted) {
          persistStatus();
        }
      }
    }
    : undefined;

  const replayEvent = (eventName: string, reference: TaskEventReference, context: StoreContext) =>
    scheduler.materializeEventTasks({ eventName, reference, context });

  const pollNow = async (): Promise<void> => {
    if (controller.signal.aborted) return;
    if (inFlightPoll) return inFlightPoll;
    inFlightPoll = (async () => {
      if (reconcilePairings) {
        await reconcilePairings(controller.signal).catch(error => {
          logger.debug(`Headless runner pairing sync pending: ${sanitizeErrorMessage(error)}`);
        });
      }
      if (!controller.signal.aborted && taskStore) {
        for await (const context of taskDevices.managedScheduleContexts()) {
          if (controller.signal.aborted) break;
          await taskService.materializeDueTasks(context).catch(error => {
            logger.debug(`Headless runner schedule pass skipped: ${sanitizeErrorMessage(error)}`);
          });
        }
      }
      if (!controller.signal.aborted) {
        persistStatus();
      }
    })().finally(() => {
      inFlightPoll = undefined;
    });
    return inFlightPoll;
  };

  try {
    // Optional loopback-only health/status endpoint (never starts CSS, never binds port 3000 by default).
    if (options.port !== undefined) {
      if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535) {
        throw new Error(`Invalid runner loopback port: ${options.port}`);
      }
      statusServer = http.createServer((req, res) => {
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
        if (req.method === 'GET' && (pathname === '/health' || pathname === '/status')) {
          const snapshot = buildSnapshot();
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.setHeader('Cache-Control', 'no-store');
          res.end(JSON.stringify(snapshot));
          return;
        }
        res.statusCode = 404;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'Not Found' }));
      });
      await new Promise<void>((resolve, reject) => {
        statusServer!.once('error', reject);
        statusServer!.listen(options.port, '127.0.0.1', () => {
          statusServer!.off('error', reject);
          resolve();
        });
      });
      const address = statusServer.address();
      if (address && typeof address !== 'string') {
        listenPort = address.port;
      }
    }

    piDevices?.start(acpDevices ? undefined : reconcilePairings, replayEvent);
    acpDevices?.start(replayEvent, reconcilePairings);

    if (cloudUrl && deviceId && (nodeToken || cliLogin)) {
      const useCliLoginForWorkers = Boolean(cliLogin && solidSessions) && !(pairingActive && nodeTokenMatchesCloud);
      const getCliBearerToken = useCliLoginForWorkers
        ? createCliBearerTokenProvider(cliLogin!.issuer, fetchImpl, controller.signal)
        : undefined;
      const workerGetAuthHeaders = useCliLoginForWorkers && getCliBearerToken
        ? async (): Promise<Record<string, string>> => {
          const current = loadCredentials();
          const currentOrigin = current ? safeUrlOrigin(current.url) : undefined;
          const creds = current && currentOrigin === cloudUrl
            ? getClientCredentials(current)
            : undefined;
          if (!creds) {
            throw new Error('CLI credentials unavailable for host session worker');
          }
          const accessToken = await getCliBearerToken(creds);
          const podIri = current
            ? safeResolveCliPodIri(current.podUrl, current.webId) ?? cliLogin!.podIri
            : cliLogin!.podIri;
          return {
            Authorization: `Bearer ${accessToken}`,
            ...(podIri ? { 'X-Xpod-Pod-Url': podIri } : {}),
          };
        }
        : undefined;
      const workerAuth = !workerGetAuthHeaders && nodeToken
        ? { type: 'node' as const, nodeToken }
        : undefined;
      if (workerAuth || workerGetAuthHeaders) {
        const hostSessionWarn = createThrottledWarnLogger(logger);
        continueWorkerPromise = runHostSessionContinueWorkerLoop({
          gatewayUrl: cloudUrl,
          deviceId,
          ...(workerAuth ? { auth: workerAuth } : {}),
          ...(workerGetAuthHeaders ? { getAuthHeaders: workerGetAuthHeaders } : {}),
          signal: controller.signal,
          fetchImpl,
          onLog: (msg) => hostSessionWarn.warn('continue-worker', msg),
        }).catch((error) => {
          if (!controller.signal.aborted) {
            hostSessionWarn.warn(
              'continue-worker',
              `Headless runner host session worker stopped: ${sanitizeErrorMessage(error)}`,
            );
          }
        });

        if (options.syncHostSessions !== false) {
          let loggedInitialSyncSuccess = false;
          syncLoopPromise = runHostSessionSyncLoop({
            gatewayUrl: cloudUrl,
            deviceId,
            ...(workerAuth ? { auth: workerAuth } : {}),
            ...(workerGetAuthHeaders ? { getAuthHeaders: workerGetAuthHeaders } : {}),
            ...(options.hostSessionRegistry ? { registry: options.hostSessionRegistry } : {}),
            ...(options.hostSessionHomeDir ? { homeDir: options.hostSessionHomeDir } : {}),
            intervalMs: options.hostSessionSyncIntervalMs ?? DEFAULT_HOST_SESSION_SYNC_INTERVAL_MS,
            signal: controller.signal,
            fetchImpl,
            onLog: (msg) => hostSessionWarn.warn('sync', msg),
            onCycle: (cycle: HostSessionSyncCycleResult) => {
              if (cycle.error || cycle.unsupported404) {
                return;
              }
              hostSessionWarn.reset('sync');
              if (!loggedInitialSyncSuccess || cycle.uploaded > 0) {
                loggedInitialSyncSuccess = true;
                logger.info(
                  `Headless runner host session sync complete (scanned=${cycle.scanned}, uploaded=${cycle.uploaded}, skipped=${cycle.skippedUnchanged})`,
                );
              }
            },
          }).catch((error) => {
            if (!controller.signal.aborted) {
              hostSessionWarn.warn(
                'sync',
                `Headless runner host session sync stopped: ${sanitizeErrorMessage(error)}`,
              );
            }
          });
        }
      }
    }

    const intervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    if (intervalMs > 0) {
      pollTimer = setInterval(() => {
        void pollNow();
      }, intervalMs);
      pollTimer.unref?.();
    }

    persistStatus();
    const message = `Headless runner active (deviceId=${deviceId}, cloud=${cloudUrl ?? 'unconfigured'}, css=disabled, localPod=disabled)`;
    logger.info(message);
    options.onLog?.(message);
  } catch (error) {
    active = false;
    controller.abort();
    if (pollTimer) clearInterval(pollTimer);
    if (statusServer) {
      statusServer.closeAllConnections?.();
      await new Promise<void>(resolve => statusServer!.close(() => resolve()));
    }
    await Promise.allSettled([
      syncLoopPromise,
      continueWorkerPromise,
      acpDevices?.close(),
      piDevices?.close(),
      runBackend.close(),
      localAcpInstallation?.close?.(),
    ]);
    await authority.close().catch(() => undefined);
    throw error;
  }

  const stop = async (): Promise<void> => {
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      active = false;
      controller.abort();
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = undefined;
      }
      if (inFlightPoll) {
        await inFlightPoll.catch(() => undefined);
      }
      if (syncLoopPromise) {
        await syncLoopPromise.catch(() => undefined);
        syncLoopPromise = undefined;
      }
      if (continueWorkerPromise) {
        await continueWorkerPromise.catch(() => undefined);
        continueWorkerPromise = undefined;
      }
      if (statusServer) {
        const srv = statusServer;
        statusServer = undefined;
        srv.closeAllConnections?.();
        await new Promise<void>(resolve => srv.close(() => resolve()));
      }
      await Promise.allSettled([
        acpDevices?.close(),
        piDevices?.close(),
        runBackend.close(),
      ]);
      // InstalledAcpDevices.close() closes localAcpInstallation when present;
      // close it here only if acpDevices was never constructed.
      if (!acpDevices) {
        await localAcpInstallation?.close?.();
      }
      try {
        await authority.close();
      } finally {
        writeStatusSnapshot(dataDir, buildSnapshot());
      }
      logger.info(`Headless runner stopped (deviceId=${deviceId})`);
    })();
    return stopPromise;
  };

  return {
    mode: 'runner',
    deviceId,
    dataDir,
    cloudUrl,
    listenPort,
    authority,
    taskStore,
    pi: piDevices,
    acp: acpDevices,
    taskDevices,
    scheduler,
    status: buildSnapshot,
    pollNow,
    stop,
  };
}

/** Read the persisted runner status snapshot without modifying disk. */
export function readHeadlessRunnerStatusFile(dataDir: string): HeadlessRunnerStatusSnapshot | undefined {
  const file = path.join(path.resolve(dataDir), HEADLESS_RUNNER_STATUS_FILENAME);
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as HeadlessRunnerStatusSnapshot;
  } catch {
    return undefined;
  }
}
