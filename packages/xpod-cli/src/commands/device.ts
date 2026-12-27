import * as os from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Argv, CommandModule } from 'yargs';
import {
  accountSessionStore,
  createAccountClientCredentials,
  discoverPodRootFromWebId,
  getAccountDataResult,
  getClientCredentials,
  getStoredAuthStatus,
  loadCredentials,
  normalizeBaseUrl,
  requireAuthContext,
  type AuthStatus,
  type CliAuthContext,
  type StoredCredentials,
} from '@undefineds.co/xpod-client';
import { CliCommandError, handleCliError, writeJsonResult } from '../lib/output';

export type DeviceRole = 'workstation' | 'controller' | 'observer';

export const DEVICE_ROLES: readonly DeviceRole[] = ['workstation', 'controller', 'observer'];

const DEFAULT_LOCAL_GATEWAY_URL = 'http://127.0.0.1:3000';
const DEFAULT_HTTP_TIMEOUT_MS = 8_000;
const LOCAL_STATUS_TIMEOUT_MS = 3_000;
const DEFAULT_WAIT_TIMEOUT_MS = 120_000;
const DEFAULT_WAIT_INTERVAL_MS = 2_000;
const PAIRINGS_PATH = '/v1/runs/device-pairings';
const DEVICE_PAIRING_REQUESTS_PATH = '/v1/runs/device-pairing-requests';
const DEVICE_AUTH_PATH = '/v1/auth/device';
const TASK_EXECUTION_PATH = '/api/tasks/execution';
const TASK_EXECUTION_CONCURRENCY_PATH = '/api/tasks/execution/concurrency';
const TASK_CREDENTIALS_PATH = '/api/ai/task-credentials';
const SERVICE_STATUS_PATH = '/service/status';

const UUID_PATTERN = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu;
const DEVICE_ID_PATTERN = /^[\w.-]{1,128}$/u;
const USER_CODE_PATTERN = /^[A-Za-z0-9]{4}-?[A-Za-z0-9]{4}$/u;
const SECRET_VALUE_PATTERN = /(?:sk-[A-Za-z0-9+/=]{12,}|Bearer\s+\S+|XpodNode\s+\S+)/gu;

export interface ServiceStatusEntry {
  name: string;
  status: string;
  pid?: number;
  uptime?: number;
  restartCount?: number;
  lastExitCode?: number;
}

export interface LocalGatewayStatus {
  url: string;
  reachable: boolean;
  ready: boolean;
  httpStatus?: number;
  services: ServiceStatusEntry[];
  error?: string;
}

export interface DeviceExecutorSummary {
  runner: string;
  label: string;
  selectable?: boolean;
  sessionRestore?: string;
  reasonCode?: string;
}

export interface DeviceWorkspaceSummary {
  runner: string;
  workspace: string;
}

export interface DeviceConcurrencySummary {
  limit: number;
  defaultLimit: number;
  mode: 'auto' | 'custom';
  min: number;
  max: number;
  running: number;
  waitingInput: number;
  available: number;
}

export interface DeviceExecutionSummary {
  deviceId: string;
  piWorkspace?: string;
  continuesPi?: boolean;
  acceptsManagedSchedules?: boolean;
  executors: DeviceExecutorSummary[];
  workspaces: DeviceWorkspaceSummary[];
  concurrency?: DeviceConcurrencySummary;
}

export interface DeviceConcurrencyResult {
  action: 'get' | 'set';
  url: string;
  podIri: string;
  deviceId?: string;
  requested?: 'auto' | number;
  concurrency: DeviceConcurrencySummary;
}

export interface TaskCredentialMeta {
  credentialRef: string;
  status: string;
  issuer?: string;
  version?: number;
  createdAt?: string;
  expiresAt?: string;
}

export interface DevicePairingView {
  id: string;
  deviceId: string;
  label?: string;
  confirmed: boolean;
  origin?: string;
  expiresAt?: number;
  needsRepair?: boolean;
}

export interface DevicePairingCandidate {
  deviceId: string;
  label?: string;
}

export interface DevicePairingList {
  pairings: DevicePairingView[];
  candidates: DevicePairingCandidate[];
}

export interface DeviceStatusResult {
  local: LocalGatewayStatus;
  auth: AuthStatus;
  execution?: DeviceExecutionSummary;
  executionError?: string;
  taskCredentials?: TaskCredentialMeta[];
  taskCredentialsError?: string;
  cloud?: {
    url: string;
    podIri: string;
    reachable: boolean;
    pairings: DevicePairingView[];
    candidates: DevicePairingCandidate[];
    error?: string;
  };
}

export interface DeviceListEntry {
  deviceId: string;
  label?: string;
  status: 'online' | 'confirmed' | 'pending' | 'needs_repair' | 'candidate';
  source: 'local' | 'pairing' | 'candidate';
  pairingId?: string;
  origin?: string;
  podIri?: string;
  expiresAt?: number;
  role?: DeviceRole;
  executors?: string[];
  acceptsManagedSchedules?: boolean;
}

export interface DeviceListResult {
  url: string;
  podIri: string;
  devices: DeviceListEntry[];
  warnings: string[];
}

export interface DeviceConnectResult {
  cloudUrl: string;
  localUrl?: string;
  podIri: string;
  webId: string;
  role: DeviceRole;
  label: string;
  deviceId?: string;
  localReachable: boolean;
  pairing?: DevicePairingView;
  status: 'connected' | 'pending_confirmation' | 'unregistered' | 'local_only';
  nextStep?: string;
  candidates?: DevicePairingCandidate[];
  taskCredential?: {
    action: 'created' | 'activated' | 'already_active' | 'skipped' | 'unavailable';
    credentialRef?: string;
    status?: string;
    reason?: string;
  };
}

export interface DeviceApproveResult {
  action: 'confirmed' | 'requested' | 'already_confirmed' | 'awaiting_device_confirmation' | 'device_code_approved';
  target: string;
  url: string;
  podIri?: string;
  deviceId?: string;
  pairingId?: string;
  confirmed?: boolean;
  origin?: string;
  expiresAt?: number;
  userCode?: string;
  nextStep?: string;
}

export interface DeviceDisconnectResult {
  url: string;
  podIri: string;
  target: string;
  removedPairingIds: string[];
  deviceId?: string;
}

export interface DeviceClientDeps {
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
  loadCredentialsImpl?: () => StoredCredentials | null;
  getStoredAuthStatusImpl?: (urlOverride?: string) => AuthStatus;
  requireAuthContextImpl?: (options?: { url?: string }) => Promise<CliAuthContext>;
  discoverPodRootImpl?: typeof discoverPodRootFromWebId;
  sleepImpl?: (ms: number) => Promise<void>;
  nowImpl?: () => number;
  hostnameImpl?: () => string;
  accountSessionStoreImpl?: Pick<typeof accountSessionStore, 'load'>;
  getAccountDataImpl?: typeof getAccountDataResult;
  createAccountClientCredentialsImpl?: typeof createAccountClientCredentials;
}

export interface DeviceStatusOptions extends DeviceClientDeps {
  url?: string;
  cloud?: string;
  podUrl?: string;
}

export interface DeviceListOptions extends DeviceClientDeps {
  url?: string;
  podUrl?: string;
}

export interface DeviceConnectOptions extends DeviceClientDeps {
  cloud?: string;
  local?: string;
  podUrl?: string;
  deviceId?: string;
  role?: DeviceRole;
  label?: string;
  activateGrant?: boolean;
  wait?: boolean;
  waitTimeoutMs?: number;
  waitIntervalMs?: number;
  nodeToken?: string;
}

export interface DeviceApproveOptions extends DeviceClientDeps {
  target: string;
  url?: string;
  podUrl?: string;
  deviceId?: string;
  nodeToken?: string;
}

export interface DeviceDisconnectOptions extends DeviceClientDeps {
  target: string;
  url?: string;
  podUrl?: string;
}

export interface DeviceConcurrencyOptions extends DeviceClientDeps {
  value?: string;
  url?: string;
  podUrl?: string;
}

function redactSecrets(text: string): string {
  return text.replace(SECRET_VALUE_PATTERN, '[REDACTED]');
}

function normalizeOriginUrl(raw: string, label = 'URL'): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new CliCommandError('invalid_url', `${label} must be non-empty.`, 2);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new CliCommandError('invalid_url', `Invalid ${label}: ${redactSecrets(raw)}`, 2);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new CliCommandError('invalid_url', `${label} must use http or https.`, 2);
  }
  if (parsed.username || parsed.password) {
    throw new CliCommandError('invalid_url', `${label} must not embed credentials.`, 2);
  }
  parsed.search = '';
  parsed.hash = '';
  return parsed.origin;
}

function normalizePodIri(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new CliCommandError('invalid_pod_url', 'Pod URL must be non-empty.', 2);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new CliCommandError('invalid_pod_url', `Invalid Pod URL: ${redactSecrets(raw)}`, 2);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new CliCommandError('invalid_pod_url', 'Pod URL must use http or https.', 2);
  }
  if (parsed.username || parsed.password) {
    throw new CliCommandError('invalid_pod_url', 'Pod URL must not embed credentials.', 2);
  }
  parsed.search = '';
  parsed.hash = '';
  if (!parsed.pathname.endsWith('/')) {
    parsed.pathname = `${parsed.pathname}/`;
  }
  return parsed.toString();
}

function requireSignedInHint(): CliCommandError {
  return new CliCommandError('auth_required', 'Not signed in. Run "xpod login --device" first.', 2);
}

function normalizeRole(raw: string | undefined): DeviceRole {
  const value = (raw ?? 'workstation').trim().toLowerCase();
  if (value === 'workstation' || value === 'controller' || value === 'observer') {
    return value;
  }
  throw new CliCommandError(
    'invalid_role',
    `Invalid device role "${raw}". Expected one of: ${DEVICE_ROLES.join(', ')}.`,
    2,
  );
}

function sanitizeLocalUrl(options: { url?: string; env?: Record<string, string | undefined> }): string {
  const env = options.env ?? process.env;
  const raw = options.url?.trim() || env.XPOD_LOCAL_GATEWAY_URL?.trim() || env.XPOD_GATEWAY_URL?.trim() || DEFAULT_LOCAL_GATEWAY_URL;
  return normalizeOriginUrl(raw, 'local gateway URL');
}

function readNodeToken(explicit?: string, env: Record<string, string | undefined> = process.env): string | undefined {
  const value = explicit?.trim() || env.XPOD_NODE_TOKEN?.trim();
  return value ? value : undefined;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

async function fetchJson(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit & { timeoutMs?: number } = {},
): Promise<{ ok: boolean; status: number; data?: unknown; error?: string }> {
  const { timeoutMs = DEFAULT_HTTP_TIMEOUT_MS, ...requestInit } = init;
  try {
    const response = await fetchImpl(url, {
      ...requestInit,
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    let parsed: unknown;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = undefined;
      }
    }
    if (!response.ok) {
      const errField = isObjectRecord(parsed) && typeof parsed.error === 'string'
        ? redactSecrets(parsed.error)
        : undefined;
      return {
        ok: false,
        status: response.status,
        data: parsed,
        error: errField ?? `HTTP ${response.status}`,
      };
    }
    return { ok: true, status: response.status, data: parsed };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, status: 0, error: redactSecrets(message) };
  }
}

function sanitizeServiceEntries(raw: unknown): ServiceStatusEntry[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const entries: ServiceStatusEntry[] = [];
  for (const item of raw) {
    if (!isObjectRecord(item) || typeof item.name !== 'string' || typeof item.status !== 'string') {
      continue;
    }
    entries.push({
      name: item.name,
      status: item.status,
      ...(typeof item.pid === 'number' ? { pid: item.pid } : {}),
      ...(typeof item.uptime === 'number' ? { uptime: item.uptime } : {}),
      ...(typeof item.restartCount === 'number' ? { restartCount: item.restartCount } : {}),
      ...(typeof item.lastExitCode === 'number' ? { lastExitCode: item.lastExitCode } : {}),
    });
  }
  return entries;
}

function sanitizeConcurrency(raw: unknown): DeviceConcurrencySummary | undefined {
  if (!isObjectRecord(raw)) {
    return undefined;
  }
  if (raw.mode !== 'auto' && raw.mode !== 'custom') {
    return undefined;
  }
  const fields = ['limit', 'defaultLimit', 'min', 'max', 'running', 'waitingInput', 'available'] as const;
  for (const field of fields) {
    const val = raw[field];
    if (typeof val !== 'number' || !Number.isInteger(val) || val < 0) {
      return undefined;
    }
  }
  return {
    limit: raw.limit as number,
    defaultLimit: raw.defaultLimit as number,
    mode: raw.mode,
    min: raw.min as number,
    max: raw.max as number,
    running: raw.running as number,
    waitingInput: raw.waitingInput as number,
    available: raw.available as number,
  };
}

function sanitizeExecution(raw: unknown): DeviceExecutionSummary | undefined {
  const payload = isObjectRecord(raw) && 'execution' in raw ? raw.execution : raw;
  if (!isObjectRecord(payload) || typeof payload.deviceId !== 'string' || !payload.deviceId.trim()) {
    return undefined;
  }
  const executors: DeviceExecutorSummary[] = [];
  if (Array.isArray(payload.executors)) {
    for (const item of payload.executors) {
      if (!isObjectRecord(item) || typeof item.runner !== 'string' || typeof item.label !== 'string') {
        continue;
      }
      executors.push({
        runner: item.runner,
        label: item.label,
        ...(typeof item.selectable === 'boolean' ? { selectable: item.selectable } : {}),
        ...(typeof item.sessionRestore === 'string' ? { sessionRestore: item.sessionRestore } : {}),
        ...(typeof item.reasonCode === 'string' ? { reasonCode: item.reasonCode } : {}),
      });
    }
  }
  const workspaces: DeviceWorkspaceSummary[] = [];
  if (Array.isArray(payload.workspaces)) {
    for (const item of payload.workspaces) {
      if (!isObjectRecord(item) || typeof item.runner !== 'string' || typeof item.workspace !== 'string') {
        continue;
      }
      workspaces.push({ runner: item.runner, workspace: item.workspace });
    }
  }
  const concurrency = sanitizeConcurrency(payload.concurrency);
  return {
    deviceId: payload.deviceId,
    ...(typeof payload.piWorkspace === 'string' ? { piWorkspace: payload.piWorkspace } : {}),
    ...(typeof payload.continuesPi === 'boolean' ? { continuesPi: payload.continuesPi } : {}),
    ...(typeof payload.acceptsManagedSchedules === 'boolean' ? { acceptsManagedSchedules: payload.acceptsManagedSchedules } : {}),
    executors,
    workspaces,
    ...(concurrency ? { concurrency } : {}),
  };
}

function sanitizeTaskCredentials(raw: unknown): TaskCredentialMeta[] {
  const list = isObjectRecord(raw) && Array.isArray(raw.data)
    ? raw.data
    : Array.isArray(raw) ? raw : [];
  const result: TaskCredentialMeta[] = [];
  for (const item of list) {
    if (!isObjectRecord(item) || typeof item.credentialRef !== 'string' || typeof item.status !== 'string') {
      continue;
    }
    result.push({
      credentialRef: item.credentialRef,
      status: item.status,
      ...(typeof item.issuer === 'string' ? { issuer: item.issuer } : {}),
      ...(typeof item.version === 'number' ? { version: item.version } : {}),
      ...(typeof item.createdAt === 'string' ? { createdAt: item.createdAt } : {}),
      ...(typeof item.expiresAt === 'string' ? { expiresAt: item.expiresAt } : {}),
    });
  }
  return result;
}

function sanitizePairing(raw: unknown): DevicePairingView | undefined {
  if (!isObjectRecord(raw) || typeof raw.id !== 'string' || typeof raw.deviceId !== 'string') {
    return undefined;
  }
  return {
    id: raw.id,
    deviceId: raw.deviceId,
    ...(typeof raw.label === 'string' ? { label: raw.label } : {}),
    confirmed: raw.confirmed === true,
    ...(typeof raw.origin === 'string' ? { origin: raw.origin } : {}),
    ...(typeof raw.expiresAt === 'number' ? { expiresAt: raw.expiresAt } : {}),
    ...(raw.needsRepair === true ? { needsRepair: true } : {}),
  };
}

function sanitizeCandidate(raw: unknown): DevicePairingCandidate | undefined {
  if (!isObjectRecord(raw) || typeof raw.deviceId !== 'string') {
    return undefined;
  }
  return {
    deviceId: raw.deviceId,
    ...(typeof raw.label === 'string' ? { label: raw.label } : {}),
  };
}

function sanitizePairingList(raw: unknown): DevicePairingList {
  if (!isObjectRecord(raw)) {
    return { pairings: [], candidates: [] };
  }
  const pairings = Array.isArray(raw.pairings)
    ? raw.pairings.map(sanitizePairing).filter((item): item is DevicePairingView => item !== undefined)
    : [];
  const candidates = Array.isArray(raw.candidates)
    ? raw.candidates.map(sanitizeCandidate).filter((item): item is DevicePairingCandidate => item !== undefined)
    : [];
  return { pairings, candidates };
}

function ownerHeaders(auth: CliAuthContext, podIri: string, includeJson = false): Record<string, string> {
  return {
    Authorization: `Bearer ${auth.accessToken}`,
    Accept: 'application/json',
    'X-Xpod-Pod-Url': podIri,
    ...(includeJson ? { 'Content-Type': 'application/json' } : {}),
  };
}

async function resolveOwnerAuth(
  deps: DeviceClientDeps,
  targetUrl: string | undefined,
  podUrlOverride: string | undefined,
): Promise<{ auth: CliAuthContext; baseUrl: string; podIri: string }> {
  const loadCreds = deps.loadCredentialsImpl ?? loadCredentials;
  const requireAuth = deps.requireAuthContextImpl ?? requireAuthContext;
  const stored = loadCreds();
  if (!stored) {
    throw requireSignedInHint();
  }
  const issuerUrl = stored.url;
  let auth: CliAuthContext;
  try {
    auth = await requireAuth({ url: issuerUrl });
  } catch (error) {
    if (error instanceof CliCommandError && error.code === 'auth_required') {
      throw requireSignedInHint();
    }
    throw error;
  }
  const baseUrl = normalizeOriginUrl(targetUrl ?? auth.baseUrl, 'server URL');
  const podIri = normalizePodIri(podUrlOverride ?? auth.podRoot);
  return { auth, baseUrl, podIri };
}

async function probeLocalGateway(fetchImpl: typeof fetch, localUrl: string): Promise<LocalGatewayStatus> {
  const response = await fetchJson(fetchImpl, `${localUrl}${SERVICE_STATUS_PATH}`, {
    headers: { Accept: 'application/json' },
    timeoutMs: LOCAL_STATUS_TIMEOUT_MS,
  });
  if (!response.ok && response.status === 0) {
    return {
      url: localUrl,
      reachable: false,
      ready: false,
      services: [],
      error: response.error ?? 'Local gateway unreachable',
    };
  }
  const services = sanitizeServiceEntries(response.data);
  const ready = response.status === 200 && (services.length === 0 || services.every((entry) => entry.status === 'running'));
  return {
    url: localUrl,
    reachable: true,
    ready,
    httpStatus: response.status,
    services,
    ...(response.ok ? {} : { error: response.error }),
  };
}

async function fetchExecution(
  fetchImpl: typeof fetch,
  origin: string,
  auth: CliAuthContext,
  podIri: string,
): Promise<{ execution?: DeviceExecutionSummary; error?: string }> {
  const response = await fetchJson(fetchImpl, `${origin}${TASK_EXECUTION_PATH}`, {
    headers: ownerHeaders(auth, podIri),
    timeoutMs: LOCAL_STATUS_TIMEOUT_MS,
  });
  if (!response.ok) {
    return { error: response.error ?? `HTTP ${response.status}` };
  }
  return { execution: sanitizeExecution(response.data) };
}

async function fetchTaskCredentials(
  fetchImpl: typeof fetch,
  localUrl: string,
  auth: CliAuthContext,
): Promise<{ credentials?: TaskCredentialMeta[]; error?: string }> {
  const response = await fetchJson(fetchImpl, `${localUrl}${TASK_CREDENTIALS_PATH}`, {
    headers: {
      Authorization: `Bearer ${auth.accessToken}`,
      Accept: 'application/json',
    },
    timeoutMs: LOCAL_STATUS_TIMEOUT_MS,
  });
  if (!response.ok) {
    return { error: response.error ?? `HTTP ${response.status}` };
  }
  return { credentials: sanitizeTaskCredentials(response.data) };
}

async function fetchPairings(
  fetchImpl: typeof fetch,
  cloudUrl: string,
  auth: CliAuthContext,
  podIri: string,
): Promise<{ ok: boolean; status: number; data: DevicePairingList; error?: string }> {
  const response = await fetchJson(fetchImpl, `${cloudUrl}${PAIRINGS_PATH}`, {
    headers: ownerHeaders(auth, podIri),
  });
  if (!response.ok) {
    return { ok: false, status: response.status, data: { pairings: [], candidates: [] }, error: response.error };
  }
  return { ok: true, status: response.status, data: sanitizePairingList(response.data) };
}

async function requestPairing(
  fetchImpl: typeof fetch,
  cloudUrl: string,
  auth: CliAuthContext,
  podIri: string,
  deviceId: string,
): Promise<{ ok: boolean; status: number; pairing?: DevicePairingView; error?: string }> {
  // RunDevicePairingHandler strictly requires a single-key `{ deviceId }` payload.
  const response = await fetchJson(fetchImpl, `${cloudUrl}${PAIRINGS_PATH}`, {
    method: 'POST',
    headers: ownerHeaders(auth, podIri, true),
    body: JSON.stringify({ deviceId }),
  });
  if (!response.ok) {
    return { ok: false, status: response.status, error: response.error };
  }
  const pairing = isObjectRecord(response.data) ? sanitizePairing(response.data.pairing) : undefined;
  if (!pairing) {
    return { ok: false, status: response.status, error: 'Cloud returned an invalid pairing response' };
  }
  return { ok: true, status: response.status, pairing };
}

async function confirmPairingAsDevice(
  fetchImpl: typeof fetch,
  cloudUrl: string,
  pairingId: string,
  deviceId: string,
  nodeToken: string,
): Promise<{ ok: boolean; status: number; error?: string }> {
  const response = await fetchJson(fetchImpl, `${cloudUrl}${DEVICE_PAIRING_REQUESTS_PATH}/${encodeURIComponent(pairingId)}/confirm`, {
    method: 'POST',
    headers: {
      Authorization: `XpodNode ${deviceId}:${nodeToken}`,
      Accept: 'application/json',
    },
  });
  return { ok: response.ok, status: response.status, error: response.error };
}

function normalizeUserCode(raw: string): string {
  const cleaned = raw.trim().toUpperCase().replace(/[^A-Z0-9]/gu, '');
  if (cleaned.length !== 8) {
    return raw.trim().toUpperCase();
  }
  return `${cleaned.slice(0, 4)}-${cleaned.slice(4)}`;
}

export async function executeDeviceStatus(options: DeviceStatusOptions = {}): Promise<DeviceStatusResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const env = options.env ?? process.env;
  const loadCreds = options.loadCredentialsImpl ?? loadCredentials;
  const getAuthStatus = options.getStoredAuthStatusImpl ?? getStoredAuthStatus;
  const requireAuth = options.requireAuthContextImpl ?? requireAuthContext;

  const localUrl = sanitizeLocalUrl({ url: options.url, env });
  const local = await probeLocalGateway(fetchImpl, localUrl);

  const storedCreds = loadCreds();
  const explicitCloudUrl = options.cloud?.trim() ? normalizeOriginUrl(options.cloud, 'cloud URL') : undefined;
  const auth = getAuthStatus(explicitCloudUrl ?? storedCreds?.url);

  const result: DeviceStatusResult = { local, auth };
  if (!auth.authenticated || !storedCreds) {
    return result;
  }

  let authContext: CliAuthContext | undefined;
  let podIri: string | undefined;
  try {
    // Always exchange tokens against the stored issuer, never an arbitrary local gateway override.
    authContext = await requireAuth({ url: storedCreds.url });
    podIri = normalizePodIri(options.podUrl ?? authContext.podRoot);
  } catch (error) {
    const msg = redactSecrets(error instanceof Error ? error.message : String(error));
    if (local.reachable) result.executionError = msg;
    const cloudUrl = explicitCloudUrl ?? (storedCreds.url ? normalizeOriginUrl(storedCreds.url, 'cloud URL') : undefined);
    if (cloudUrl) {
      result.cloud = {
        url: cloudUrl,
        podIri: normalizePodIri(options.podUrl ?? auth.podRoot ?? storedCreds.url),
        reachable: false,
        pairings: [],
        candidates: [],
        error: msg,
      };
    }
    return result;
  }

  if (local.reachable && authContext && podIri) {
    const [execResult, credsResult] = await Promise.all([
      fetchExecution(fetchImpl, localUrl, authContext, podIri),
      fetchTaskCredentials(fetchImpl, localUrl, authContext),
    ]);
    if (execResult.execution) result.execution = execResult.execution;
    else if (execResult.error) result.executionError = execResult.error;
    if (credsResult.credentials) result.taskCredentials = credsResult.credentials;
    else if (credsResult.error) result.taskCredentialsError = credsResult.error;
  }

  const cloudUrl = explicitCloudUrl ?? (storedCreds.url ? normalizeOriginUrl(storedCreds.url, 'cloud URL') : undefined);
  if (cloudUrl && authContext && podIri) {
    const pairingsResult = await fetchPairings(fetchImpl, cloudUrl, authContext, podIri);
    result.cloud = {
      url: cloudUrl,
      podIri,
      reachable: pairingsResult.ok || pairingsResult.status > 0,
      pairings: pairingsResult.data.pairings,
      candidates: pairingsResult.data.candidates,
      ...(pairingsResult.ok ? {} : { error: pairingsResult.error }),
    };
  }

  return result;
}

export async function executeDeviceList(options: DeviceListOptions = {}): Promise<DeviceListResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const { auth, baseUrl, podIri } = await resolveOwnerAuth(options, options.url, options.podUrl);

  const [pairingsResult, execResult] = await Promise.all([
    fetchPairings(fetchImpl, baseUrl, auth, podIri),
    fetchExecution(fetchImpl, baseUrl, auth, podIri),
  ]);

  const warnings: string[] = [];
  if (!pairingsResult.ok) {
    warnings.push(`Cloud pairings unavailable (${pairingsResult.error ?? `HTTP ${pairingsResult.status}`}).`);
  }

  const devices: DeviceListEntry[] = [];
  const seenDeviceIds = new Set<string>();

  if (execResult.execution) {
    seenDeviceIds.add(execResult.execution.deviceId);
    devices.push({
      deviceId: execResult.execution.deviceId,
      status: 'online',
      source: 'local',
      origin: baseUrl,
      podIri,
      executors: execResult.execution.executors.map((item) => item.runner),
      ...(execResult.execution.acceptsManagedSchedules !== undefined
        ? { acceptsManagedSchedules: execResult.execution.acceptsManagedSchedules }
        : {}),
    });
  }

  for (const pair of pairingsResult.data.pairings) {
    seenDeviceIds.add(pair.deviceId);
    devices.push({
      deviceId: pair.deviceId,
      ...(pair.label ? { label: pair.label } : {}),
      status: pair.needsRepair ? 'needs_repair' : pair.confirmed ? 'confirmed' : 'pending',
      source: 'pairing',
      pairingId: pair.id,
      ...(pair.origin ? { origin: pair.origin } : {}),
      podIri,
      ...(pair.expiresAt !== undefined ? { expiresAt: pair.expiresAt } : {}),
    });
  }

  for (const candidate of pairingsResult.data.candidates) {
    if (seenDeviceIds.has(candidate.deviceId)) continue;
    devices.push({
      deviceId: candidate.deviceId,
      ...(candidate.label ? { label: candidate.label } : {}),
      status: 'candidate',
      source: 'candidate',
      podIri,
    });
  }

  if (!pairingsResult.ok && devices.length === 0) {
    throw new CliCommandError(
      pairingsResult.status === 401 || pairingsResult.status === 403 ? 'pairing_forbidden' : 'pairing_unavailable',
      `Failed to list devices from ${baseUrl}: ${pairingsResult.error ?? `HTTP ${pairingsResult.status}`}.`,
      1,
      { status: pairingsResult.status },
    );
  }

  return { url: baseUrl, podIri, devices, warnings };
}

async function activateLocalTaskCredential(
  fetchImpl: typeof fetch,
  localUrl: string,
  auth: CliAuthContext,
): Promise<NonNullable<DeviceConnectResult['taskCredential']>> {
  const existing = await fetchTaskCredentials(fetchImpl, localUrl, auth);
  if (existing.error) {
    return { action: 'unavailable', reason: existing.error };
  }
  const active = existing.credentials?.find((item) => item.status === 'active');
  if (active) {
    return { action: 'already_active', credentialRef: active.credentialRef, status: active.status };
  }
  const pending = existing.credentials?.find((item) => item.status === 'pending');
  if (pending) {
    const activated = await fetchJson(
      fetchImpl,
      `${localUrl}${TASK_CREDENTIALS_PATH}/${encodeURIComponent(pending.credentialRef)}/activate`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${auth.accessToken}`, Accept: 'application/json' },
      },
    );
    if (!activated.ok) {
      return { action: 'unavailable', reason: activated.error ?? `HTTP ${activated.status}` };
    }
    const cred = isObjectRecord(activated.data) && isObjectRecord(activated.data.credential)
      ? sanitizeTaskCredentials([activated.data.credential])[0]
      : undefined;
    return {
      action: 'activated',
      credentialRef: cred?.credentialRef ?? pending.credentialRef,
      status: cred?.status ?? 'active',
    };
  }

  const clientCreds = getClientCredentials(auth.credentials);
  if (!clientCreds) {
    return {
      action: 'skipped',
      reason: 'Stored login uses OIDC OAuth; run "xpod login --device" to mint client credentials for unattended task grants.',
    };
  }

  // Build the `sk-` wrapper strictly in memory; never log, return, or persist it.
  const apiKey = `sk-${Buffer.from(`${clientCreds.clientId}:${clientCreds.clientSecret}`, 'utf8').toString('base64')}`;
  const created = await fetchJson(fetchImpl, `${localUrl}${TASK_CREDENTIALS_PATH}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${auth.accessToken}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ apiKey }),
  });
  if (!created.ok) {
    return { action: 'unavailable', reason: created.error ?? `HTTP ${created.status}` };
  }
  const cred = isObjectRecord(created.data) && isObjectRecord(created.data.credential)
    ? sanitizeTaskCredentials([created.data.credential])[0]
    : undefined;
  return {
    action: 'created',
    ...(cred ? { credentialRef: cred.credentialRef, status: cred.status } : {}),
  };
}

export async function executeDeviceConnect(options: DeviceConnectOptions = {}): Promise<DeviceConnectResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const env = options.env ?? process.env;
  const sleepImpl = options.sleepImpl ?? (async (ms: number) => { await sleep(ms); });
  const nowImpl = options.nowImpl ?? (() => Date.now());
  const hostname = (options.hostnameImpl ?? os.hostname)();
  const role = normalizeRole(options.role);
  const label = options.label?.trim() || hostname;

  const { auth, baseUrl: cloudUrl, podIri } = await resolveOwnerAuth(options, options.cloud, options.podUrl);
  const localUrl = sanitizeLocalUrl({ url: options.local, env });
  const local = await probeLocalGateway(fetchImpl, localUrl);

  let discoveredDeviceId: string | undefined;
  if (local.reachable) {
    const execResult = await fetchExecution(fetchImpl, localUrl, auth, podIri);
    discoveredDeviceId = execResult.execution?.deviceId;
  }

  let taskCredential: DeviceConnectResult['taskCredential'];
  if (options.activateGrant) {
    if (role === 'observer') {
      taskCredential = {
        action: 'skipped',
        reason: 'Observer devices do not execute tasks and do not require a TaskCredential grant.',
      };
    } else if (!local.reachable) {
      taskCredential = {
        action: 'unavailable',
        reason: `Local gateway at ${localUrl} is not reachable.`,
      };
    } else {
      taskCredential = await activateLocalTaskCredential(fetchImpl, localUrl, auth);
    }
  }

  const deviceId = options.deviceId?.trim() || discoveredDeviceId;
  if (!deviceId) {
    const existing = await fetchPairings(fetchImpl, cloudUrl, auth, podIri);
    return {
      cloudUrl,
      ...(local.reachable ? { localUrl } : {}),
      podIri,
      webId: auth.webId,
      role,
      label,
      localReachable: local.reachable,
      status: local.reachable ? 'local_only' : 'unregistered',
      candidates: existing.data.candidates,
      ...(taskCredential ? { taskCredential } : {}),
      nextStep: existing.data.candidates.length > 0
        ? `Re-run with --device-id <id> (available: ${existing.data.candidates.map((item) => item.deviceId).join(', ')}).`
        : 'Start local Xpod or pass --device-id <registered-node-id> to request Cloud pairing.',
    };
  }

  if (!DEVICE_ID_PATTERN.test(deviceId)) {
    throw new CliCommandError('invalid_device_id', `Invalid device id: ${deviceId}.`, 2);
  }

  const requested = await requestPairing(fetchImpl, cloudUrl, auth, podIri, deviceId);
  if (!requested.ok || !requested.pairing) {
    throw new CliCommandError(
      requested.status === 403 ? 'device_not_authorized' : requested.status === 409 ? 'device_route_changed' : 'pairing_request_failed',
      `Failed to request pairing for device "${deviceId}" on ${cloudUrl}: ${requested.error ?? `HTTP ${requested.status}`}.`,
      1,
      { status: requested.status, deviceId },
    );
  }

  let pairing = requested.pairing;
  const nodeToken = readNodeToken(options.nodeToken, env);
  if (!pairing.confirmed && nodeToken) {
    const confirmed = await confirmPairingAsDevice(fetchImpl, cloudUrl, pairing.id, deviceId, nodeToken);
    if (confirmed.ok) {
      const refreshed = await fetchPairings(fetchImpl, cloudUrl, auth, podIri);
      const updated = refreshed.data.pairings.find((item) => item.id === pairing.id);
      if (updated) pairing = updated;
      else pairing = { ...pairing, confirmed: true };
    }
  }

  if (!pairing.confirmed && options.wait) {
    const timeoutMs = options.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
    const intervalMs = options.waitIntervalMs ?? DEFAULT_WAIT_INTERVAL_MS;
    const deadline = nowImpl() + timeoutMs;
    while (!pairing.confirmed && nowImpl() < deadline) {
      await sleepImpl(intervalMs);
      const polled = await fetchPairings(fetchImpl, cloudUrl, auth, podIri);
      if (!polled.ok) continue;
      const latest = polled.data.pairings.find((item) => item.id === pairing.id);
      if (!latest) {
        throw new CliCommandError('pairing_expired', `Pairing ${pairing.id} is no longer active or expired.`, 1);
      }
      pairing = latest;
      if (pairing.needsRepair) {
        throw new CliCommandError('pairing_needs_repair', `Pairing ${pairing.id} needs repair because the device route changed.`, 1);
      }
    }
  }

  return {
    cloudUrl,
    ...(local.reachable ? { localUrl } : {}),
    podIri,
    webId: auth.webId,
    role,
    label,
    deviceId,
    localReachable: local.reachable,
    pairing,
    status: pairing.confirmed ? 'connected' : 'pending_confirmation',
    ...(taskCredential ? { taskCredential } : {}),
    ...(pairing.confirmed ? {} : {
      nextStep: `Confirm on device "${deviceId}" using: XPOD_NODE_TOKEN=<token> xpod device approve ${pairing.id} --device-id ${deviceId} --url ${cloudUrl}`,
    }),
  };
}

export async function executeDeviceApprove(options: DeviceApproveOptions): Promise<DeviceApproveResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const env = options.env ?? process.env;
  const target = options.target.trim();
  if (!target) {
    throw new CliCommandError('invalid_argument', 'Specify a pairing ID, device ID, or device code to approve.', 2);
  }

  const nodeToken = readNodeToken(options.nodeToken, env);
  const explicitDeviceId = options.deviceId?.trim();

  // 1. Device-side confirmation of an active RunDevicePairing UUID via XpodNode auth.
  if (UUID_PATTERN.test(target) && nodeToken) {
    if (!explicitDeviceId) {
      throw new CliCommandError(
        'missing_device_id',
        'Pass --device-id <id> when confirming a pairing request with XPOD_NODE_TOKEN.',
        2,
      );
    }
    const stored = (options.loadCredentialsImpl ?? loadCredentials)();
    const rawUrl = options.url?.trim() || env.XPOD_CLOUD_URL?.trim() || env.XPOD_GATEWAY_URL?.trim() || stored?.url;
    if (!rawUrl) {
      throw new CliCommandError('missing_url', 'Pass --url <cloudUrl> to confirm a pairing request.', 2);
    }
    const cloudUrl = normalizeOriginUrl(rawUrl, 'cloud URL');
    const confirmed = await confirmPairingAsDevice(fetchImpl, cloudUrl, target, explicitDeviceId, nodeToken);
    if (!confirmed.ok) {
      throw new CliCommandError(
        confirmed.status === 401 ? 'device_auth_failed' : confirmed.status === 404 ? 'pairing_not_found' : 'pairing_confirm_failed',
        `Failed to confirm pairing ${target} for device "${explicitDeviceId}": ${confirmed.error ?? `HTTP ${confirmed.status}`}.`,
        1,
        { status: confirmed.status, pairingId: target, deviceId: explicitDeviceId },
      );
    }
    return {
      action: 'confirmed',
      target,
      url: cloudUrl,
      pairingId: target,
      deviceId: explicitDeviceId,
      confirmed: true,
    };
  }

  // 2. Device-login user code approval (XXXX-YYYY) via CliDeviceAuthHandler.
  if (USER_CODE_PATTERN.test(target) && !UUID_PATTERN.test(target)) {
    const userCode = normalizeUserCode(target);
    const stored = (options.loadCredentialsImpl ?? loadCredentials)();
    const rawUrl = options.url?.trim() || stored?.url;
    if (!rawUrl) {
      throw new CliCommandError('missing_url', 'Pass --url <cloudUrl> or sign in first with "xpod login --device".', 2);
    }
    const cloudUrl = normalizeOriginUrl(rawUrl, 'cloud URL');
    const infoRes = await fetchJson(fetchImpl, `${cloudUrl}${DEVICE_AUTH_PATH}/info?user_code=${encodeURIComponent(userCode)}`);
    if (!infoRes.ok) {
      throw new CliCommandError(
        infoRes.status === 404 ? 'device_code_not_found' : 'device_code_lookup_failed',
        `Device code ${userCode} is not pending or has expired (${infoRes.error ?? `HTTP ${infoRes.status}`}).`,
        1,
      );
    }
    const sessionStore = options.accountSessionStoreImpl ?? accountSessionStore;
    const cached = sessionStore.load(normalizeBaseUrl(cloudUrl));
    if (!cached.token) {
      throw new CliCommandError(
        'account_session_required',
        `Approving device code ${userCode} requires an active account session. Open ${cloudUrl}${DEVICE_AUTH_PATH}?user_code=${encodeURIComponent(userCode)} in a signed-in browser.`,
        2,
      );
    }
    const getAccountData = options.getAccountDataImpl ?? getAccountDataResult;
    const accountData = await getAccountData(cached.token, normalizeBaseUrl(cloudUrl));
    if (!accountData.ok || !accountData.value.controls.clientCredentials) {
      throw new CliCommandError(
        'account_session_required',
        `Cached account session could not approve ${userCode}. Open ${cloudUrl}${DEVICE_AUTH_PATH}?user_code=${encodeURIComponent(userCode)} in a signed-in browser.`,
        2,
      );
    }
    const webId = stored?.webId && Object.prototype.hasOwnProperty.call(accountData.value.webIds, stored.webId)
      ? stored.webId
      : Object.keys(accountData.value.webIds)[0];
    if (!webId) {
      throw new CliCommandError('webid_missing', 'No WebID found on the signed-in account.', 2);
    }
    const podUrl = options.podUrl?.trim()
      ? normalizePodIri(options.podUrl)
      : stored?.podUrl
        ? normalizePodIri(stored.podUrl)
        : Object.keys(accountData.value.pods)[0];
    const createCreds = options.createAccountClientCredentialsImpl ?? createAccountClientCredentials;
    const created = await createCreds(
      cached.token,
      accountData.value.controls.clientCredentials,
      webId,
      `xpod-device:${userCode}`,
    );
    if (!created.ok || !created.value.id || !created.value.secret) {
      throw new CliCommandError('credentials_create_failed', 'Failed to mint device credentials for approval.', 1);
    }
    const approveRes = await fetchJson(fetchImpl, `${cloudUrl}${DEVICE_AUTH_PATH}/approve`, {
      method: 'POST',
      headers: {
        Authorization: `CSS-Account-Token ${cached.token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        userCode,
        webId,
        ...(podUrl ? { podUrl } : {}),
        clientId: created.value.id,
        clientSecret: created.value.secret,
      }),
    });
    if (!approveRes.ok) {
      throw new CliCommandError(
        'device_approve_failed',
        `Failed to approve device code ${userCode}: ${approveRes.error ?? `HTTP ${approveRes.status}`}.`,
        1,
      );
    }
    return {
      action: 'device_code_approved',
      target: userCode,
      url: cloudUrl,
      userCode,
      ...(podUrl ? { podIri: podUrl } : {}),
      confirmed: true,
    };
  }

  // 3. Owner-side RunDevicePairing routes (Solid session + X-Xpod-Pod-Url).
  const { auth, baseUrl: cloudUrl, podIri } = await resolveOwnerAuth(options, options.url, options.podUrl);
  if (UUID_PATTERN.test(target)) {
    const list = await fetchPairings(fetchImpl, cloudUrl, auth, podIri);
    if (!list.ok) {
      throw new CliCommandError(
        'pairing_unavailable',
        `Failed to inspect pairing ${target}: ${list.error ?? `HTTP ${list.status}`}.`,
        1,
      );
    }
    const match = list.data.pairings.find((item) => item.id === target);
    if (!match) {
      throw new CliCommandError('pairing_not_found', `Pairing ${target} was not found for Pod ${podIri}.`, 1);
    }
    if (match.confirmed) {
      return {
        action: 'already_confirmed',
        target,
        url: cloudUrl,
        podIri,
        pairingId: match.id,
        deviceId: match.deviceId,
        confirmed: true,
        ...(match.origin ? { origin: match.origin } : {}),
      };
    }
    return {
      action: 'awaiting_device_confirmation',
      target,
      url: cloudUrl,
      podIri,
      pairingId: match.id,
      deviceId: match.deviceId,
      confirmed: false,
      ...(match.expiresAt !== undefined ? { expiresAt: match.expiresAt } : {}),
      nextStep: `Owner request is active. Confirm on device "${match.deviceId}" with: XPOD_NODE_TOKEN=<token> xpod device approve ${match.id} --device-id ${match.deviceId} --url ${cloudUrl}`,
    };
  }

  if (!DEVICE_ID_PATTERN.test(target)) {
    throw new CliCommandError('invalid_argument', `Invalid pairing ID, device ID, or device code: ${target}.`, 2);
  }
  const requested = await requestPairing(fetchImpl, cloudUrl, auth, podIri, target);
  if (!requested.ok || !requested.pairing) {
    throw new CliCommandError(
      requested.status === 403 ? 'device_not_authorized' : 'pairing_request_failed',
      `Failed to approve pairing for device "${target}": ${requested.error ?? `HTTP ${requested.status}`}.`,
      1,
      { status: requested.status, deviceId: target },
    );
  }
  return {
    action: requested.pairing.confirmed ? 'already_confirmed' : 'requested',
    target,
    url: cloudUrl,
    podIri,
    pairingId: requested.pairing.id,
    deviceId: requested.pairing.deviceId,
    confirmed: requested.pairing.confirmed,
    ...(requested.pairing.origin ? { origin: requested.pairing.origin } : {}),
    ...(requested.pairing.expiresAt !== undefined ? { expiresAt: requested.pairing.expiresAt } : {}),
    ...(requested.pairing.confirmed ? {} : {
      nextStep: `Confirm on device "${requested.pairing.deviceId}" with: XPOD_NODE_TOKEN=<token> xpod device approve ${requested.pairing.id} --device-id ${requested.pairing.deviceId} --url ${cloudUrl}`,
    }),
  };
}

function parseConcurrencyArgument(raw: string): number | null {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === 'auto') {
    return null;
  }
  if (/^\d+$/u.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isInteger(num) && num >= 1 && num <= 64) {
      return num;
    }
  }
  throw new CliCommandError(
    'invalid_concurrency',
    `Invalid concurrency value "${redactSecrets(raw)}". Expected "auto" or an integer between 1 and 64.`,
    2,
  );
}

export async function executeDeviceConcurrency(options: DeviceConcurrencyOptions = {}): Promise<DeviceConcurrencyResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const env = options.env ?? process.env;
  const targetUrl = sanitizeLocalUrl({ url: options.url, env });
  const { auth, podIri } = await resolveOwnerAuth(options, targetUrl, options.podUrl);

  if (options.value === undefined) {
    const execResult = await fetchExecution(fetchImpl, targetUrl, auth, podIri);
    if (execResult.error) {
      throw new CliCommandError(
        'concurrency_unavailable',
        `Failed to read ACP concurrency from ${targetUrl}: ${execResult.error}.`,
        1,
      );
    }
    if (!execResult.execution?.concurrency) {
      throw new CliCommandError(
        'concurrency_unavailable',
        `Gateway at ${targetUrl} did not report ACP concurrency status.`,
        1,
      );
    }
    return {
      action: 'get',
      url: targetUrl,
      podIri,
      deviceId: execResult.execution.deviceId,
      concurrency: execResult.execution.concurrency,
    };
  }

  const maxConcurrentRuns = parseConcurrencyArgument(options.value);
  const response = await fetchJson(fetchImpl, `${targetUrl}${TASK_EXECUTION_CONCURRENCY_PATH}`, {
    method: 'PATCH',
    headers: ownerHeaders(auth, podIri, true),
    body: JSON.stringify({ maxConcurrentRuns }),
  });
  if (!response.ok) {
    throw new CliCommandError(
      response.status === 400 ? 'invalid_concurrency' : 'concurrency_update_failed',
      `Failed to update ACP concurrency on ${targetUrl}: ${response.error ?? `HTTP ${response.status}`}.`,
      response.status === 400 ? 2 : 1,
      { status: response.status },
    );
  }
  const concurrency = isObjectRecord(response.data) ? sanitizeConcurrency(response.data.concurrency) : undefined;
  if (!concurrency) {
    throw new CliCommandError(
      'concurrency_update_failed',
      `Gateway at ${targetUrl} returned an invalid concurrency response.`,
      1,
    );
  }
  return {
    action: 'set',
    url: targetUrl,
    podIri,
    requested: maxConcurrentRuns === null ? 'auto' : maxConcurrentRuns,
    concurrency,
  };
}

export async function executeDeviceDisconnect(options: DeviceDisconnectOptions): Promise<DeviceDisconnectResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const target = options.target.trim();
  if (!target) {
    throw new CliCommandError('invalid_argument', 'Specify a pairing ID or device ID to disconnect.', 2);
  }
  const { auth, baseUrl: cloudUrl, podIri } = await resolveOwnerAuth(options, options.url, options.podUrl);

  let pairingIds: string[];
  let deviceId: string | undefined;
  if (UUID_PATTERN.test(target)) {
    pairingIds = [target];
  } else {
    const listed = await fetchPairings(fetchImpl, cloudUrl, auth, podIri);
    if (!listed.ok) {
      throw new CliCommandError(
        'pairing_unavailable',
        `Failed to list pairings before disconnect: ${listed.error ?? `HTTP ${listed.status}`}.`,
        1,
      );
    }
    const matches = listed.data.pairings.filter((pair) => pair.deviceId === target);
    if (matches.length === 0) {
      throw new CliCommandError(
        'pairing_not_found',
        `No active pairing found for device "${target}" on Pod ${podIri}.`,
        1,
      );
    }
    deviceId = target;
    pairingIds = matches.map((pair) => pair.id);
  }

  for (const id of pairingIds) {
    const res = await fetchJson(fetchImpl, `${cloudUrl}${PAIRINGS_PATH}/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: ownerHeaders(auth, podIri),
    });
    if (!res.ok) {
      throw new CliCommandError(
        'pairing_revoke_failed',
        `Failed to disconnect pairing ${id}: ${res.error ?? `HTTP ${res.status}`}.`,
        1,
        { status: res.status, pairingId: id },
      );
    }
  }

  return {
    url: cloudUrl,
    podIri,
    target,
    removedPairingIds: pairingIds,
    ...(deviceId ? { deviceId } : {}),
  };
}

function formatTable(headers: string[], rows: string[][]): string {
  const widths = headers.map((header, index) =>
    Math.max(header.length, ...rows.map((row) => (row[index] ?? '').length)),
  );
  const line = (cols: string[]) => cols.map((col, i) => (col ?? '').padEnd(widths[i]!)).join('  ').trimEnd();
  return [line(headers), line(widths.map((w) => '-'.repeat(w))), ...rows.map(line)].join('\n');
}

function printDeviceStatus(result: DeviceStatusResult): void {
  const lines: string[] = [];
  lines.push(`Local gateway: ${result.local.url}`);
  if (!result.local.reachable) {
    lines.push(`  Status: offline (${result.local.error ?? 'unreachable'})`);
  } else {
    const readyText = result.local.ready ? 'ready' : `not ready (HTTP ${result.local.httpStatus ?? '?'})`;
    lines.push(`  Status: ${readyText}`);
    if (result.local.services.length > 0) {
      lines.push(`  Services: ${result.local.services.map((svc) => `${svc.name}=${svc.status}`).join(', ')}`);
    }
  }

  lines.push('');
  lines.push('Auth:');
  if (!result.auth.authenticated) {
    lines.push('  Not signed in. Run "xpod login --device" first.');
  } else {
    lines.push(`  WebID:  ${result.auth.webId}`);
    lines.push(`  Pod:    ${result.auth.podRoot}`);
    lines.push(`  Server: ${result.auth.baseUrl}`);
  }

  if (result.execution) {
    lines.push('');
    lines.push('Execution catalogue:');
    lines.push(`  Device ID: ${result.execution.deviceId}`);
    if (result.execution.piWorkspace) lines.push(`  Pi workspace: ${result.execution.piWorkspace}`);
    if (result.execution.acceptsManagedSchedules !== undefined) {
      lines.push(`  Managed schedules: ${result.execution.acceptsManagedSchedules ? 'yes' : 'no'}`);
    }
    if (result.execution.executors.length > 0) {
      lines.push(`  Executors: ${result.execution.executors.map((e) => e.runner).join(', ')}`);
    }
    if (result.execution.concurrency) {
      const c = result.execution.concurrency;
      lines.push(`  Concurrency: ${c.running} running, ${c.waitingInput} waiting_input, limit ${c.limit} (${c.mode}, default ${c.defaultLimit}, range ${c.min}-${c.max})`);
    }
  } else if (result.executionError) {
    lines.push('');
    lines.push(`Execution catalogue: unavailable (${result.executionError})`);
  }

  if (result.taskCredentials) {
    lines.push('');
    lines.push(`Task credentials (${result.taskCredentials.length}):`);
    for (const cred of result.taskCredentials) {
      lines.push(`  ${cred.credentialRef}  status=${cred.status}${cred.version !== undefined ? `  v${cred.version}` : ''}`);
    }
  } else if (result.taskCredentialsError) {
    lines.push('');
    lines.push(`Task credentials: unavailable (${result.taskCredentialsError})`);
  }

  if (result.cloud) {
    lines.push('');
    lines.push(`Cloud pairings (${result.cloud.url}):`);
    if (result.cloud.error) {
      lines.push(`  Unavailable: ${result.cloud.error}`);
    } else if (result.cloud.pairings.length === 0 && result.cloud.candidates.length === 0) {
      lines.push('  No paired or registered devices.');
    } else {
      for (const pair of result.cloud.pairings) {
        const state = pair.needsRepair ? 'needs_repair' : pair.confirmed ? 'confirmed' : 'pending';
        lines.push(`  ${pair.deviceId}  [${state}]  id=${pair.id}${pair.origin ? `  origin=${pair.origin}` : ''}`);
      }
      for (const candidate of result.cloud.candidates) {
        lines.push(`  ${candidate.deviceId}  [candidate]${candidate.label ? `  label=${candidate.label}` : ''}`);
      }
    }
  }

  process.stdout.write(`${lines.join('\n')}\n`);
}

function printDeviceList(result: DeviceListResult): void {
  for (const warning of result.warnings) {
    process.stderr.write(`Warning: ${warning}\n`);
  }
  if (result.devices.length === 0) {
    process.stdout.write(`No devices or pairings found for Pod ${result.podIri}.\n`);
    return;
  }
  const rows = result.devices.map((device) => [
    device.deviceId,
    device.status,
    device.label ?? '-',
    device.pairingId ?? '-',
    device.origin ?? device.podIri ?? '-',
    device.executors?.length ? device.executors.join(',') : '-',
  ]);
  process.stdout.write(`${formatTable(['DEVICE ID', 'STATUS', 'LABEL', 'PAIRING ID', 'ORIGIN / POD', 'EXECUTORS'], rows)}\n`);
}

interface DeviceStatusArgs {
  url?: string;
  cloud?: string;
  'pod-url'?: string;
  json: boolean;
}

interface DeviceListArgs {
  url?: string;
  'pod-url'?: string;
  json: boolean;
}

interface DeviceConnectArgs {
  cloud?: string;
  local?: string;
  'pod-url'?: string;
  'device-id'?: string;
  role: DeviceRole;
  label?: string;
  'activate-grant': boolean;
  wait: boolean;
  json: boolean;
}

interface DeviceApproveArgs {
  target: string;
  url?: string;
  'pod-url'?: string;
  'device-id'?: string;
  json: boolean;
}

interface DeviceDisconnectArgs {
  target: string;
  url?: string;
  'pod-url'?: string;
  json: boolean;
}

const deviceStatusCommand: CommandModule<object, DeviceStatusArgs> = {
  command: 'status',
  describe: 'Inspect local Xpod health, execution catalogue, task credentials, and paired Cloud Pod bindings',
  builder: (yargs) =>
    yargs
      .option('url', { alias: 'u', type: 'string', description: 'Local Xpod gateway URL' })
      .option('cloud', { type: 'string', description: 'Cloud Xpod URL override for pairing bindings' })
      .option('pod-url', { type: 'string', description: 'Solid Pod URL override' })
      .option('json', { type: 'boolean', default: false, description: 'Output CLI JSON envelope' }),
  handler: async (argv) => {
    try {
      const result = await executeDeviceStatus({
        url: argv.url,
        cloud: argv.cloud,
        podUrl: argv['pod-url'],
      });
      if (argv.json) {
        writeJsonResult(result, 'device_status');
        return;
      }
      printDeviceStatus(result);
    } catch (error) {
      handleCliError(error, argv.json);
    }
  },
};

const deviceListCommand: CommandModule<object, DeviceListArgs> = {
  command: 'list',
  describe: 'List devices, confirmed pairings, pending requests, and registered candidates for your Pod',
  builder: (yargs) =>
    yargs
      .option('url', { alias: 'u', type: 'string', description: 'Cloud or local gateway URL override' })
      .option('pod-url', { type: 'string', description: 'Solid Pod URL override' })
      .option('json', { type: 'boolean', default: false, description: 'Output CLI JSON envelope' }),
  handler: async (argv) => {
    try {
      const result = await executeDeviceList({
        url: argv.url,
        podUrl: argv['pod-url'],
      });
      if (argv.json) {
        writeJsonResult(result, 'device_list', result.warnings);
        return;
      }
      printDeviceList(result);
    } catch (error) {
      handleCliError(error, argv.json);
    }
  },
};

const deviceConnectCommand: CommandModule<object, DeviceConnectArgs> = {
  command: 'connect',
  describe: 'Connect this machine to your Cloud Pod using the existing device pairing flow',
  builder: (yargs) =>
    yargs
      .option('cloud', { type: 'string', description: 'Cloud Xpod URL override' })
      .option('local', { type: 'string', description: 'Local Xpod gateway URL' })
      .option('pod-url', { type: 'string', description: 'Solid Pod URL override' })
      .option('device-id', { type: 'string', description: 'Registered device/node ID (auto-discovered from local gateway when available)' })
      .option('role', { choices: DEVICE_ROLES, default: 'workstation' as DeviceRole, description: 'Device role (workstation, controller, observer)' })
      .option('label', { type: 'string', description: 'Human-readable device label' })
      .option('activate-grant', { type: 'boolean', default: false, description: 'Ensure a local TaskCredential grant is active for workstation/controller devices' })
      .option('wait', { type: 'boolean', default: false, description: 'Wait until pairing is confirmed by the target device' })
      .option('json', { type: 'boolean', default: false, description: 'Output CLI JSON envelope' }),
  handler: async (argv) => {
    try {
      const result = await executeDeviceConnect({
        cloud: argv.cloud,
        local: argv.local,
        podUrl: argv['pod-url'],
        deviceId: argv['device-id'],
        role: argv.role,
        label: argv.label,
        activateGrant: argv['activate-grant'],
        wait: argv.wait,
      });
      if (argv.json) {
        writeJsonResult(result, 'device_connect');
        return;
      }
      process.stdout.write(`Device connect status: ${result.status}\n`);
      process.stdout.write(`  Cloud:  ${result.cloudUrl}\n`);
      process.stdout.write(`  Pod:    ${result.podIri}\n`);
      process.stdout.write(`  Role:   ${result.role}\n`);
      if (result.deviceId) process.stdout.write(`  Device: ${result.deviceId}\n`);
      if (result.pairing) {
        process.stdout.write(`  Pairing ID: ${result.pairing.id}\n`);
        process.stdout.write(`  Confirmed:  ${result.pairing.confirmed ? 'yes' : 'no'}\n`);
      }
      if (result.taskCredential) {
        process.stdout.write(`  Task grant: ${result.taskCredential.action}${result.taskCredential.credentialRef ? ` (${result.taskCredential.credentialRef})` : ''}${result.taskCredential.reason ? ` — ${result.taskCredential.reason}` : ''}\n`);
      }
      if (result.nextStep) {
        process.stdout.write(`\nNext step: ${result.nextStep}\n`);
      }
    } catch (error) {
      handleCliError(error, argv.json);
    }
  },
};

const deviceApproveCommand: CommandModule<object, DeviceApproveArgs> = {
  command: 'approve <target>',
  describe: 'Approve or confirm a pending device pairing ID, registered device ID, or device login code',
  builder: (yargs) =>
    yargs
      .positional('target', { type: 'string', demandOption: true, description: 'Pairing UUID, registered device ID, or 8-char device code' })
      .option('url', { alias: 'u', type: 'string', description: 'Cloud Xpod URL override' })
      .option('pod-url', { type: 'string', description: 'Solid Pod URL override' })
      .option('device-id', { type: 'string', description: 'Device ID when confirming with XPOD_NODE_TOKEN' })
      .option('json', { type: 'boolean', default: false, description: 'Output CLI JSON envelope' }),
  handler: async (argv) => {
    try {
      const result = await executeDeviceApprove({
        target: argv.target,
        url: argv.url,
        podUrl: argv['pod-url'],
        deviceId: argv['device-id'],
      });
      if (argv.json) {
        writeJsonResult(result, 'device_approve');
        return;
      }
      process.stdout.write(`Device approve: ${result.action}\n`);
      if (result.pairingId) process.stdout.write(`  Pairing ID: ${result.pairingId}\n`);
      if (result.deviceId) process.stdout.write(`  Device ID:  ${result.deviceId}\n`);
      if (result.userCode) process.stdout.write(`  Code:       ${result.userCode}\n`);
      if (result.confirmed !== undefined) process.stdout.write(`  Confirmed:  ${result.confirmed ? 'yes' : 'no'}\n`);
      if (result.nextStep) process.stdout.write(`\nNext step: ${result.nextStep}\n`);
    } catch (error) {
      handleCliError(error, argv.json);
    }
  },
};

const deviceDisconnectCommand: CommandModule<object, DeviceDisconnectArgs> = {
  command: 'disconnect <target>',
  aliases: ['unpair', 'remove'],
  describe: 'Revoke and remove a device pairing by pairing ID or device ID',
  builder: (yargs) =>
    yargs
      .positional('target', { type: 'string', demandOption: true, description: 'Pairing UUID or device ID to disconnect' })
      .option('url', { alias: 'u', type: 'string', description: 'Cloud Xpod URL override' })
      .option('pod-url', { type: 'string', description: 'Solid Pod URL override' })
      .option('json', { type: 'boolean', default: false, description: 'Output CLI JSON envelope' }),
  handler: async (argv) => {
    try {
      const result = await executeDeviceDisconnect({
        target: argv.target,
        url: argv.url,
        podUrl: argv['pod-url'],
      });
      if (argv.json) {
        writeJsonResult(result, 'device_disconnect');
        return;
      }
      process.stdout.write(`Disconnected ${result.removedPairingIds.length} pairing(s) for ${result.target}.\n`);
      for (const id of result.removedPairingIds) {
        process.stdout.write(`  Removed: ${id}\n`);
      }
    } catch (error) {
      handleCliError(error, argv.json);
    }
  },
};

function printDeviceConcurrency(result: DeviceConcurrencyResult): void {
  const c = result.concurrency;
  const lines = [
    `ACP concurrency (${result.url}):`,
    `  Mode:          ${c.mode}`,
    `  Limit:         ${c.limit} (default ${c.defaultLimit}, range ${c.min}-${c.max})`,
    `  Running:       ${c.running}`,
    `  Waiting input: ${c.waitingInput}`,
    `  Available:     ${c.available}`,
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
}

interface DeviceConcurrencyArgs {
  value?: string;
  url?: string;
  'pod-url'?: string;
  json: boolean;
}

const deviceConcurrencyCommand: CommandModule<object, DeviceConcurrencyArgs> = {
  command: 'concurrency [value]',
  describe: 'Inspect or configure the local ACP subagent concurrency limit ("auto" or 1-64)',
  builder: (yargs) =>
    yargs
      .positional('value', { type: 'string', description: 'Set limit to "auto" or an integer between 1 and 64' })
      .option('url', { alias: 'u', type: 'string', description: 'Local Xpod gateway URL' })
      .option('pod-url', { type: 'string', description: 'Solid Pod URL override' })
      .option('json', { type: 'boolean', default: false, description: 'Output CLI JSON envelope' }),
  handler: async (argv) => {
    try {
      const result = await executeDeviceConcurrency({
        value: argv.value,
        url: argv.url,
        podUrl: argv['pod-url'],
      });
      if (argv.json) {
        writeJsonResult(result, 'device_concurrency');
        return;
      }
      printDeviceConcurrency(result);
    } catch (error) {
      handleCliError(error, argv.json);
    }
  },
};

export const deviceCommand: CommandModule<object, { json?: boolean }> = {
  command: 'device',
  describe: 'Inspect, connect, approve, configure, and disconnect devices paired with your Pod',
  builder: (yargs) =>
    (yargs
      .command(deviceStatusCommand)
      .command(deviceListCommand)
      .command(deviceConnectCommand)
      .command(deviceApproveCommand)
      .command(deviceDisconnectCommand)
      .command(deviceConcurrencyCommand)
      .demandCommand(1, 'Please specify a device subcommand (status, list, connect, approve, disconnect, or concurrency)') as unknown as Argv<{ json?: boolean }>),
  handler: () => {},
};
