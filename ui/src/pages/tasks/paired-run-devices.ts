import { isMatchingTaskRunReceipt, type PendingTaskRunInvocation, type TaskRun, type TaskRunInvocation, type TaskSummary } from '@undefineds.co/tasks';
import type { ApprovedRunDevice, RunDevicePairing } from './device-run-outbox';

export const RUN_DEVICE_PAIRINGS_PATH = '/v1/runs/device-pairings';
export const PENDING_RUN_PROJECTION_PATH = '/v1/runs/pending';
/** The only device-bound Run route a pinned POST may use. */
export const BOUND_TASK_RUN_PATH = '/api/tasks/run';

export const ASSIGNED_DEVICE_UNREACHABLE = '暂时无法连接任务绑定的执行设备，请稍后重试。';

/** The exact six-field, bodyless manual occurrence persisted for one pending Run. */
export interface ManualRunPendingMetadata {
  kind: 'scheduled-task';
  schedule: 'manual';
  taskId: string;
  targetDeviceId: string;
  invocationId: string;
  scheduledFor: number;
}

/**
 * The saved manual envelope. It carries no prompt, projection, body, capability
 * or receiver receipt: both the origin and the device derive the Run identity
 * from these six fields, so an unchanged retry is the same occurrence.
 */
export function manualRunPendingMetadata(
  task: Pick<TaskSummary, 'id' | 'deviceId'>,
  invocation: TaskRunInvocation,
): ManualRunPendingMetadata {
  return {
    kind: 'scheduled-task',
    schedule: 'manual',
    taskId: task.id,
    targetDeviceId: task.deviceId!,
    invocationId: invocation.requestId,
    scheduledFor: invocation.requestedAt,
  };
}

/** The only origin-side credentials a bodyless pending publication may use. */
export interface PendingRunPublisherRuntime {
  requestPodAuthorization?(): Promise<string | undefined>;
  transportFetch?: typeof fetch;
}

/**
 * Publish one bodyless Run projection to the exact current origin.
 *
 * The caller derived `body` from the open Task/outbox state; nothing here opens
 * a dispatch, adds a capability or reads a stored key. The request is pinned to
 * the exact origin and Pod, carries the session's Pod capability only, and
 * never follows a redirect or sends a cookie. Every await re-checks the live
 * scope, so a stale tab cannot publish a notice for a former Pod.
 *
 * A 204 means the origin projected the Run; it never means a device accepted it.
 */
export async function publishPendingRunProjection(options: {
  runtime: PendingRunPublisherRuntime;
  origin: string;
  podIri: string;
  body: unknown;
  signal: AbortSignal;
  /** Re-read the exact WebID/Pod scope after each await; throws when it moved. */
  assertCurrent?(): void;
}): Promise<void> {
  const { runtime, origin, podIri, body, signal } = options;
  const assertCurrent = () => {
    signal.throwIfAborted();
    options.assertCurrent?.();
  };
  assertCurrent();
  // Only this exact origin is a destination. No Task field or pairing route can
  // supply a different one for a pending notice.
  const url = new URL(PENDING_RUN_PROJECTION_PATH, origin);
  if (url.origin !== origin || url.pathname !== PENDING_RUN_PROJECTION_PATH) {
    throw new Error('Run projection origin is unavailable');
  }
  const authorization = await runtime.requestPodAuthorization?.();
  assertCurrent();
  if (!authorization || !runtime.transportFetch) throw new Error('Run Pod access is unavailable');
  const response = await runtime.transportFetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Xpod-Pod-Url': podIri,
      Authorization: authorization,
    },
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
    body: JSON.stringify(body),
    signal: withScopedTimeout(signal, 6_000),
  });
  await response.body?.cancel().catch(() => undefined);
  assertCurrent();
  if (response.status !== 204) throw new Error('Run Pod projection could not be confirmed');
}

/**
 * Bound a caller-scoped request with one timeout. `AbortSignal.any` is the
 * canonical form, but older DOM shims (and jsdom) omit it, so fall back to one
 * child controller that forwards the parent abort exactly once.
 */
export function withScopedTimeout(stop: AbortSignal, milliseconds = 6_000): AbortSignal {
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([stop, AbortSignal.timeout(milliseconds)]);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const forward = () => {
    clearTimeout(timer);
    stop.removeEventListener('abort', forward);
    controller.abort(stop.reason);
  };
  if (stop.aborted) forward();
  else {
    stop.addEventListener('abort', forward, { once: true });
    timer = setTimeout(() => controller.abort(new Error('Request timed out')), milliseconds);
  }
  return controller.signal;
}

interface PairingCandidate {
  deviceId: string;
  label?: string;
}

interface PairingView extends PairingCandidate {
  id: string;
  needsRepair?: boolean;
  route?: RunDevicePairing;
}

type Discovery = { state: 'available'; value: unknown } | { state: 'denied' } | { state: 'unavailable' };

/** A device this origin lists but that admits no new work, with its allowlisted reason. */
export interface UnavailableRunDevice {
  deviceId: string;
  hosting?: 'cloud';
  reason: string;
}

const UNAVAILABLE_DEVICE_REASONS = new Set([
  'entitlement-required', 'quota-exhausted', 'concurrency-limit', 'isolation-failed', 'probe-inconclusive', 'scope-missing',
]);

/**
 * Read a device-level `unavailable` declaration. Only a well-formed id and an
 * allowlisted reason code survive; the UI owns the wording.
 */
export function parseUnavailableRunDevice(value: unknown): UnavailableRunDevice | undefined {
  const device = value as { deviceId?: unknown; hosting?: unknown; unavailable?: { code?: unknown } } | null | undefined;
  const code = device?.unavailable?.code;
  if (!device || typeof device.deviceId !== 'string' || !device.deviceId || device.deviceId.length > 256 ||
      device.deviceId.trim() !== device.deviceId || typeof code !== 'string' || !UNAVAILABLE_DEVICE_REASONS.has(code)) return undefined;
  return { deviceId: device.deviceId, ...(device.hosting === 'cloud' && { hosting: 'cloud' as const }), reason: code };
}

/** What one confirmed pairing route actually answered for its own catalogue. */
export type PairedRouteState = 'verified' | 'denied' | 'unavailable' | 'mismatch';

export interface PairedRouteResult {
  route: RunDevicePairing;
  deviceId: string;
  state: PairedRouteState;
}

/**
 * The only fields paired-device discovery itself needs from a device.
 *
 * A caller may project a status snapshot through the same authenticated
 * catalogue read without supplying runnable workspaces; discovery must not
 * require more than the identity and the confirmed route it already proves.
 * A projection's own `pairing` must stay compatible with `RunDevicePairing`,
 * because discovery re-attaches the route it verified to that exact field.
 */
export interface PairedRunDevice {
  deviceId: string;
  pairing?: RunDevicePairing;
}

/** One discovery answer. `localState` is the direct local catalogue outcome. */
type PairedRunDevicesResult<T extends PairedRunDevice> =
  | { devices: T[]; choices: T[]; localState: Discovery['state']; unavailable?: UnavailableRunDevice; pairs?: undefined; routeResults?: undefined }
  | { devices: T[]; choices: T[]; localState: Discovery['state']; unavailable?: UnavailableRunDevice; pairs: null; routeResults?: undefined }
  | {
    devices: T[];
    choices: T[];
    localState: Discovery['state'];
    unavailable?: UnavailableRunDevice;
    pairs: { pairings: readonly PairingView[]; candidates: readonly PairingCandidate[] };
    routeResults: PairedRouteResult[];
  };

/** Attach the proven route without narrowing the caller's own projection. */
function withPairing<T extends PairedRunDevice>(device: T, pairing: RunDevicePairing): T {
  return { ...device, pairing };
}

/**
 * Catalogue parser shared by every paired-device path.
 *
 * The catalogue is untrusted input: only a well-formed device id, catalogued
 * runner/workspace pairs and Pod-scoped workspaces survive. A Pi workspace is
 * admitted only when it is this exact Pod, and native workspaces must be inside
 * it; nothing here grants authority, it only narrows what a verified origin may
 * advertise.
 */
export function parseApprovedRunDevice(value: unknown, podIri: string): ApprovedRunDevice | undefined {
  const device = value as (Partial<ApprovedRunDevice> & { executors?: unknown; piWorkspace?: unknown }) | undefined;
  if (!device || typeof device.deviceId !== 'string' || !device.deviceId || device.deviceId.length > 256 ||
      device.deviceId.trim() !== device.deviceId || !Array.isArray(device.executors)) return undefined;
  const executors = new Map<string, { label: string; sessionRestore?: unknown }>();
  for (const executor of device.executors) {
    if (executor && typeof executor.runner === 'string' && typeof executor.label === 'string') {
      executors.set(executor.runner, executor);
    }
  }
  const workspaces = (Array.isArray(device.workspaces) ? device.workspaces : []).flatMap(choice => {
    if (!choice || typeof choice.runner !== 'string' || !/^acp:[a-z][a-z0-9-]*$/u.test(choice.runner) ||
        typeof choice.workspace !== 'string' || !choice.workspace.startsWith(podIri) ||
        !URL.canParse(choice.workspace)) return [];
    const executor = executors.get(choice.runner);
    if (!executor) return [];
    const restoresSession = executor.sessionRestore === 'load' || executor.sessionRestore === 'resume';
    return [{ runner: choice.runner, workspace: choice.workspace,
      label: executor.sessionRestore === 'single-turn' ? `${executor.label}（仅单次执行）` : executor.label,
      ...(restoresSession && { restoresSession: true as const }),
    }];
  });
  if (device.piWorkspace === podIri) workspaces.unshift({ runner: 'pi:pi', workspace: podIri, label: 'Pi' });
  return workspaces.length ? {
    deviceId: device.deviceId, workspaces,
    ...((device as { hosting?: unknown }).hosting === 'cloud' && { hosting: 'cloud' as const }),
    ...(device.acceptsManagedSchedules === true && { acceptsManagedSchedules: true as const }),
    ...(device.piWorkspace === podIri && device.continuesPi === true && { continuesPi: true as const }),
  } : undefined;
}

async function readJson(url: URL, fetcher: typeof fetch, podIri: string, stop: AbortSignal): Promise<Discovery> {
  try {
    const response = await fetcher(url, {
      headers: { 'X-Xpod-Pod-Url': podIri }, credentials: 'omit', redirect: 'error', cache: 'no-store',
      signal: withScopedTimeout(stop),
    });
    if (response.ok) return { state: 'available', value: await response.json() };
    await response.body?.cancel();
    return { state: [401, 403, 404].includes(response.status) ? 'denied' : 'unavailable' };
  } catch {
    return { state: 'unavailable' };
  }
}

/**
 * Read one origin's device catalogue through the host's scoped fetch.
 *
 * The request is the same exact bodyless GET used by paired-device discovery:
 * the supplied session transport, the explicit Pod header, no cookie, no
 * redirect and no storage. The payload stays `unknown` for the caller's own
 * root composition; `denied` and `unavailable` remain distinct answers.
 */
export async function readDeviceTaskExecution(
  origin: string,
  fetcher: typeof fetch,
  podIri: string,
  signal: AbortSignal,
): Promise<Discovery> {
  return readJson(new URL('/api/tasks/execution', origin), fetcher, podIri, signal);
}

function parseCandidate(value: unknown): PairingCandidate | undefined {
  const item = value as Partial<PairingCandidate> | null;
  if (!item || typeof item.deviceId !== 'string' || !/^[\w.-]{1,128}$/u.test(item.deviceId)) return undefined;
  return { deviceId: item.deviceId, ...(typeof item.label === 'string' && { label: item.label }) };
}

function parsePairing(value: unknown): PairingView | undefined {
  const item = value as Partial<Omit<PairingView, 'route'> & { confirmed: boolean; origin: string }> | null;
  const candidate = parseCandidate(value);
  if (!candidate || !item || typeof item.id !== 'string' || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/u.test(item.id)) return undefined;
  const base = { ...candidate, id: item.id, ...(item.needsRepair === true && { needsRepair: true }) };
  if (item.confirmed === false || base.needsRepair) return base;
  if (item.confirmed !== true || typeof item.origin !== 'string' || !URL.canParse(item.origin)) return undefined;
  const url = new URL(item.origin);
  if (url.protocol !== 'https:' || url.origin !== item.origin) return undefined;
  return { ...base, route: { id: item.id, origin: item.origin } };
}

export function discoverPairedRunDevices<T extends PairedRunDevice>(options: {
  origin: string;
  podIri: string;
  fetch: typeof fetch;
  signal: AbortSignal;
  remembered: readonly T[];
  parseDevice(value: unknown, podIri: string): T | undefined;
  /**
   * Optional exact device filter. When set, catalogues of unrelated paired
   * origins are not queried at all; the local catalogue and this device's own
   * pairing routes are still read so an ambiguous duplicate is visible.
   * Existing callers that omit it keep the full discovery behavior.
   */
  targetDeviceId?: string;
}): Promise<PairedRunDevicesResult<T>>;
/**
 * Keep the runnable-device answer exact for callers that pass no narrower
 * projection. This overload must stay last: `ReturnType` reads only the final
 * signature, and the existing `Awaited<ReturnType<typeof …>>` consumers rely on
 * that instantiation staying `ApprovedRunDevice` rather than the constraint.
 */
export function discoverPairedRunDevices(options: {
  origin: string;
  podIri: string;
  fetch: typeof fetch;
  signal: AbortSignal;
  remembered: readonly ApprovedRunDevice[];
  parseDevice(value: unknown, podIri: string): ApprovedRunDevice | undefined;
  targetDeviceId?: string;
}): Promise<PairedRunDevicesResult<ApprovedRunDevice>>;
export async function discoverPairedRunDevices<T extends PairedRunDevice>(options: {
  origin: string;
  podIri: string;
  fetch: typeof fetch;
  signal: AbortSignal;
  remembered: readonly T[];
  parseDevice(value: unknown, podIri: string): T | undefined;
  targetDeviceId?: string;
}): Promise<PairedRunDevicesResult<T>> {
  const { origin, podIri, fetch: fetcher, signal, remembered, parseDevice, targetDeviceId } = options;
  const [local, remote] = await Promise.all([
    readDeviceTaskExecution(origin, fetcher, podIri, signal),
    readJson(new URL(RUN_DEVICE_PAIRINGS_PATH, origin), fetcher, podIri, signal),
  ]);
  const localDevice = local.state === 'available' ? parseDevice((local.value as { execution?: unknown } | null)?.execution, podIri) : undefined;
  const devices: T[] = localDevice ? [localDevice] : [];
  const choices: T[] = local.state === 'unavailable' ? remembered.filter(device => !device.pairing) : [...devices];
  const localState = local.state;
  const localUnavailable = local.state === 'available' && !localDevice
    ? parseUnavailableRunDevice((local.value as { execution?: unknown } | null)?.execution) : undefined;
  const unavailable = localUnavailable ? { unavailable: localUnavailable } : {};
  if (remote.state === 'unavailable') {
    return { devices, choices: [...choices, ...remembered.filter(device => device.pairing)], localState, ...unavailable };
  }
  if (remote.state === 'denied') return { devices, choices, localState, pairs: null, ...unavailable };
  const listing = remote.value as { pairings?: unknown; candidates?: unknown } | null;
  const pairings = Array.isArray(listing?.pairings) ? listing.pairings.flatMap(value => parsePairing(value) ?? []) : [];
  const candidates = Array.isArray(listing?.candidates) ? listing.candidates.flatMap(value => parseCandidate(value) ?? []) : [];
  const routeResults: PairedRouteResult[] = [];
  const remoteDevices = await Promise.all(pairings
    .filter(pair => targetDeviceId === undefined || pair.deviceId === targetDeviceId)
    .map(async (pair) => {
      const { route } = pair;
      if (!route) return;
      const response = await readDeviceTaskExecution(route.origin, fetcher, podIri, signal);
      if (response.state === 'unavailable') {
        routeResults.push({ route, deviceId: pair.deviceId, state: 'unavailable' });
        const known = remembered.find(device => device.deviceId === pair.deviceId &&
          device.pairing?.id === route.id && device.pairing?.origin === route.origin);
        return known && { choice: known };
      }
      if (response.state !== 'available') {
        routeResults.push({ route, deviceId: pair.deviceId, state: 'denied' });
        return;
      }
      const device = parseDevice((response.value as { execution?: unknown } | null)?.execution, podIri);
      if (device?.deviceId !== pair.deviceId) {
        // The route answered, but with a different device (or none). That is a
        // contradiction, not evidence that this device is merely offline.
        routeResults.push({ route, deviceId: pair.deviceId, state: 'mismatch' });
        return;
      }
      routeResults.push({ route, deviceId: pair.deviceId, state: 'verified' });
      const verified = withPairing(device, route);
      return { choice: verified, verified };
    }));
  for (const remoteDevice of remoteDevices) {
    if (remoteDevice) choices.push(remoteDevice.choice);
    if (remoteDevice?.verified) devices.push(remoteDevice.verified);
  }
  return { devices, choices, localState, pairs: { pairings, candidates }, routeResults, ...unavailable };
}

/**
 * Pick exactly one live, verified device for a Task's persisted binding and
 * runner. The destination is derived only from the discovered catalogue and a
 * confirmed pairing route — never from the Task or a dispatch body. A missing,
 * unsupported or ambiguous binding returns `undefined`, which callers treat as
 * "do not dispatch".
 */
export function matchingAssignedRunDevice(
  devices: readonly ApprovedRunDevice[],
  options: { deviceId: string; runner: string; localOrigin: string },
): { deviceId: string; runner: string; origin: string } | undefined {
  const matches = devices.filter(device => device.deviceId === options.deviceId &&
    device.workspaces.some(choice => choice.runner === options.runner));
  if (matches.length !== 1) return undefined;
  const [device] = matches;
  const origin = device.pairing?.origin ?? options.localOrigin;
  // A pairing route is already constrained to an HTTPS origin by parsePairing;
  // re-derive the origin so a malformed stored value can never be posted to.
  if (device.pairing) {
    try {
      if (new URL(origin).origin !== origin) return undefined;
    } catch {
      return undefined;
    }
  }
  return { deviceId: device.deviceId, runner: options.runner, origin };
}

/**
 * The dispatch decision for one exact Task binding.
 *
 * `reachable` carries the only origin a POST may use. `temporarily-unavailable`
 * is the sole outcome that parks an invocation as 待送达: exactly one confirmed
 * pairing route exists for this device, its own catalogue could not be reached
 * at all, and nothing contradicted the route. `unproven` covers every
 * inconclusive or adversarial answer — an unreadable pairing listing, an
 * unconfirmed or repaired pair, a duplicate route, a catalogue that answered
 * with another device, or a device that does not allowlist this runner — and the
 * caller keeps the existing failure behavior.
 */
export type BoundRunRoute =
  | { state: 'reachable'; deviceId: string; runner: string; origin: string }
  | { state: 'temporarily-unavailable' }
  | { state: 'unproven' };

export function classifyBoundRunRoute(
  found: {
    devices: readonly ApprovedRunDevice[];
    routeResults?: readonly PairedRouteResult[];
    pairs?: { pairings: readonly PairingView[]; candidates: readonly PairingCandidate[] } | null;
  },
  options: { deviceId: string; runner: string; localOrigin: string },
): BoundRunRoute {
  const pairs = found.pairs?.pairings.filter(pair => pair.deviceId === options.deviceId) ?? [];
  // Two confirmed routes claim this device, so a single successful catalogue
  // cannot prove which one is authoritative for a paired destination. The
  // approved local target keeps its existing check below.
  const ambiguousPairedRoute = pairs.filter(pair => pair.route).length > 1;
  const target = matchingAssignedRunDevice(found.devices, options);
  if (target) {
    const adopted = found.devices.find(device => device.deviceId === options.deviceId &&
      device.workspaces.some(choice => choice.runner === options.runner));
    // The approved local target stays reachable: only adopting a matching paired
    // route needs the duplicate-route recheck.
    if (adopted?.pairing && ambiguousPairedRoute) return { state: 'unproven' };
    return { state: 'reachable', ...target };
  }
  // The device answered, but not for this exact runner; or two catalogues claim
  // the same device. Both are contradictions rather than a temporary outage.
  if (found.devices.some(device => device.deviceId === options.deviceId)) return { state: 'unproven' };
  if (!found.pairs || !found.routeResults) return { state: 'unproven' };
  if (pairs.length === 0 || pairs.length > 1) return { state: 'unproven' };
  const [pair] = pairs;
  if (!pair.route || pair.needsRepair) return { state: 'unproven' };
  const results = found.routeResults.filter(result => result.deviceId === options.deviceId);
  if (results.length !== 1 || results[0]!.route.id !== pair.route.id ||
      results[0]!.route.origin !== pair.route.origin) return { state: 'unproven' };
  // Exactly one confirmed route, and only its own catalogue failed to answer.
  // That is a conclusively temporary device outage; a denied or mismatched
  // answer would have been recorded differently above.
  return results[0]!.state === 'unavailable'
    ? { state: 'temporarily-unavailable' }
    : { state: 'unproven' };
}

/** A response that is a usable Run receipt for exactly this Task and device. */
export function isBoundTaskRunAcceptance(
  taskId: string,
  deviceId: string,
  value: unknown,
): value is { task: TaskSummary; run: TaskRun } {
  if (!value || typeof value !== 'object') return false;
  const receipt = value as { task?: TaskSummary; run?: TaskRun };
  // The TaskMaterializer receipt carries no deliveryState, so its absence is not
  // a failure. An explicitly pending state is not an accepted receipt.
  return isMatchingTaskRunReceipt(taskId, deviceId, receipt) && receipt.run?.deliveryState !== 'pending';
}

/** Raised only when the pinned device receiver conclusively has no live device. */
export class BoundRunTemporarilyUnavailable extends Error {}

/**
 * The receiver committed the exact Run but has not been accepted yet.
 *
 * A receipt that names this Task and device with a usable Run id but an
 * explicitly `pending` delivery state is not acceptance. It retains the exact
 * invocation and is shown as 待送达 rather than clearing the outbox.
 */
export class BoundRunAwaitingAcceptance extends Error {}

/**
 * Post one already-verified invocation to its pinned device route.
 *
 * `route` must come from {@link classifyBoundRunRoute} (or a verified reconnect
 * catalogue); nothing here derives a destination from the Task. The transport is
 * pinned to the proven origin and its exact Run path, carries the Pod header and
 * the caller's no-cookie, no-redirect session fetch, and re-checks both the URL
 * and the live scope after every await.
 */
export async function dispatchBoundTaskRunRequest(options: {
  route: Extract<BoundRunRoute, { state: 'reachable' }>;
  task: { id: string; iri?: string; deviceId: string; runner: string };
  invocation: TaskRunInvocation;
  runtime: { fetch: typeof fetch };
  scope: { webId: string; podIri: string };
  assertCurrent(): void;
  signal: AbortSignal;
}): Promise<{ task: TaskSummary; run: TaskRun }> {
  const { route, task, invocation, runtime, scope, assertCurrent: assertScope, signal } = options;
  const assertCurrent = () => {
    signal.throwIfAborted();
    assertScope();
  };
  const url = new URL(`${BOUND_TASK_RUN_PATH}?id=${encodeURIComponent(task.id)}`, route.origin);
  // Re-derive the pinned destination so a corrupted route cannot widen it.
  if (url.origin !== route.origin || route.origin !== new URL(route.origin).origin ||
      url.pathname !== BOUND_TASK_RUN_PATH) throw new Error(ASSIGNED_DEVICE_UNREACHABLE);
  const body: TaskRunInvocation = { requestId: invocation.requestId, requestedAt: invocation.requestedAt };
  assertCurrent();
  const response = await runtime.fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Xpod-Pod-Url': scope.podIri },
    body: JSON.stringify(body),
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
    signal: withScopedTimeout(signal, 15_000),
  });
  assertCurrent();
  if (!response.ok) {
    // 503 is the origin's exact "no live device for this scope" answer. It is the
    // one response that means a temporary device failure rather than a refusal.
    if (response.status === 503) {
      await response.body?.cancel().catch(() => undefined);
      assertCurrent();
      throw new BoundRunTemporarilyUnavailable(ASSIGNED_DEVICE_UNREACHABLE);
    }
    // Read the refusal exactly once; cancelling first would discard an actionable
    // body. The shared TasksClient mapping owns which statuses override that body.
    const failure: unknown = await response.json().catch(() => undefined);
    assertCurrent();
    throw new Error(clientErrorMessage(response.status, failure));
  }
  const receipt: unknown = await response.json().catch(() => undefined);
  assertCurrent();
  if (isBoundTaskRunAcceptance(task.id, route.deviceId, receipt)) return receipt;
  // An explicitly pending delivery state is not acceptance: the response does
  // name this exact Task/device and a usable Run id, so the identity is retained
  // and the origin still owes a notice. Everything else is an invalid receipt.
  if (receipt && typeof receipt === 'object' &&
      isMatchingTaskRunReceipt(task.id, route.deviceId, receipt as { task?: TaskSummary; run?: TaskRun })) {
    throw new BoundRunAwaitingAcceptance('运行回执未确认，请稍后重试。');
  }
  throw new Error('运行回执未确认，请稍后重试。');
}

/** The same actionable mapping the shared Tasks client uses, without its transport. */
function clientErrorMessage(status: number, body: unknown): string {
  const error = (body as { error?: unknown } | undefined)?.error;
  if (status === 401) return '登录已失效，请重新登录';
  if (status === 403) return '暂时无法访问任务，请检查连接与授权';
  if (status >= 500) return '任务服务暂时不可用，请稍后重试';
  return typeof error === 'string' && /[\u4e00-\u9fff]/u.test(error) ? error : '任务操作未完成，请检查输入后重试';
}

const RUNNABLE_TASK_STATUS = new Set(['active', 'blocked']);

/** One exact owner and Pod a bound dispatch or pending notice is pinned to. */
export interface BoundRunScope {
  webId: string;
  podIri: string;
}

/**
 * Whether a persisted pending entry may still be replayed for this exact Task.
 *
 * The Task must still exist, name this exact device, keep a persisted runner and
 * remain runnable. A Task that is gone, ended, or rebound to another device is
 * never sent; its saved identity is simply left for an explicit action.
 */
export function replayablePendingTask(
  tasks: readonly TaskSummary[],
  entry: Pick<PendingTaskRunInvocation, 'taskId' | 'deviceId'>,
): TaskSummary | undefined {
  const task = tasks.find(item => item.id === entry.taskId);
  if (!task || task.deviceId !== entry.deviceId || !task.runner || !RUNNABLE_TASK_STATUS.has(task.status)) return undefined;
  return task;
}
