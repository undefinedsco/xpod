import type { AIConnectionInvocationConfig } from '../src/agents/types';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { appendFileSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Page } from '@playwright/test';
import { getSolidDataset, getThing, getPodUrlAllFrom } from '@inrupt/solid-client';
import { AI_CONNECTIONS_SERVICE_RESOURCE_IDS } from '@undefineds.co/ai-connections/service-access-resources';
import { discoverSolidLocalRoute } from '@undefineds.co/solid-sdk/local-route-fetch';
import { createCloudAccountPassword, prepareManagedLocalAcceptancePods, parseKeyFile } from './accept-live-gateway-login-chat';
import { createPlatformProviderForAccount, isPlatformTransportKind,
  PlatformProviderError } from './prepare-rc-platform-provider';
import { launchOwnedPackagedDesktop, isLaunchSubphase, readGatewayTelemetry, type GatewayTelemetry, type LaunchSubphase,
  type OwnedPackagedDesktop } from './helpers/packaged-desktop-fixture';
import { acceptMountedPodPermissions, attributeMountedOperation, MountedPermissionError,
  observeOwnedPodTraffic, type MountedPermissionCondition, type MountedPermissionDetail,
  type MountedPodPermissionPhase } from './helpers/packaged-desktop-permissions';
import { createConfirmedMountedProvider, createMountedKeyInUi, acceptMountedFirstChat, acceptHeldSolidCredential,
  attributePackagedOperation, PackagedOperationError, type PackagedOperationCondition } from './helpers/packaged-desktop-operations';
import { verifyPackagedSourceCheckout } from './helpers/packaged-desktop-source';
import { acceptLiveTaskApproval, summarizeLiveTaskFailure, type LiveTaskEvidence } from './helpers/live-task-approval';
import { completeOidcLogin, consentBindingProven, OidcApprovalError, type BrowserOidcTrace,
  type OidcApprovalCondition } from '../tests/helpers/browserSolidOidc';
import { captureBrowserAiConnections, readBrowserXpodRuntime } from '../tests/helpers/browserXpodRuntime';

const { verifyEvidence, readArchiveRuntime } = createRequire(import.meta.url)('./desktop-permission-acceptance.cjs') as {
  verifyEvidence(record: unknown, expected: unknown): { valid: boolean; errors: unknown[] };
  /** Reads the packaged CLI manifest from the SAME input archive; independent
   * expectation for the launcher's own `--version`, never the observed output. */
  readArchiveRuntime(archive: string): Promise<{ cliVersion: string; launcherSha256: string;
    desktopVersion?: string }>;
};

type Stage = 'input' | 'launch' | 'provision' | 'pod-a' | 'operations-a' | 'switch' | 'pod-b' | 'operations-b' | 'cleanup' | 'verify';
export interface PackagedPermissionOptions {
  archive: string; version: string; sourceSha: string; issuer: string;
  /** Explicit external diagnostic input. Omit to use the normal Account-issued
   * platform provider from the same owned test account. */
  keyFile?: string;
  privateDirectory: string; evidenceFile: string;
}

const ALLOWED_PLATFORM_ORIGINS = ['https://id-rc.undefineds.cn', 'https://id.undefineds.co', 'https://id.undefineds.cn'] as const;

type PlatformProviderIssue = typeof createPlatformProviderForAccount;
type PlatformProviderHandle = Awaited<ReturnType<PlatformProviderIssue>>;

export interface DefaultPlatformProviderOptions {
  baseUrl: string;
  authorization: string;
  controls: Parameters<PlatformProviderIssue>[0]['controls'];
  /** The authoritative binding WebID; issuance is deferred until it is known. */
  webId: string;
  fetchImpl?: typeof fetch;
  /** Test seam; production uses the shared normal Account lifecycle. */
  issue?: PlatformProviderIssue;
}

/** Validate the descriptor the shared helper returns and revoke it if the
 * platform kind, endpoint or expected model is not the approved one. */
export async function configureDefaultPlatformProvider(
  options: DefaultPlatformProviderOptions,
): Promise<PlatformProviderHandle> {
  let issuer: URL;
  try { issuer = new URL(options.baseUrl); } catch { throw new DesktopAcceptanceError('provider-input', 'Invalid platform issuer'); }
  if (issuer.protocol !== 'https:' || !(ALLOWED_PLATFORM_ORIGINS as readonly string[]).includes(issuer.origin)
    || issuer.pathname !== '/' || issuer.search || issuer.hash || issuer.username || issuer.password
    || options.authorization.trim() === '' || options.controls.account?.clientCredentials === undefined) {
    throw new DesktopAcceptanceError('provider-input', 'Platform issuer or Account controls are not approved');
  }
  let webId: URL;
  try { webId = new URL(options.webId); } catch { throw new DesktopAcceptanceError('provider-input', 'Invalid authoritative WebID'); }
  if (!webId.hash || webId.origin !== issuer.origin) {
    throw new DesktopAcceptanceError('provider-input', 'Platform provider requires the authoritative same-issuer WebID');
  }
  const issue = options.issue ?? createPlatformProviderForAccount;
  const handle = await issue({ baseUrl: options.baseUrl, authorization: options.authorization,
    controls: options.controls, webId: options.webId, fetchImpl: options.fetchImpl });
  try {
    const provider = handle.provider;
    let base: URL;
    try { base = new URL(provider.baseUrl); } catch { throw new Error('Platform provider base URL is invalid'); }
    if (provider.id !== 'custom' || provider.offeringId !== 'openai-compatible'
      || !provider.expected.includes('linx-lite') || typeof provider.apiKey !== 'string'
      || !provider.apiKey.startsWith('sk-') || base.origin !== issuer.origin
      || base.pathname !== '/v1' || base.search || base.hash || base.username || base.password) {
      throw new Error('Platform provider descriptor is not the approved custom linx-lite provider');
    }
  } catch (error) {
    try { await handle.revoke(); }
    catch (cleanup) { throw new AggregateError([error, cleanup], 'Platform provider validation and cleanup failed'); }
    throw error;
  }
  return handle;
}

/** HTTP document location loses its fragment; subject identity never does.
 * The ecosystem profile helper owns pim:storage semantics and RDF resolution.
 */
export async function verifyPublicCloudCard(webId: string, storageUrls: string[]): Promise<void> {
  const document = new URL(webId);
  document.hash = '';
  const profile = await getSolidDataset(document.href, { fetch: (input, init) => fetch(input, {
    ...init, redirect: 'error', signal: AbortSignal.timeout(20_000),
  }) });
  if (!getThing(profile, webId)) throw new DesktopAcceptanceError('identity-binding', 'Public Cloud card has no exact WebID Thing');
  const advertised = getPodUrlAllFrom({ webIdProfile: profile, altProfileAll: [] }, webId);
  if (storageUrls.some(url => !advertised.includes(url))) throw new DesktopAcceptanceError('identity-binding', 'Public Cloud card is missing an authoritative storage binding');
}

/** Check the fixture's actual identity scope before it can claim isolation. */
export function assertIndependentPackagedBindings(bindings: readonly { webId: string; storageUrl: string }[], issuer: string): void {
  if (bindings.length !== 2 || bindings[0].webId === bindings[1].webId || bindings[0].storageUrl === bindings[1].storageUrl
    || bindings.some(binding => new URL(binding.webId).origin !== new URL(issuer).origin)) {
    throw new DesktopAcceptanceError('identity-binding', 'Managed identity/storage binding proof failed');
  }
}

/** Read the canonical credential returned by the mounted service-access route. */
export function requirePackagedInvocationKey(descriptor: unknown): string {
  const invocation = (descriptor as { invocation?: Partial<AIConnectionInvocationConfig> } | null)?.invocation;
  if (typeof invocation?.apiKey !== 'string' || !invocation.apiKey.trim()) {
    throw new DesktopAcceptanceError('pod-permission', 'Authoritative current-Pod invocation is absent', 'service-access');
  }
  return invocation.apiKey;
}

export function assertOwnedTaskRows(body: unknown, required: string[], expectEmpty = false): void {
  const tasks = (body as { tasks?: Array<{ id?: unknown }> } | null)?.tasks;
  if (!Array.isArray(tasks) || tasks.some(task => typeof task.id !== 'string')
    || required.some(id => !tasks.some(task => task.id === id)) || (expectEmpty && tasks.length !== 0)) {
    throw new DesktopAcceptanceError('task-isolation', 'Independent task row isolation readback failed');
  }
}

/** Only stage identifiers go to stdout; all failure/callback/account state stays private. */
async function privateJson(directory: string, name: string, record: unknown): Promise<void> {
  await writeFile(path.join(directory, name), JSON.stringify(record, null, 2) + '\n', { mode: 0o600 });
}

const SAFE_FAILURE_FILE = 'failure-safe.json';

/** The only failure codes that may reach a public artifact or CI log. */
export type DesktopFailureCode = 'invalid-arguments' | 'invalid-source' | 'provider-input'
  | 'packaged-launch' | 'local-authority' | 'identity-binding' | 'consent-binding'
  | 'remember-grant' | 'oidc-approval' | 'pod-permission' | 'pod-operation' | 'task-isolation' | 'evidence-contract' | 'unclassified';

/** Reviewed fixed explanation for every publishable code. */
export const DESKTOP_FAILURE_EXPLANATIONS: Record<DesktopFailureCode, string> = {
  'invalid-arguments': 'The packaged desktop runner arguments failed validation',
  'invalid-source': 'The runner checkout did not match the exact packaged source',
  'provider-input': 'The declared provider acceptance input was missing or not private',
  'packaged-launch': 'The owned packaged desktop failed during its startup launch phases',
  'local-authority': 'The packaged Local authority or no-public-route proof was missing',
  'identity-binding': 'The managed Cloud card and two-Pod identity/storage binding proof failed',
  'consent-binding': 'The actual browser callback or exact Consent binding proof was missing',
  'remember-grant': 'The remembered-grant bootstrap did not retain the explicit remember-client choice',
  'oidc-approval': 'The packaged browser approval step failed; the reviewed sub-condition names the operation',
  'pod-permission': 'The mounted Pod permission grant or restore proof failed',
  'pod-operation': 'The mounted provider, key or Chat operation failed; the reviewed sub-condition names the operation',
  'task-isolation': 'The packaged task approval, Stop cleanup or cross-Pod isolation proof failed',
  'evidence-contract': 'The produced desktop evidence failed the strict contract',
  'unclassified': 'The packaged desktop acceptance failed; full detail is retained in private evidence',
};

/** A safe sub-condition for a reviewed code. Only closed-vocabulary tokens are
 * allowed here, so publishing one can never leak private evidence: the browser
 * approval flow, the mounted-permission phase and the remember gate each publish
 * the fixed vocabulary their own helper owns, never raw diagnostic text. */
export type DesktopFailureEvidence = OidcApprovalCondition | MountedPermissionCondition | PackagedOperationCondition | 'remember-not-posted';

/** Closed launch sub-cause. Diagnostics only: it never feeds retry policy,
 * permission decisions or the pass/fail condition. Only these fixed tokens may
 * leave the process; message/stack/URL/headers/keys never do. */
export type DesktopLaunchDetail = 'bridge-missing' | 'bridge-navigation-context' | 'bridge-ipc-untrusted'
  | 'runtime-failed' | 'runtime-stopped' | 'runtime-not-owned' | 'runtime-not-ready' | 'other';

/** Fixed message fragments the existing launch branches already raise. Reading
 * them only SELECTS a token; the text itself is never published. */
const LAUNCH_DETAIL_PATTERNS: readonly (readonly [DesktopLaunchDetail, RegExp])[] = [
  ['bridge-missing', /Missing packaged desktop bridge/u],
  ['bridge-navigation-context', /Execution context was destroyed, most likely because of a navigation/u],
  ['bridge-ipc-untrusted', /Device settings require the trusted product shell/u],
  ['runtime-failed', /Packaged runtime reported failed before it became ready/u],
  ['runtime-stopped', /Packaged runtime reported stopped before it became ready/u],
  ['runtime-not-owned', /Packaged runtime is not owned by the installed desktop/u],
  ['runtime-not-ready', /Packaged runtime did not reach the running state/u],
];

/** The SAME closed vocabulary, derived from the pattern table plus `other`:
 * publishing never trusts a caller-supplied string, it must be a member here. */
const LAUNCH_DETAIL_TOKENS: ReadonlySet<string> = new Set<string>([
  ...LAUNCH_DETAIL_PATTERNS.map(([token]) => token), 'other',
]);

/** True only for a reviewed closed token; anything else is not publishable. */
export function isDesktopLaunchDetail(value: unknown): value is DesktopLaunchDetail {
  return typeof value === 'string' && LAUNCH_DETAIL_TOKENS.has(value);
}

/** Hard bound on the cause walk: a hostile/self-referential chain cannot spin. */
const LAUNCH_DETAIL_MAX_DEPTH = 8;

/** Project the launch failure (and its BOUNDED cause chain) to one closed token.
 * Depth is capped and every property access is guarded, so a malicious cause
 * getter cannot throw out of classification. Unrecognised input yields `other`. */
export function classifyLaunchDetail(error: unknown): DesktopLaunchDetail {
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < LAUNCH_DETAIL_MAX_DEPTH; depth += 1) {
    if (current === undefined || current === null || seen.has(current)) break;
    seen.add(current);
    let message = '';
    try { message = current instanceof Error ? current.message : typeof current === 'string' ? current : ''; }
    catch { message = ''; }
    if (typeof message === 'string') {
      for (const [detail, pattern] of LAUNCH_DETAIL_PATTERNS) if (pattern.test(message)) return detail;
    }
    try { current = (current as { cause?: unknown }).cause; }
    catch { break; }
  }
  return 'other';
}

/** A failure whose public projection is its reviewed code, never its text.
 * `message` keeps the exact private diagnostic for the 600-mode evidence file. */
export class DesktopAcceptanceError extends Error {
  readonly code: DesktopFailureCode;
  /** Optional closed-vocabulary sub-condition, never raw diagnostic text. */
  readonly evidence?: DesktopFailureEvidence;
  /** The original error for PRIVATE debugging; describeFailure never reads it. */
  override readonly cause?: unknown;
  /** Closed launch sub-cause for the job log; undefined for non-launch codes. */
  readonly launchDetail?: DesktopLaunchDetail;
  constructor(code: DesktopFailureCode, detail: string, evidence?: DesktopFailureEvidence, cause?: unknown,
    launchDetail?: DesktopLaunchDetail) {
    super(detail);
    this.name = 'DesktopAcceptanceError';
    this.code = code;
    this.evidence = evidence;
    this.cause = cause;
    if (launchDetail !== undefined) this.launchDetail = launchDetail;
  }
}

export interface PublishedDesktopFailure { code: DesktopFailureCode; explanation: string; evidence?: DesktopFailureEvidence;
  /** Only ever a closed-enum launch subphase token, never raw text. */
  phase?: LaunchSubphase }

/** The only failure data allowed in a public artifact or CI log. Anything that
 * is not one of our reviewed typed failures degrades to the generic code, so an
 * arbitrary upstream error can never publish tokens, keys or assertion dumps. */
export function describeFailure(error: unknown): PublishedDesktopFailure {
  // The permission phase builds `AggregateError[primary, rollback...]` when its
  // cleanup also fails. Unwrap it to the first reviewed failure in primary/cleanup order so a
  // typed primary is not hidden behind the generic code; if nothing carries a
  // reviewed type, the whole thing still degrades to `unclassified`.
  if (error instanceof AggregateError) {
    const typed = error.errors.map(item => describeFailure(item)).find(item => item.code !== 'unclassified');
    if (typed) return typed;
  }
  const code: DesktopFailureCode = error instanceof DesktopAcceptanceError ? error.code
    : error instanceof OidcApprovalError ? 'oidc-approval'
    : error instanceof MountedPermissionError ? 'pod-permission'
    : error instanceof PackagedOperationError ? 'pod-operation' : 'unclassified';
  const evidence = error instanceof DesktopAcceptanceError ? error.evidence
    : error instanceof OidcApprovalError ? error.condition
    : error instanceof MountedPermissionError || error instanceof PackagedOperationError ? error.condition : undefined;
  return { code, explanation: DESKTOP_FAILURE_EXPLANATIONS[code], ...(evidence ? { evidence } : {}) };
}

/** Allowlisted public failure list for stdout and the failure artifact. A code
 * that carries a safe sub-condition keeps it; a bare duplicate never replaces
 * an evidenced entry. */
export function publishedFailures(errors: unknown[]): PublishedDesktopFailure[] {
  const published = new Map<DesktopFailureCode, PublishedDesktopFailure>();
  for (const error of errors) {
    const failure = describeFailure(error);
    const existing = published.get(failure.code);
    if (!existing || (!existing.evidence && failure.evidence)) published.set(failure.code, failure);
  }
  return [...published.values()];
}

/**
 * Closed, publishable projection of the launch telemetry.
 *
 * Everything here is an enum, a bounded integer or a boolean already projected
 * by the fixture; there is deliberately no free-form field. This projection can
 * only DESCRIBE a failure: it never feeds a pass/fail decision.
 */
export function summarizeStartupTelemetry(telemetry: GatewayTelemetry | undefined): Record<string, unknown> | undefined {
  if (!telemetry) return undefined;
  const out: Record<string, unknown> = { probes: telemetry.probes };
  if (telemetry.lastOutcome !== undefined) out.lastOutcome = telemetry.lastOutcome;
  if (telemetry.lastHttpStatus !== undefined) out.lastHttpStatus = telemetry.lastHttpStatus;
  if (telemetry.elapsedMs !== undefined) out.elapsedMs = telemetry.elapsedMs;
  if (telemetry.appAlive !== undefined) out.appAlive = telemetry.appAlive;
  if (telemetry.startupLastEmittedAgeMs !== undefined) out.startupLastEmittedAgeMs = telemetry.startupLastEmittedAgeMs;
  if (telemetry.startupLastEmittedTerminal !== undefined) out.startupLastEmittedTerminal = telemetry.startupLastEmittedTerminal;
  if (telemetry.runtimeChildPresent !== undefined) out.runtimeChildPresent = telemetry.runtimeChildPresent;
  // Deliberately named "lastEmitted": this is the LAST FRAME THE APP WROTE, with
  // its own emission time and staleness. It is NOT re-observed live manager state
  // and must never be read as the state at timeout.
  if (telemetry.startupLastEmitted) {
    const startup = telemetry.startupLastEmitted;
    out.startupLastEmitted = {
      sequence: startup.sequence, emittedAtMs: startup.emittedAtMs,
      event: startup.event, managerState: startup.managerState, ownership: startup.ownership,
      childSeen: startup.childSeen, pidPresent: startup.pidPresent,
      ...(startup.exitCode === undefined ? {} : { exitCode: startup.exitCode }),
      ...(startup.signal === undefined ? {} : { signal: startup.signal }),
      ...(startup.errorClass === undefined ? {} : { errorClass: startup.errorClass }),
      ...(startup.outputClass === undefined ? {} : { outputClass: startup.outputClass }),
    };
  }
  if (telemetry.modulePresence) {
    out.modules = telemetry.modulePresence.map(row => ({ id: row.id,
      pointerPresent: row.pointerPresent, anyPackagedTree: row.anyPackagedTree }));
  }
  return out;
}

/** The publishable launch sub-cause: only for a packaged-launch projection, and
 * only when the stored value is a reviewed closed token (never the raw type). */
function closedLaunchDetail(errors: unknown[], code: DesktopFailureCode): DesktopLaunchDetail | undefined {
  if (code !== 'packaged-launch') return undefined;
  for (const error of errors) {
    if (!(error instanceof DesktopAcceptanceError) || error.code !== 'packaged-launch') continue;
    const candidate: unknown = error.launchDetail;
    if (isDesktopLaunchDetail(candidate)) return candidate;
  }
  return undefined;
}

/** The closed detail token of a mounted-permission failure, if one exists. */
function closedMountedDetail(errors: unknown[]): MountedPermissionDetail | undefined {
  for (const error of errors) {
    if (error instanceof MountedPermissionError && error.detail !== undefined) return error.detail;
  }
  return undefined;
}

/**
 * The ONE safe failure line for the job log.
 *
 * Emitted for EVERY failed stage, not only launch: a pod-permission or
 * operation failure must be observable too. Only reviewed closed tokens appear
 * (code, evidence sub-condition, detail enum, phase); never a message, body,
 * URL or token.
 */
export function failureLine(published: PublishedDesktopFailure, failures: unknown[],
  launchPhase: LaunchSubphase | undefined,
  launchTelemetry: GatewayTelemetry | undefined): Record<string, unknown> {
  const detail = closedMountedDetail(failures);
  const launchDetail = closedLaunchDetail(failures, published.code);
  const launch = isLaunchSubphase(launchPhase);
  return { runner: 'desktop-permission-acceptance', failed: true,
    code: published.code,
    ...(published.evidence === undefined ? {} : { evidence: published.evidence }),
    ...(detail === undefined ? {} : { detail }),
    ...(launchDetail === undefined ? {} : { launchDetail }),
    ...(launch ? { phase: launchPhase } : {}),
    ...(launch
      ? { explanation: DESKTOP_FAILURE_EXPLANATIONS[published.code],
          ...(launchTelemetry ? { telemetry: summarizeStartupTelemetry(launchTelemetry) } : {}) }
      : {}) };
}

function privateError(error: unknown): unknown {
  const cause = error instanceof OidcApprovalError || error instanceof MountedPermissionError
    || error instanceof PackagedOperationError || error instanceof DesktopAcceptanceError ? error.cause : undefined;
  // The closed transport token is the ONLY diagnostic added here, and it comes
  // from the provider module's single finite-kind authority. It is never
  // recomputed from raw error text, so the private file gains no second table.
  const transport = error instanceof PlatformProviderError && isPlatformTransportKind(error.transport)
    ? error.transport : undefined;
  return error instanceof Error ? { name: error.name, message: error.message, stack: error.stack,
    ...(transport === undefined ? {} : { transport }),
    ...(cause === undefined ? {} : { cause: privateError(cause) }),
    ...(error instanceof AggregateError ? { errors: error.errors.map(privateError) } : {}) }
    : { name: 'unknown', message: String(error) };
}

/** Adapt actual renderer responses for the existing Node ORM/task acceptance helper.
 * Browser SDK still creates authentication and transport; no headers are copied from a different request.
 */
function mountedPodFetch(phase: MountedPodPermissionPhase, podUrl: string): typeof fetch {
  return (async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    const headers = Object.fromEntries(new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).entries());
    if (Object.keys(headers).some(key => ['authorization', 'dpop', 'cookie'].includes(key))) throw new DesktopAcceptanceError('pod-permission', 'Unexpected second Pod credential source');
    const body = typeof init?.body === 'string' ? init.body : input instanceof Request && method !== 'GET' && method !== 'HEAD' ? await input.text() : undefined;
    if (init?.body !== undefined && typeof init.body !== 'string') throw new DesktopAcceptanceError('pod-permission', 'Unsupported acceptance Pod body');
    const result = await phase.handle.evaluate(async ({ host }, input) => {
      const target = new URL(input.url), pod = new URL(input.podUrl);
      if (target.origin !== pod.origin || !target.pathname.startsWith(pod.pathname) || target.username || target.password
        || host.solid.pod?.status !== 'ready' || host.solid.pod.current.podUrl !== input.podUrl) throw new DesktopAcceptanceError('task-isolation', 'Task acceptance escaped the retained Pod');
      const response = await host.solid.session.fetch(input.url, { method: input.method, headers: input.headers,
        ...(input.body === undefined ? {} : { body: input.body }), signal: AbortSignal.timeout(20_000), redirect: 'error' });
      return { status: response.status, headers: Object.fromEntries(response.headers.entries()), body: await response.text() };
    }, { url, podUrl, method, headers, body });
    const response = new Response(method === 'HEAD' || [204, 205, 304].includes(result.status) ? null : result.body,
      { status: result.status, headers: result.headers });
    Object.defineProperty(response, 'url', { value: url });
    return response;
  }) as typeof fetch;
}

export function rendererOwnerFetch(page: Page, gateway: string, podUrl: string, key: string): typeof fetch {
  return (async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const method = init?.method ?? 'GET';
    if (init?.body !== undefined && typeof init.body !== 'string') throw new DesktopAcceptanceError('task-isolation', 'Unsupported acceptance API body');
    const signal = init?.signal ?? AbortSignal.timeout(20_000);
    signal.throwIfAborted();
    const controller = await page.evaluateHandle(() => new AbortController());
    const abort = () => { void controller.evaluate(value => value.abort()).catch(() => undefined); };
    signal.addEventListener('abort', abort, { once: true });
    try {
      signal.throwIfAborted();
      const result = await page.evaluate(async input => {
        const target = new URL(input.url), gateway = new URL(input.gateway);
        if (target.origin !== window.location.origin || target.origin !== gateway.origin || target.username || target.password || target.hash
          || !(target.pathname === '/api/tasks' || target.pathname.startsWith('/api/tasks/')
            || target.pathname === '/api/ai/task-credentials' || target.pathname.startsWith('/api/ai/task-credentials/'))) {
          throw new DesktopAcceptanceError('task-isolation', 'Task acceptance API is outside the owned Gateway');
        }
        const response = await fetch(target.href, { method: input.method, redirect: 'error', signal: input.controller.signal,
          headers: { Authorization: `Bearer ${input.key}`, 'X-Xpod-Pod-Url': input.podUrl, 'Content-Type': 'application/json' },
          ...(input.body === undefined ? {} : { body: input.body }) });
        return { status: response.status, body: await response.text(), headers: Object.fromEntries(response.headers.entries()) };
      }, { url, gateway, podUrl, key, method, body: init?.body as string | undefined, controller });
      return new Response([204, 205, 304].includes(result.status) ? null : result.body, { status: result.status, headers: result.headers });
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      throw error;
    } finally {
      signal.removeEventListener('abort', abort);
      await controller.dispose();
    }
  }) as typeof fetch;
}

export function requestPackagedForeignRun(ownerFetch: typeof fetch, gateway: string, runId: string, approval: string): Promise<Response> {
  return ownerFetch(new URL(`/api/tasks/resume?id=${encodeURIComponent(runId)}`, gateway),
    { method: 'POST', body: JSON.stringify({ approval }) });
}

export async function acceptPackagedDesktopPermissions(options: PackagedPermissionOptions): Promise<void> {
  let stage: Stage = 'input';
  let failedStage: Stage | undefined;
  let primaryFailure: unknown;
  const failures: unknown[] = [];
  let fixture: OwnedPackagedDesktop | undefined;
  let phase: MountedPodPermissionPhase | undefined;
  let keyHandle: MountedPodPermissionPhase['handle'] | undefined;
  let provider: Awaited<ReturnType<typeof createConfirmedMountedProvider>> | undefined;
  let platformProvider: PlatformProviderHandle | undefined;
  let key: Awaited<ReturnType<typeof createMountedKeyInUi>> | undefined;
  let fixtureCleanup: Awaited<ReturnType<OwnedPackagedDesktop['close']>> | undefined;
  let record: Record<string, unknown> | undefined;
  /** Last CLOSED-ENUM launch subphase reached; published only as an enum token. */
  let launchPhase: LaunchSubphase | undefined;
  let launchTelemetry: ReturnType<typeof readGatewayTelemetry>;
  let taskSnapshot: LiveTaskEvidence | undefined;
  const advance = (next: Stage): void => { stage = next; console.log(JSON.stringify({ stage })); };
  await mkdir(options.privateDirectory, { recursive: true, mode: 0o700 });
  try {
    if (!/^[a-f0-9]{40}$/u.test(options.sourceSha)) throw new DesktopAcceptanceError('invalid-arguments', 'Invalid source SHA');
    await verifyPackagedSourceCheckout({ cwd: process.cwd(), sourceSha: options.sourceSha, version: options.version });
    let externalConfiguration: Awaited<ReturnType<typeof parseKeyFile>>;
    if (options.keyFile !== undefined) {
      if ((await stat(options.keyFile)).mode & 0o077) throw new DesktopAcceptanceError('provider-input', 'Provider key file is not private');
      externalConfiguration = parseKeyFile(await readFile(options.keyFile, 'utf8'));
      if (!externalConfiguration?.apiKey || !externalConfiguration.expected.length) {
        throw new DesktopAcceptanceError('provider-input', 'Missing declared provider acceptance input');
      }
    }
    advance('launch');
    try {
      fixture = await launchOwnedPackagedDesktop({ archive: options.archive, version: options.version,
        issuer: options.issuer, evidenceDirectory: options.privateDirectory,
        // Closed enum only: the fixture can never hand back a path, URL, argv or
        // message here, so this line is safe to publish.
        onPhase: (phase) => {
          if (!isLaunchSubphase(phase)) return;
          launchPhase = phase;
          console.log(JSON.stringify({ stage: 'launch', phase }));
        },
        // Private only: the App and its runtime print the real errors here. It is
        // never published in the log; CI seals the private directory on failure.
        onProcessOutput: (stream, chunk) => {
          appendFileSync(path.join(options.privateDirectory, 'app-output.private.log'), `[${stream}] ${chunk}`,
            { mode: 0o600 });
        } });
    } catch (error) {
      launchTelemetry = readGatewayTelemetry(error);
      // The fixture raises bare Errors, which the reviewed mapping would degrade
      // to `unclassified`. Attribute ONLY those to the already-audited
      // `packaged-launch` code: any error that already carries a reviewed type
      // (a permission/consent/operation failure surfacing through launch) must
      // keep its own precise code, so this reclassification can never mask it.
      if (describeFailure(error).code !== 'unclassified') throw error;
      // Public projection is the fixed code + enum phase. The ORIGINAL error is
      // preserved as `cause` so privateError() still records its real message and
      // stack in the 0600 evidence file - public sanitisation must not blind
      // private debugging.
      throw new DesktopAcceptanceError('packaged-launch',
        error instanceof Error ? error.message : 'packaged launch failed', undefined, error,
        classifyLaunchDetail(error));
    }
    const { page, gateway } = fixture;
    advance('provision');
    const status = await (await fetch(new URL('provision/status', gateway), { signal: AbortSignal.timeout(35_000) })).json() as {
      registered?: boolean; managed?: boolean; provisionCode?: string; publicRoute?: { configured?: boolean; available?: boolean };
    };
    if (status.registered !== true || status.managed !== true || !status.provisionCode
      || status.publicRoute?.configured !== false || status.publicRoute.available !== false) throw new DesktopAcceptanceError('local-authority', 'Fresh packaged Local authority or no-public-route proof is missing');
    const route = await discoverSolidLocalRoute({ fetch, localBaseUrl: gateway, statusUrl: new URL('provision/status', gateway).href });
    if (!route || route.localBaseUrl !== gateway) throw new DesktopAcceptanceError('local-authority', 'Packaged runtime did not verify its own Local transport');
    const account = await createCloudAccountPassword(options.issuer, 'desktop-permission');
    await privateJson(options.privateDirectory, 'account-private.json', account);
    const unique = randomUUID().slice(0, 8);
    const bindings = [];
    for (const username of [`desktop-a-${unique}`, `desktop-b-${unique}`]) {
      // Each profile is prepared by Cloud and independently finalized against
      // the same Local runtime. One WebID with two bindings is a different case.
      bindings.push(...await prepareManagedLocalAcceptancePods({ baseUrl: options.issuer, localBaseUrl: gateway,
        canonicalBaseUrl: route.canonicalBaseUrl, authorization: account.authorization, controls: account.controls,
        usernames: [username], provisionCode: status.provisionCode }));
    }
    await privateJson(options.privateDirectory, 'bindings-private.json', bindings);
    assertIndependentPackagedBindings(bindings, options.issuer);
    for (const binding of bindings) await verifyPublicCloudCard(binding.webId, [binding.storageUrl]);
    const podEvidence = [];
    let firstInvocation: string | undefined;
    let originalRun: string | undefined;
    let originalApproval: string | undefined;
    let originalTaskIds: string[] = [];
    let allCallbacks = true;
    const configurationHome = path.join(fixture.directory, 'profile', 'client-config-home');
    for (const [index, binding] of bindings.entries()) {
      advance(index === 0 ? 'pod-a' : 'pod-b');
      const trace: BrowserOidcTrace = await completeOidcLogin(page, { email: account.email, password: account.password,
        webId: binding.webId, podUrl: binding.storageUrl }, { baseUrl: gateway, startUrl: index === 0 ? new URL('ai-connections', gateway).href : undefined,
        requireCallbackEvidence: true, rememberAccount: true, rememberClient: true, timeoutMs: 90_000,
        ready: async page => {
          const runtime = await readBrowserXpodRuntime(page).catch(() => undefined);
          return runtime?.status === 'authenticated' && runtime.webId === binding.webId && runtime.podUrl === binding.storageUrl;
        } });
      await privateJson(options.privateDirectory, `oidc-${index}-private.json`, trace);
      // A single offered binding renders no chooser, so the exact binding is
      // proven by an observed explicit selection, or by that rendered
      // no-chooser shape together with an authenticated runtime binding that
      // matches the target. The no-chooser shape is not itself user consent;
      // callback/PKCE evidence is required in both paths.
      const bindingProven = consentBindingProven(trace, binding,
        await readBrowserXpodRuntime(page).catch(() => undefined));
      allCallbacks &&= bindingProven;
      if (!bindingProven) throw new DesktopAcceptanceError('consent-binding', 'Actual browser callback or exact Consent binding proof is missing');
      if (trace.rememberClientRequested !== true || trace.rememberClientObserved !== true || trace.consentRememberPosted !== true) {
        const evidence: DesktopFailureEvidence = trace.rememberClientBlocked === 'disabled' ? 'choice-disabled'
          : trace.rememberClientRequested !== true ? 'choice-not-offered'
          : trace.rememberClientObserved !== true ? 'choice-not-retained' : 'remember-not-posted';
        throw new DesktopAcceptanceError('remember-grant', 'The remembered-grant bootstrap did not set and retain the explicit remember-client choice: '
          + `requested=${String(trace.rememberClientRequested)} observed=${String(trace.rememberClientObserved)} `
          + `posted=${String(trace.consentRememberPosted)}`, evidence);
      }
      phase = await acceptMountedPodPermissions(page, { webId: binding.webId, podUrl: binding.storageUrl });
      const descriptor = await attributeMountedOperation('service-access',
        () => phase!.handle.evaluate(({ controller }) => controller.client!.getServiceAccess()));
      const invocation = requirePackagedInvocationKey(descriptor);
      if (index === 0) firstInvocation = invocation;
      advance(index === 0 ? 'operations-a' : 'operations-b');
      let mountedInput: { id: Parameters<typeof createConfirmedMountedProvider>[1]['provider'];
        offeringId: string; apiKey: string; baseUrl?: string; expected: string[] };
      if (externalConfiguration) {
        mountedInput = { id: externalConfiguration.id, offeringId: externalConfiguration.offeringId,
          apiKey: externalConfiguration.apiKey, baseUrl: externalConfiguration.baseUrl, expected: externalConfiguration.expected };
      } else {
        // Default platform path: the same owned test account issues a normal
        // Account client credential once the authoritative binding WebID is
        // known. The Local mounted Pod registers it as its own custom
        // OpenAI-compatible provider; the key never goes to a file.
        platformProvider = await attributePackagedOperation('provider-create', () =>
          configureDefaultPlatformProvider({ baseUrl: options.issuer, authorization: account.authorization,
            controls: account.controls, webId: binding.webId, fetchImpl: fetch }));
        mountedInput = { id: 'custom', offeringId: platformProvider.provider.offeringId,
          apiKey: platformProvider.provider.apiKey, baseUrl: platformProvider.provider.baseUrl,
          expected: platformProvider.provider.expected };
      }
      provider = await createConfirmedMountedProvider(phase, { provider: mountedInput.id,
        credential: { apiKey: mountedInput.apiKey, offeringId: mountedInput.offeringId,
          baseUrl: mountedInput.baseUrl, proxyUrl: process.env.XPOD_AI_PROXY_URL?.trim() || undefined,
          label: `desktop-${unique}-${index}` }, expectedModels: mountedInput.expected });
      // Account controls may commit a new host after the Pod-only handle was
      // retained. Keep the original grant actor for restore; bind Key UI work
      // to the current committed host with the exact same identity/storage.
      keyHandle = await attributePackagedOperation('key-dialog', () => captureBrowserAiConnections(page, {
        webId: binding.webId, podUrl: binding.storageUrl, requireAccountActor: true,
      }));
      key = await attributePackagedOperation('key-dialog', () => createMountedKeyInUi(page, { ...phase!, handle: keyHandle! }, { name: `desktop-${unique}-${index}`, configurationHome, gateway,
        accountCredentialControl: account.controls.account?.clientCredentials ?? '' }));
      // Models reuse and the first Chat both use the real Account-issued Solid key.
      // Internal invocation stays only in the separate negative cross-Pod check.
      // These are independent observations. Await both
      // before cleanup so one failure cannot hide or interrupt the other request.
      const [heldOutcome, chatOutcome] = await Promise.allSettled([
        attributePackagedOperation('held-credential', () =>
          acceptHeldSolidCredential(page, { gateway, podUrl: binding.storageUrl, key: key!.key, model: provider!.model })),
        attributePackagedOperation('first-chat', () => acceptMountedFirstChat(page,
          { gateway, podUrl: binding.storageUrl, key: key!.key, model: provider!.model, marker: `XPOD_${unique}_${index}` })),
      ]);
      await privateJson(options.privateDirectory, `operation-attempt-${index}-private.json`, {
        held: heldOutcome.status === 'fulfilled' ? { passed: true } : { passed: false, error: privateError(heldOutcome.reason) },
        chat: chatOutcome.status === 'fulfilled' ? { passed: true, observation: chatOutcome.value }
          : { passed: false, error: privateError(chatOutcome.reason) },
      });
      if (heldOutcome.status === 'rejected' || chatOutcome.status === 'rejected') {
        throw new AggregateError([heldOutcome, chatOutcome].flatMap(result => result.status === 'rejected' ? [result.reason] : []),
          'Mounted models reuse or first Chat failed');
      }
      const samePodReuse = heldOutcome.value;
      const chat = chatOutcome.value;
      await privateJson(options.privateDirectory, `operations-${index}-private.json`, {
        credentialId: provider.credentialId, model: provider.model, quotaObserved: provider.quotaObserved,
        quotaStatus: provider.quotaStatus,
        keyId: key.id, accountActor: key.accountActor, samePodReuse, chat,
      });
      if (index === 0) {
        const podFetch = mountedPodFetch(phase, binding.storageUrl);
        const task = await acceptLiveTaskApproval({ mode: 'device', gateway, podUrl: binding.storageUrl, webId: binding.webId,
          ownerInterfaceKey: key.key, ownerFetch: rendererOwnerFetch(page, gateway, binding.storageUrl, key.key),
          session: { info: { webId: binding.webId, isLoggedIn: true }, fetch: podFetch },
          onEvidence: evidence => { taskSnapshot = evidence; } });
        if (!task.ok || !task.cleanup.ok || task.cases.length !== 3) throw new DesktopAcceptanceError('task-isolation', 'Actual packaged task approval/Stop cleanup failed');
        originalRun = task.cases[0].runId;
        originalApproval = task.cases[0].approval;
        originalTaskIds = task.cases.flatMap(row => row.taskId ? [row.taskId] : []);
        if (new Set(originalTaskIds).size !== 3) throw new DesktopAcceptanceError('task-isolation', 'Actual first-Pod task IDs are incomplete');
        const rows = await rendererOwnerFetch(page, gateway, binding.storageUrl, key.key)(new URL('/api/tasks', gateway));
        if (rows.status !== 200) throw new DesktopAcceptanceError('task-isolation', 'Cannot independently read first-Pod task rows');
        assertOwnedTaskRows(await rows.json(), originalTaskIds);
      } else {
        if (!firstInvocation || !originalRun || !originalApproval) throw new DesktopAcceptanceError('task-isolation', 'Missing actual first-Pod capability/Run/approval');
        const rows = await rendererOwnerFetch(page, gateway, binding.storageUrl, key.key)(new URL('/api/tasks', gateway));
        if (rows.status !== 200 || originalTaskIds.length !== 3) throw new DesktopAcceptanceError('task-isolation', 'Cannot independently read second-Pod task rows');
        assertOwnedTaskRows(await rows.json(), [], true);
        const writes = observeOwnedPodTraffic(page, binding.storageUrl);
        try {
          const foreign = await page.evaluate(async input => {
            const response = await fetch(new URL('/api/ai/providers', window.location.origin), {
              headers: { Authorization: `Bearer ${input.token}`, 'X-Xpod-Pod-Url': input.podUrl },
              redirect: 'error', signal: AbortSignal.timeout(20_000) });
            await response.arrayBuffer(); return response.status;
          }, { token: firstInvocation, podUrl: binding.storageUrl });
          const resumed = await requestPackagedForeignRun(rendererOwnerFetch(page, gateway, binding.storageUrl, key.key),
            gateway, originalRun, originalApproval);
          const resumeBody = await resumed.text();
          const resumeResult = JSON.parse(resumeBody) as { taskResumeStage?: string };
          await privateJson(options.privateDirectory, 'cross-pod-private.json', { foreign, status: resumed.status, body: resumeBody });
          const traffic = writes.snapshot();
          if (foreign !== 403 || resumed.status !== 400 || resumeResult.taskResumeStage !== 'route_run_read'
            || traffic.writes !== 0 || !/not found|找不到|不存在/iu.test(resumeBody)) {
            throw new DesktopAcceptanceError('task-isolation', 'Actual cross-Pod capability or old Run rejection failed');
          }
        } finally { writes.stop(); }
      }
      podEvidence.push({ ...phase.evidence, webIdSha256: createHash('sha256').update(binding.webId).digest('hex'), selectedInUi: true,
        // Public: the quota capability was handled safely, not that the provider
        // reported quota capacity. The actual status stays in the private file.
        management: { configuration: true, models: true, quota: true } });
      await attributePackagedOperation('key-cleanup', () => key!.remove()); key = undefined;
      await keyHandle.dispose(); keyHandle = undefined;
      await provider.remove(); provider = undefined;
      if (platformProvider) {
        await attributePackagedOperation('provider-cleanup', () => platformProvider!.revoke());
        platformProvider = undefined;
      }
      await phase.restore(); await phase.handle.dispose(); phase = undefined;
      if (index === 0) {
        advance('switch');
        await page.getByRole('button', { name: /打开 .* 的个人卡片/u }).click();
        await page.getByRole('button', { name: '切换 WebID', exact: true }).click();
      }
    }
    record = { schemaVersion: 1, kind: 'desktop-permission-acceptance', ok: true,
      sourceSha: options.sourceSha, version: options.version, archive: fixture.archive, runtime: fixture.runtime,
      identity: { cloudCard: true, independentWebIds: true, independentStorage: true, noPublicRoute: true, browserCallback: allCallbacks },
      pods: podEvidence,
      operations: { accountActor: true, keyCreate: true, keyList: true, keyRevoke: true, collectionConfirmed: true,
        conflictCount: 0, chatStatus: 200, chatBodyMatches: true, chatDispatches: 1,
        samePodReuse: true, crossPodRejected: true, isolatedRows: true, oldRunRejected: true } };
  } catch (error) { failedStage = stage; primaryFailure = error; failures.push(error); }
  finally {
    advance('cleanup');
    try { if (taskSnapshot) await privateJson(options.privateDirectory, 'tasks-private.json', taskSnapshot); }
    catch (error) { failures.push(error); }
    for (const cleanup of [async () => { if (key) await attributePackagedOperation('key-cleanup', () => key!.remove()); },
      async () => { if (provider) await provider.remove(); },
      async () => { if (platformProvider) await attributePackagedOperation('provider-cleanup', () => platformProvider!.revoke()); },
      async () => { if (phase) await phase.restore(); }]) {
      try { await cleanup(); } catch (error) { failures.push(error); }
    }
    try { if (phase) await phase.handle.dispose(); } catch (error) { failures.push(error); }
    try { if (keyHandle) await keyHandle.dispose(); } catch (error) { failures.push(error); }
    try { if (fixture) fixtureCleanup = await fixture.close(); } catch (error) { failures.push(error); }
  }
  if (failures.length || !record || !fixtureCleanup || !fixture) {
    const failed = failedStage ?? stage;
    await privateJson(options.privateDirectory, 'failure-private.json', { stage: failed, errors: failures.map(privateError) });
    // A failed run must stay diagnosable even when the workflow skips the
    // private upload. This record publishes only the allowlisted stage and
    // reviewed failure codes; the raw errors stay in the 600-mode private file.
    // ONE projection is used for the safe record and the job log, so the
    // published code and its closed launch detail can never disagree.
    const published = describeFailure(primaryFailure ?? failures[0]);
    const safeLaunchDetail = closedLaunchDetail(failures, published.code);
    await writeFile(path.join(options.privateDirectory, SAFE_FAILURE_FILE), JSON.stringify({ schemaVersion: 1,
      kind: 'desktop-permission-failure', sourceSha: options.sourceSha, version: options.version, stage: failed,
      ...(failed === 'launch' && isLaunchSubphase(launchPhase) ? { phase: launchPhase } : {}),
      ...(failed === 'launch' && safeLaunchDetail !== undefined
        ? { launchDetail: safeLaunchDetail } : {}),
      failures: publishedFailures(failures),
      ...(failed === 'launch' && launchTelemetry ? { launchTelemetry } : {}),
      ...(taskSnapshot ? { task: summarizeLiveTaskFailure(taskSnapshot) } : {}) }, null, 2) + '\n', { mode: 0o644 });
    // The stdout projection must name the real reviewed code, so a CI run stays
    // diagnosable without the private evidence upload. Only closed enums leave
    // this process: no child text, path, argv, URL or message.
    // UNCONDITIONAL safe line: a failure that never reached the launch phase
    // (pod-permission/operation stages) must still be observable in the job log.
    // Only closed tokens leave this process: the reviewed code, the closed
    // evidence sub-condition, and the closed detail enum. Never a message, body,
    // URL or token.
    console.log(JSON.stringify(failureLine(published, failures, launchPhase, launchTelemetry)));
    throw new DesktopAcceptanceError(published.code,
      `Packaged desktop permission acceptance failed at stage=${failed}; private evidence retained`, published.evidence);
  }
  advance('verify');
  record.cleanup = { ...fixtureCleanup, providerRemoved: true, keyRemoved: true, attributedGrantsRestored: true };
  record.completedAt = new Date().toISOString();
  // The launcher CLI is versioned independently of the desktop candidate, so the
  // expected CLI version comes from this archive's own packaged CLI manifest -
  // not from `options.version` and not from the observed `--version` output.
  const archiveRuntime = await readArchiveRuntime(options.archive);
  if (archiveRuntime.desktopVersion !== undefined && archiveRuntime.desktopVersion !== options.version) {
    throw new DesktopAcceptanceError('evidence-contract', 'Desktop archive version differs from the declared candidate');
  }
  if (fixture.runtime.binarySha256 !== archiveRuntime.launcherSha256) {
    throw new DesktopAcceptanceError('evidence-contract', 'Observed launcher is not the archived launcher');
  }
  const result = verifyEvidence(record, { sourceSha: options.sourceSha, version: options.version,
    cliVersion: archiveRuntime.cliVersion, archive: fixture.archive,
    runtimeBinarySha256: fixture.runtime.binarySha256, resourceIds: AI_CONNECTIONS_SERVICE_RESOURCE_IDS });
  if (!result.valid) {
    await privateJson(options.privateDirectory, 'verification-private.json', { result, record });
    throw new DesktopAcceptanceError('evidence-contract', 'Produced desktop evidence failed the strict contract');
  }
  await writeFile(options.evidenceFile, JSON.stringify(record, null, 2) + '\n');
}

const PACKAGED_ARGUMENTS = ['--archive', '--version', '--source-sha', '--issuer', '--key-file', '--private-directory', '--evidence'] as const;
const PACKAGED_REQUIRED_ARGUMENTS = ['--archive', '--version', '--source-sha', '--issuer', '--private-directory', '--evidence'] as const;

/** `--key-file` is an explicit external diagnostic only; omitting it keeps the
 * default platform path and never invents an empty provider file. */
export function parsePackagedPermissionArguments(argv: string[]): PackagedPermissionOptions {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    if (!(PACKAGED_ARGUMENTS as readonly string[]).includes(argv[index]) || !argv[index + 1] || values.has(argv[index])) {
      throw new DesktopAcceptanceError('invalid-arguments', 'Invalid packaged runner argument');
    }
    values.set(argv[index], argv[index + 1]);
  }
  if (PACKAGED_REQUIRED_ARGUMENTS.some(key => !values.has(key))) throw new DesktopAcceptanceError('invalid-arguments', 'Missing packaged runner argument');
  return { archive: values.get('--archive')!, version: values.get('--version')!,
    sourceSha: values.get('--source-sha')!, issuer: values.get('--issuer')!,
    ...(values.has('--key-file') ? { keyFile: values.get('--key-file')! } : {}),
    privateDirectory: values.get('--private-directory')!, evidenceFile: values.get('--evidence')! };
}

async function main(argv: string[]): Promise<void> {
  await acceptPackagedDesktopPermissions(parsePackagedPermissionArguments(argv));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(JSON.stringify({ runner: 'desktop-permission-acceptance', failed: true, ...describeFailure(error) }));
    process.exitCode = 1;
  });
}
