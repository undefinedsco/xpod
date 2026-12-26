import { isKnownExecutorReason } from '@undefineds.co/shared-ui';
import type {
  AcpConcurrencySnapshot,
  AiNativeExecutionCapability,
  AiNativeExecutionDevice,
  AiNativeExecutionRead,
  TaskExecutorReasonCode,
  TaskExecutorStatus,
} from '@undefineds.co/extension-sdk/web';
import { discoverPairedRunDevices, withScopedTimeout } from '../pages/tasks/paired-run-devices';

/**
 * The one execution scope this capability may describe.
 *
 * Both values are the explicitly selected `currentPod` of the host that exposed
 * the capability. The Pod URL is never derived from the WebID, the selected
 * storage or a pairing route, and the WebID is only ever read from the live
 * session snapshot.
 */
export interface XpodAiNativeExecutionPod {
  readonly webId: string;
  readonly podUrl: string;
}

/** The minimal live session surface needed to prove the scope is still current. */
export interface XpodAiNativeExecutionSession {
  getSnapshot(): { status: string; webId?: string };
}

export interface CreateXpodAiNativeExecutionCapabilityOptions {
  /** Reads the explicitly selected current Pod for this call. */
  selectedPod(): XpodAiNativeExecutionPod | undefined;
  /** The live session snapshot, which remains the WebID authority. */
  session: XpodAiNativeExecutionSession;
  /** Already bound to the runtime that owns it; no other fetch is consulted. */
  fetch: typeof fetch;
}

/**
 * Everything a status projection is allowed to carry.
 *
 * The catalogue belongs to a current execution device on an origin already
 * confirmed by discovery, and the response is still treated as untrusted input:
 * only these exact fields survive, reason codes are a closed set, and no
 * workspace path, prompt/task body, raw probe diagnostic or credential-shaped
 * extra crosses this boundary.
 */
const AVAILABILITY = [
  'unavailable',
  'update-required',
  'unverified',
] as const satisfies readonly TaskExecutorStatus['availability'][];

const AVAILABILITY_SET: ReadonlySet<string> = new Set(AVAILABILITY);

/** C0 controls and DEL would make a supposedly plain status field unsafe to render. */
function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * A catalogue that is absent and one that is present but malformed are different
 * facts. Discovery's callback can only return a device or `undefined`, so both
 * are represented as deliberately non-selectable projections and separated
 * after discovery. Neither value can ever reach the caller.
 */
const ABSENT_EXECUTION: unique symbol = Symbol('xpod.ai-native-absent-execution');
const INVALID_EXECUTION: unique symbol = Symbol('xpod.ai-native-invalid-execution');

type ProjectedDevice = AiNativeExecutionDevice & {
  readonly [ABSENT_EXECUTION]?: true;
  readonly [INVALID_EXECUTION]?: true;
};

function safeString(value: unknown, maxLength: number, requireTrimmed = false): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) return undefined;
  if (hasControlCharacter(value) || value.trim().length === 0) return undefined;
  if (requireTrimmed && value.trim() !== value) return undefined;
  return value;
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:')
      && !url.username
      && !url.password;
  } catch {
    return false;
  }
}

/**
 * The page origin this document is actually served from.
 *
 * A status read is same-origin only: the endpoint is `/api/tasks/execution` on
 * this exact origin. Refusing a non-HTTP(S) or opaque origin keeps a packaged
 * or sandboxed page from turning the capability into a cross-origin lookup.
 */
function currentPageOrigin(): string | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    const { origin, protocol } = window.location;
    if ((protocol !== 'https:' && protocol !== 'http:') || !origin || origin === 'null') return undefined;
    const parsed = new URL(origin);
    if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.origin !== origin) return undefined;
    return origin;
  } catch {
    return undefined;
  }
}

/**
 * Prove the explicit selection and the live session still describe one scope.
 *
 * `selectedPod` is the host's explicit `currentPod`, never a fallback. The
 * session snapshot is read live on every check, so a logout, expiry or WebID
 * replacement makes the Pod unavailable even while a stale host value remains.
 */
function currentScope(
  options: CreateXpodAiNativeExecutionCapabilityOptions,
): XpodAiNativeExecutionPod | undefined {
  const pod = options.selectedPod();
  if (!pod || !pod.webId || !isHttpUrl(pod.podUrl)) return undefined;
  const snapshot = options.session.getSnapshot();
  if (snapshot.status !== 'authenticated' || snapshot.webId !== pod.webId) return undefined;
  return pod;
}

function sameScope(
  left: XpodAiNativeExecutionPod,
  right: XpodAiNativeExecutionPod,
): boolean {
  return left.webId === right.webId && left.podUrl === right.podUrl;
}

/**
 * Project one raw executor entry onto the safe status contract.
 *
 * Lifecycle facts stay independent: a probe never proves a vendor login, a real
 * vendor turn or a quota. Those three fields must therefore already be the
 * contract's neutral values; any other value is malformed and the entry is
 * dropped instead of being upgraded or guessed.
 */
function parseExecutor(value: unknown): TaskExecutorStatus | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.runner !== 'string' || !/^acp:[a-z][a-z0-9-]{0,63}$/u.test(candidate.runner)) return undefined;
  const label = safeString(candidate.label, 256);
  if (!label) return undefined;
  if (typeof candidate.installed !== 'boolean' || typeof candidate.probed !== 'boolean') return undefined;
  if (typeof candidate.availability !== 'string' || !AVAILABILITY_SET.has(candidate.availability)) return undefined;
  if (candidate.authenticated !== 'unknown' || candidate.verified !== false || candidate.quota !== null) return undefined;

  const version = candidate.version === undefined ? undefined : safeString(candidate.version, 128);
  if (candidate.version !== undefined && version === undefined) return undefined;

  let reason: TaskExecutorStatus['reason'];
  if (candidate.reason !== undefined) {
    const rawReason = candidate.reason;
    if (!rawReason || typeof rawReason !== 'object' || Array.isArray(rawReason)) return undefined;
    const code = (rawReason as Record<string, unknown>).code;
    if (typeof code !== 'string' || !isKnownExecutorReason(code)) return undefined;
    // Rebuild the reason from its closed code; never carry a message or any
    // other diagnostic field the producer may have attached.
    reason = { code: code as TaskExecutorReasonCode };
  }

  let sessionRestore: TaskExecutorStatus['sessionRestore'];
  if (candidate.sessionRestore !== undefined) {
    const raw = candidate.sessionRestore;
    if (raw !== 'load' && raw !== 'resume' && raw !== 'single-turn') return undefined;
    sessionRestore = raw;
  }

  return {
    runner: candidate.runner,
    label,
    ...(version !== undefined && { version }),
    installed: candidate.installed,
    probed: candidate.probed,
    availability: candidate.availability as TaskExecutorStatus['availability'],
    authenticated: 'unknown',
    verified: false,
    quota: null,
    ...(reason !== undefined && { reason }),
    ...(sessionRestore !== undefined && { sessionRestore }),
  };
}

/**
 * Parse the execution payload discovery already unwrapped from its envelope.
 *
 * Only the device id and the safe executor list survive. Workspaces, origins,
 * pairing routes and every other field are deliberately not read: the host
 * exposes execution status, not task destinations or dispatch authority. A
 * malformed or duplicate executor invalidates this device rather than producing
 * a partial catalogue.
 *
 * An invalid projection deliberately carries no device id: it is never a status
 * row, and discovery must not treat an unparsable answer as proof of the exact
 * device it claims to be.
 */
function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function parseConcurrency(value: unknown): AcpConcurrencySnapshot | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  if (candidate.mode !== 'auto' && candidate.mode !== 'custom') return undefined;
  if (
    !isNonNegativeInt(candidate.min) ||
    !isNonNegativeInt(candidate.max) ||
    !isNonNegativeInt(candidate.limit) ||
    !isNonNegativeInt(candidate.defaultLimit) ||
    !isNonNegativeInt(candidate.running) ||
    !isNonNegativeInt(candidate.waitingInput) ||
    !isNonNegativeInt(candidate.available)
  ) {
    return undefined;
  }
  if (
    candidate.min < 1 ||
    candidate.max < candidate.min ||
    candidate.limit < candidate.min ||
    candidate.limit > candidate.max ||
    candidate.defaultLimit < candidate.min ||
    candidate.defaultLimit > candidate.max
  ) {
    return undefined;
  }
  return {
    limit: candidate.limit,
    defaultLimit: candidate.defaultLimit,
    mode: candidate.mode,
    min: candidate.min,
    max: candidate.max,
    running: candidate.running,
    waitingInput: candidate.waitingInput,
    available: candidate.available,
  };
}

function parseExecutionDevice(value: unknown): ProjectedDevice {
  // No execution device on this host is an absence, not a failed read.
  if (value === undefined || value === null) {
    return { deviceId: '', executors: [], [ABSENT_EXECUTION]: true };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { deviceId: '', executors: [], [INVALID_EXECUTION]: true };
  }
  const record = value as Record<string, unknown>;
  const deviceId = safeString(record.deviceId, 256, true);
  if (!deviceId || !Array.isArray(record.executors)) {
    return { deviceId: '', executors: [], [INVALID_EXECUTION]: true };
  }

  const executors: TaskExecutorStatus[] = [];
  const seen = new Set<string>();
  for (const entry of record.executors) {
    const executor = parseExecutor(entry);
    if (!executor || seen.has(executor.runner)) return { deviceId: '', executors: [], [INVALID_EXECUTION]: true };
    seen.add(executor.runner);
    executors.push(executor);
  }
  const concurrency = parseConcurrency(record.concurrency);
  return { deviceId, executors, ...(concurrency ? { concurrency } : {}) };
}

/**
 * The raw status-to-safe-host capability.
 *
 * It is a read-only view of the execution devices authorized for the explicitly
 * selected current Pod on this exact page origin. Discovery reuses the paired
 * device catalogue read (bodyless GET, explicit Pod header, no cookie, no
 * redirect, no storage, bounded timeout) for this origin and every confirmed
 * HTTPS pairing route, and re-checks each route's device id exactly. No
 * remembered device is supplied, so a cached status can never be reported for a
 * host that did not answer in this read.
 *
 * The live WebID and selected Pod are checked before each network request and
 * again before returning any status.
 */
export function createXpodAiNativeExecutionCapability(
  options: CreateXpodAiNativeExecutionCapabilityOptions,
): AiNativeExecutionCapability {
  const verifiedOrigins = new Map<string, string>();
  return {
    async list(signal: AbortSignal): Promise<AiNativeExecutionRead> {
      signal.throwIfAborted();
      verifiedOrigins.clear();
      const origin = currentPageOrigin();
      const scope = currentScope(options);
      if (!origin || !scope) return { state: 'unavailable' };

      const scopeIsCurrent = () => {
        const current = currentScope(options);
        return currentPageOrigin() === origin && current !== undefined && sameScope(scope, current);
      };
      const scopedFetch: typeof fetch = (input, init) => {
        signal.throwIfAborted();
        if (!scopeIsCurrent()) throw new Error('Execution device scope changed');
        return options.fetch(input, init);
      };

      let found: Awaited<ReturnType<typeof discoverPairedRunDevices<ProjectedDevice>>>;
      try {
        found = await discoverPairedRunDevices<ProjectedDevice>({
          origin,
          podIri: scope.podUrl,
          fetch: scopedFetch,
          signal,
          // Status is always current: no remembered device may stand in for a
          // catalogue that failed to answer in this read.
          remembered: [],
          parseDevice: parseExecutionDevice,
        });
      } catch {
        // Cancellation stays cancellation; every other transport failure is an
        // unavailable read rather than a status claim.
        signal.throwIfAborted();
        return { state: 'unavailable' };
      }
      signal.throwIfAborted();

      // Re-prove the same origin and live selection after the await. The page
      // may have navigated, the session may have ended or the selected Pod may
      // have moved, and none of those may inherit the previous answer.
      if (!scopeIsCurrent()) return { state: 'unavailable' };

      const claims = new Map<string, number>();
      const claim = (deviceId: string) => {
        if (deviceId) claims.set(deviceId, (claims.get(deviceId) ?? 0) + 1);
      };
      const valid: AiNativeExecutionDevice[] = [];
      const candidateOrigins = new Map<string, string>();
      // The local catalogue is the first entry and only it can be an absence or
      // an invalid projection; a paired route whose payload does not name its
      // own device is recorded as a mismatch instead.
      let localProven = found.localState === 'available';
      let incomplete = found.localState !== 'available';

      for (const device of found.devices) {
        if (device[ABSENT_EXECUTION]) continue;
        if (device[INVALID_EXECUTION]) {
          // A host that answered with a malformed catalogue is a failed host,
          // never a device with no executors. It contributes no claim: it never
          // becomes a status row, and a verified host elsewhere must survive.
          localProven = false;
          incomplete = true;
          continue;
        }
        claim(device.deviceId);
        const pairingOrigin = (device as { pairing?: { origin?: string } }).pairing?.origin;
        candidateOrigins.set(device.deviceId, pairingOrigin ?? origin);
        valid.push({
          deviceId: device.deviceId,
          executors: device.executors,
          ...(device.concurrency ? { concurrency: device.concurrency } : {}),
        });
      }

      // An unanswered confirmed route can still conflict with another route
      // for its device id. Only distinct, unambiguous devices are shown.
      for (const result of found.routeResults ?? []) {
        if (result.state === 'verified') continue;
        incomplete = true;
        claim(result.deviceId);
      }

      // Two routes (or the local origin and a route) claiming one id cannot be
      // de-ambiguated without guessing which host is authoritative. Fail closed
      // for that id, keep every other verified host and report the omission.
      const repeated = new Set(
        [...claims].filter(([, count]) => count > 1).map(([deviceId]) => deviceId),
      );
      if (repeated.size > 0) incomplete = true;
      const devices = valid.filter(device => !repeated.has(device.deviceId));
      for (const device of devices) {
        const deviceOrigin = candidateOrigins.get(device.deviceId);
        if (deviceOrigin) verifiedOrigins.set(device.deviceId, deviceOrigin);
      }

      // An unreadable or denied pairing listing is a failure, not an absence:
      // the current Pod may still have confirmed devices this read cannot see.
      if (found.pairs === undefined || found.pairs === null) incomplete = true;

      if (devices.length > 0) {
        return { state: 'ready', devices, ...(incomplete && { incomplete: true as const }) };
      }
      // No device survived. If this page origin's own catalogue was never read,
      // nothing about this Pod's execution scope is proven: that is unavailable,
      // not an absence. A proven local absence with omitted hosts is a partial
      // snapshot, so it stays ready and carries the incomplete marker.
      if (!localProven) return { state: 'unavailable' };
      return incomplete
        ? { state: 'ready', devices: [], incomplete: true }
        : { state: 'ready', devices: [] };
    },

    async setConcurrency(
      maxConcurrentRuns: number | null,
      signal: AbortSignal,
      deviceId?: string,
    ): Promise<AcpConcurrencySnapshot> {
      signal.throwIfAborted();
      if (
        maxConcurrentRuns !== null &&
        (typeof maxConcurrentRuns !== 'number' || !Number.isInteger(maxConcurrentRuns) || maxConcurrentRuns < 1 || maxConcurrentRuns > 64)
      ) {
        throw new Error('并发上限必须是 1 到 64 之间的整数或自动');
      }
      const origin = currentPageOrigin();
      const scope = currentScope(options);
      if (!origin || !scope) throw new Error('执行设备作用域不可用');

      const targetOrigin = deviceId !== undefined ? verifiedOrigins.get(deviceId) : origin;
      if (!targetOrigin) throw new Error('执行设备不可用');
      const url = new URL('/api/tasks/execution/concurrency', targetOrigin);
      if (url.origin !== targetOrigin || url.pathname !== '/api/tasks/execution/concurrency') {
        throw new Error('执行设备地址不可用');
      }

      const scopeIsCurrent = () => {
        const current = currentScope(options);
        return currentPageOrigin() === origin && current !== undefined && sameScope(scope, current);
      };
      if (!scopeIsCurrent()) throw new Error('Execution device scope changed');

      const response = await options.fetch(url, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'X-Xpod-Pod-Url': scope.podUrl,
        },
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        body: JSON.stringify({ maxConcurrentRuns }),
        signal: withScopedTimeout(signal),
      });
      signal.throwIfAborted();
      if (!scopeIsCurrent()) throw new Error('Execution device scope changed');
      if (!response.ok) {
        throw new Error('保存并发上限失败');
      }
      const payload = await response.json().catch(() => undefined) as { concurrency?: unknown } | undefined;
      signal.throwIfAborted();
      if (!scopeIsCurrent()) throw new Error('Execution device scope changed');
      const concurrency = parseConcurrency(payload?.concurrency);
      if (!concurrency) throw new Error('执行设备返回的并发配置无效');
      return concurrency;
    },
  };
}
