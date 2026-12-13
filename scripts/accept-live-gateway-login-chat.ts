import { CHAT_ACCEPTANCE_MAX_OUTPUT_TOKENS, chatCompletionBodyMatches } from './helpers/chat-acceptance';
/**
 * Live Gateway acceptance: login, write a provider API key into the Pod, then Chat.
 *
 * Targets the currently running Xpod at http://127.0.0.1:3000/. Does not start a
 * substitute stack. Secrets stay process-local and are never printed.
 * XPOD_LIVE_MODE selects local (Cloud-managed), cloud, or standalone.
 * XPOD_LIVE_TASK_APPROVAL=1 additionally requires real producer approve/reject/Stop
 * evidence using this same one-time account and its persisted provider configuration.
 *
 * Provider key source (never printed, never reads .env.local):
 * `.test-data/acceptance/provider-api-key` or `XPOD_LIVE_PROVIDER_KEY_FILE`.
 * Copy `scripts/live-provider-api-key.example`. Optional process env remains a
 * last-resort override. XPOD_AI_PROXY_URL is optional; there is no default proxy.
 */
import '../src/runtime/configure-drizzle-solid';
import { acceptLiveTaskApproval, type LiveTaskEvidence } from './helpers/live-task-approval';
import { withProvisionReceiptFailureDiagnostics } from './helpers/project-provision-receipt-diagnostics';
import { ensureTrailingSlash } from '../src/runtime/base-url';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { drizzle, type SolidAuthSession, type SolidDatabase } from '@undefineds.co/drizzle-solid';
import { aiModelResource, aiProviderResource, credentialResource } from '@undefineds.co/models';
import { createSolidLocalRouteFetch, discoverSolidLocalRoute } from '../packages/solid-sdk/src/local-route-fetch';
import { createXpodAiConnectionsClient } from '../ui/src/api/ai-connections';
import { createXpodAiConnectionsPodStore } from '../ui/src/extensions/XpodAiConnectionsPodStore';
import { withRequestPodAuthorization } from '../ui/src/auth/session-request-credential';
import { DEPLOYMENT_BUILTIN_CONNECTION_ID, DEPLOYMENT_BUILTIN_MODEL_IDS } from '../src/api/ai-gateway/builtin/DeploymentBuiltinConnection';
import { ProvisionCodeCodec } from '../src/provision/ProvisionCodeCodec';
import {
  discoverOidcIssuerFromWebId,
  loginWithClientCredentials,
  normalizeAccountControlUrl,
  type AccountSetup,
} from '../tests/integration/helpers/solidAccount';

const BASE_URL = ensureTrailingSlash(
  process.env.XPOD_BASE_URL?.trim() || 'http://127.0.0.1:3000/',
);
const MODE = process.env.XPOD_LIVE_MODE?.trim() || 'local';
if (!['cloud', 'local', 'standalone'].includes(MODE)) {
  throw new Error('XPOD_LIVE_MODE must be cloud, local, or standalone');
}
const CLOUD_IDP = process.env.XPOD_LIVE_CLOUD_IDP?.trim() || 'https://id.undefineds.co/';
const PROVIDER_KEY_FILE = process.env.XPOD_LIVE_PROVIDER_KEY_FILE?.trim()
  || path.join(process.cwd(), '.test-data', 'acceptance', 'provider-api-key');
const TASK_APPROVAL_ENABLED = process.env.XPOD_LIVE_TASK_APPROVAL === '1';
const ACCEPT_ID = `login-chat-${Date.now().toString(36)}`;
const EVIDENCE_DIR = path.join(process.cwd(), '.test-data', 'acceptance');
const SECRET_PATTERN = /(sk-[A-Za-z0-9+/=_-]{8,}|Bearer\s+\S+|apiKey|client_secret|refresh_token|access_token)/giu;

type Layer = 'runtime' | 'identity' | 'podReadWrite' | 'gatewayAuth' | 'aiConnections' | 'models' | 'chat' | 'taskApproval';

/** Fixed enumeration of the phases the canary actually enters. Recorded BEFORE
 * the work happens so a throw anywhere inside a phase still names that phase.
 * `preflight` covers work done before the first layer, `after-layers` covers
 * cleanup/session steps after every layer already passed. */
type LiveStage = 'preflight' | 'runtime' | 'identity' | 'podReadWrite' | 'gatewayAuth' | 'aiConnections' | 'models' | 'chat' | 'after-layers';

/** Local identity substeps, set immediately before the real operation is entered
 * so a throw names the operation that was actually running. */
type IdentitySubstage = 'route-discovery' | 'managed-pod-claim' | 'account-create' | 'client-credential' | 'session-login';

/** Fixed reason codes for the runtime phase only. They name WHICH check failed so
 * the next run needs no guesswork, and carry no URL/message/body. */
type RuntimeFailureReason = 'discovery-unreachable' | 'discovery-http' | 'service-status-http' | 'service-status-invalid' | 'css-api-not-running';

/** Fixed reasons for the Pod read/write layer only. They name WHICH probe step
 * failed and never carry a message, body, URL or credential. */
type PodFailureReason = 'put-http' | 'get-http' | 'content-mismatch' | 'route-target-mismatch';

const report: {
  mode: string;
  startedAt: string;
  baseUrl: string;
  layers: Record<Layer, { ok: boolean; detail: string }>;
  /** Explicitly the phase that was entered last; never inferred from layers. */
  stage: LiveStage;
  /** The fixed phase in which the run actually failed, set only on a real throw. */
  failedStage?: LiveStage;
  /** Which fixed runtime check failed, and the numeric HTTP status if one was observed. */
  runtimeReason?: RuntimeFailureReason;
  runtimeHttpStatus?: number;
  /** Which fixed Pod probe step failed, with the integer HTTP status if observed. */
  podReason?: PodFailureReason;
  podHttpStatus?: number;
  /** Fixed substep of the Pod layer that was actually entered. */
  podPhase?: 'put-probe' | 'get-probe' | 'route-observation';
  /** Fixed Local-identity substep actually entered, or the failing one. */
  substage?: IdentitySubstage;
  webId?: string;
  podUrl?: string;
  probeUrl?: string;
  localRoute?: { canonicalBaseUrl: string; localBaseUrl: string; verifiedTarget?: string };
  provider?: string;
  offeringId?: string;
  modelIds?: string[];
  chatModel?: string;
  chatStatus?: number;
  chatReason?: 'upstream-error' | 'http-error' | 'completion-mismatch';
  taskApproval?: LiveTaskEvidence;
  keyCleanup?: { ok: boolean; detail: string };
} = {
  mode: MODE,
  startedAt: new Date().toISOString(),
  baseUrl: BASE_URL,
  stage: 'preflight',
  layers: {
    runtime: { ok: false, detail: 'not run' },
    identity: { ok: false, detail: 'not run' },
    podReadWrite: { ok: false, detail: 'not run' },
    gatewayAuth: { ok: false, detail: 'not run' },
    aiConnections: { ok: false, detail: 'not run' },
    models: { ok: false, detail: 'not run' },
    chat: { ok: false, detail: 'not run' },
    taskApproval: { ok: false, detail: TASK_APPROVAL_ENABLED ? 'not run' : 'disabled; set XPOD_LIVE_TASK_APPROVAL=1' },
  },
};

function log(step: string, data: Record<string, unknown>): void {
  console.log(JSON.stringify({ step, ...data }));
}

function redact(value: string): string {
  return value.replace(SECRET_PATTERN, '<redacted>').slice(0, 400);
}

function layer(name: Layer, ok: boolean, detail: string): void {
  report.layers[name] = { ok, detail };
  log(name, { ok, detail });
}

function fail(name: Layer, detail: string): never {
  layer(name, false, detail);
  // The failing phase is exactly the one the caller reported, not a positional guess.
  if (name !== 'taskApproval') report.failedStage = name;
  writeEvidence();
  throw new Error(detail);
}

function writeEvidence(): void {
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  writeFileSync(
    path.join(EVIDENCE_DIR, `live-gateway-login-chat-${MODE}.json`),
    `${JSON.stringify(report, null, 2)}\n`,
  );
}

async function proxyUrl(): Promise<string | undefined> {
  const configured = process.env.XPOD_AI_PROXY_URL?.trim();
  if (configured) return configured;
  return undefined;
}

type ProviderChoice = {
  id: 'deepseek' | 'kimi' | 'openai' | 'custom';
  offeringId: string;
  apiKey: string;
  expected: string[];
  /** Explicitly declared expected models are a requirement, not a hint. */
  expectedSource?: 'default' | 'declared';
  baseUrl?: string;
  source: 'file' | 'env';
};

type SelectionStateDb = {
  select(): {
    from(resource: typeof aiProviderResource | typeof aiModelResource): {
      execute(): Promise<Record<string, unknown>[]>;
    };
  };
};

function providerSpec(id: string, apiKey: string, source: ProviderChoice['source']): ProviderChoice | undefined {
  const key = apiKey.trim();
  if (!key) return undefined;
  switch (id.trim().toLowerCase()) {
    case 'deepseek':
      return {
        id: 'deepseek',
        offeringId: 'api-platform',
        apiKey: key,
        expected: ['deepseek-v4-flash', 'deepseek-chat', 'deepseek-v4-pro'],
        source,
        expectedSource: 'default',
      };
    case 'kimi':
    case 'moonshot':
      return {
        id: 'kimi',
        offeringId: 'subscription-key',
        apiKey: key,
        expected: ['kimi-for-coding', 'kimi-k2.5', 'kimi-for-coding-highspeed'],
        source,
        expectedSource: 'default',
      };
    case 'openai':
      return {
        id: 'openai',
        offeringId: 'api-platform',
        apiKey: key,
        expected: ['gpt-4.1-mini', 'gpt-4o-mini', 'gpt-4.1'],
        source,
        expectedSource: 'default',
      };
    case 'google':
    case 'gemini':
    case 'custom':
      return {
        id: 'custom',
        offeringId: 'openai-compatible',
        apiKey: key,
        expected: ['gemini-2.0-flash', 'gemini-2.5-flash', 'gemini-flash-latest'],
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
        source,
        expectedSource: 'default',
      };
    default:
      return undefined;
  }
}

export function parseKeyFile(contents: string): ProviderChoice | undefined {
  const values = new Map<string, string>();
  for (const raw of contents.split(/\r?\n/u)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    values.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
  }
  const named = [
    ['deepseek', values.get('DEEPSEEK_API_KEY')],
    ['kimi', values.get('KIMI_API_KEY') ?? values.get('MOONSHOT_API_KEY')],
    ['openai', values.get('OPENAI_API_KEY')],
    ['google', values.get('GOOGLE_API_KEY') ?? values.get('GEMINI_API_KEY')],
  ] as const;
  for (const [id, apiKey] of named) {
    const spec = apiKey ? providerSpec(id, apiKey, 'file') : undefined;
    if (spec) return spec;
  }
  const provider = values.get('provider') ?? values.get('PROVIDER');
  const apiKey = values.get('apiKey') ?? values.get('API_KEY') ?? values.get('key');
  const spec = provider && apiKey ? providerSpec(provider, apiKey, 'file') : undefined;
  if (!spec) return undefined;

  const configuredBaseUrl = values.get('baseUrl') ?? values.get('BASE_URL');
  const configuredModels = (values.get('expectedModels') ?? values.get('EXPECTED_MODELS'))
    ?.split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  return {
    ...spec,
    ...(configuredBaseUrl?.trim() ? { baseUrl: configuredBaseUrl.trim() } : {}),
    ...(configuredModels?.length ? { expected: configuredModels } : {}),
    expectedSource: configuredModels?.length ? 'declared' : 'default',
  };
}

/** Select only the discovered models the caller declared. Legacy named-key defaults keep the
 * existing first-three fallback; an explicit `expectedModels=` declaration never silently falls
 * back, because that would turn "linx-lite is required" into an unrelated model passing. */
export function selectDiscoveredModels<T extends { id: string }>(
  provider: Pick<ProviderChoice, 'id' | 'expected' | 'expectedSource'>,
  discovered: readonly T[],
): T[] {
  const selected = discovered.filter((model) => provider.expected.includes(model.id));
  if (provider.expectedSource === 'declared') {
    const missing = provider.expected.filter((id) => !selected.some((model) => model.id === id));
    if (missing.length > 0) {
      throw new Error(`${provider.id} discovery is missing declared model(s): ${missing.join(', ')}`);
    }
    return selected;
  }
  return selected.length > 0 ? selected : discovered.slice(0, 3);
}

/** The platform-builtin flag is a cloud-only test-harness input. Any other mode or a non-`1`
 * value fails closed, so an inherited/local environment can never claim the builtin lane. */
export function requirePlatformBuiltinMode(flag: string | undefined, mode: string): boolean {
  if (flag === undefined || flag.trim() === '') return false;
  if (flag !== '1') throw new Error('XPOD_LIVE_PLATFORM_BUILTIN must be exactly 1 when set');
  if (mode !== 'cloud') throw new Error('XPOD_LIVE_PLATFORM_BUILTIN is only supported for cloud mode');
  return true;
}

/**
 * Verify the actual authenticated `/api/ai/providers` projection of the deployment-owned
 * connection. The builtin row is read-only and serves the two static deployment models; no
 * user-owned provider credential exists in cloud mode and none is asserted.
 */
export function requireReadOnlyPlatformBuiltin(payload: unknown): { id: string; models: string[] } {
  const wrapped = payload && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as { data?: unknown; providers?: unknown })
    : undefined;
  const rows = Array.isArray(payload)
    ? payload
    : Array.isArray(wrapped?.data)
      ? wrapped.data
      : Array.isArray(wrapped?.providers)
        ? wrapped.providers
        : undefined;
  if (!rows) throw new Error('Builtin provider listing is not a provider array');
  const builtins = rows.filter((row) => row !== null && typeof row === 'object'
    && (row as { builtin?: unknown }).builtin === true);
  if (builtins.length !== 1) throw new Error('Expected exactly one deployment-owned builtin provider');
  const row = builtins[0] as Record<string, unknown>;
  if (row.id !== DEPLOYMENT_BUILTIN_CONNECTION_ID || row.readOnly !== true || row.status !== 'available') {
    throw new Error('Deployment-owned builtin provider is not the expected read-only available connection');
  }
  const selected = Array.isArray(row.selectedModels) ? row.selectedModels : [];
  if (selected.length !== DEPLOYMENT_BUILTIN_MODEL_IDS.length) {
    throw new Error('Deployment-owned builtin provider does not serve exactly the static model list');
  }
  for (const id of DEPLOYMENT_BUILTIN_MODEL_IDS) {
    const matches = selected.filter((model) => model !== null && typeof model === 'object'
      && (model as { id?: unknown }).id === id);
    if (matches.length !== 1) throw new Error(`Deployment-owned builtin model ${id} is missing or duplicated`);
    const model = matches[0] as Record<string, unknown>;
    if (model.provider !== DEPLOYMENT_BUILTIN_CONNECTION_ID || model.availability === 'unavailable') {
      throw new Error(`Deployment-owned builtin model ${id} has a different provider or unavailable status`);
    }
  }
  return { id: DEPLOYMENT_BUILTIN_CONNECTION_ID, models: [...DEPLOYMENT_BUILTIN_MODEL_IDS] };
}

function providerFromFile(): { spec?: ProviderChoice; present: boolean; empty: boolean } {
  if (!existsSync(PROVIDER_KEY_FILE)) return { present: false, empty: false };
  const contents = readFileSync(PROVIDER_KEY_FILE, 'utf8');
  const spec = parseKeyFile(contents);
  return { spec, present: true, empty: !spec };
}

function providerFromEnv(): ProviderChoice | undefined {
  return providerSpec('deepseek', process.env.DEEPSEEK_API_KEY ?? '', 'env')
    ?? providerSpec('kimi', process.env.KIMI_API_KEY ?? process.env.MOONSHOT_API_KEY ?? '', 'env')
    ?? providerSpec('openai', process.env.OPENAI_API_KEY ?? '', 'env')
    ?? providerSpec('google', process.env.GOOGLE_API_KEY ?? process.env.GEMINI_API_KEY ?? '', 'env');
}


async function readJson(response: Response, label: string): Promise<unknown> {
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${label} HTTP ${response.status}: ${redact(text)}`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`${label} returned non-JSON: ${redact(text)}`);
  }
}

function inputUrl(input: RequestInfo | URL): string {
  return input instanceof Request ? input.url : String(input);
}

type AccountControls = {
  password?: { create?: string };
  account?: {
    pod?: string;
    profile?: string;
    bindings?: string;
    clientCredentials?: string;
  };
};

type CloudAccountPassword = {
  authorization: string;
  controls: AccountControls;
  email: string;
  password: string;
};

type StorageBinding = {
  webId: string;
  storageUrl: string;
};

let gatewayKeyCleanup: {
  plaintext: string;
  credentialResource: string;
  clientId: string;
  webId: string;
  accountAuthorization: string;
} | undefined;

async function deleteAcceptanceGatewayKey(): Promise<void> {
  if (!gatewayKeyCleanup) return;
  const { plaintext, credentialResource, clientId, webId, accountAuthorization } = gatewayKeyCleanup;
  try {
    const accountHeaders = accountTokenHeaders(accountAuthorization);
    const detailsResponse = await fetch(credentialResource, { headers: accountHeaders, credentials: 'include' });
    if (detailsResponse.status !== 404) {
      const details = await readJson(detailsResponse, 'GET acceptance CSS credential') as { id?: string; webId?: string };
      if (details.id !== clientId || details.webId !== webId) {
        throw new Error('CSS credential resource does not match the acceptance client and WebID');
      }
      const revoked = await fetch(credentialResource, {
        method: 'DELETE', headers: accountHeaders, credentials: 'include',
      });
      await revoked.arrayBuffer();
      if (!revoked.ok && revoked.status !== 404) {
        throw new Error(`CSS credential revocation failed: HTTP ${revoked.status}`);
      }
    } else {
      await detailsResponse.arrayBuffer();
    }
    // Revoking the Account client credential invalidates authentication; the
    // Account is the only key index, so there is no Pod-side registration left.
    const response = await fetch(new URL('v1/models', BASE_URL), {
      headers: { Authorization: `Bearer ${plaintext}` },
    });
    await response.arrayBuffer();
    if (response.status !== 401) {
      throw new Error(`Revoked Xpod key expected HTTP 401, got ${response.status}`);
    }
    report.keyCleanup = { ok: true, detail: 'Account client credential revoked and authentication rejects the wrapper' };
  } catch (error) {
    report.keyCleanup = {
      ok: false,
      detail: error instanceof Error ? redact(error.message) : 'unknown cleanup error',
    };
    process.exitCode = 1;
  } finally {
    log('gatewayAuthCleanup', report.keyCleanup!);
    writeEvidence();
  }
}

function accountTokenHeaders(token: string): Record<string, string> {
  return {
    Accept: 'application/json',
    Authorization: `CSS-Account-Token ${token}`,
  };
}

function requiredAccountControl(rawUrl: string | undefined, baseUrl: string, label: string): string {
  if (!rawUrl) {
    throw new Error(`Cloud account controls did not expose ${label}`);
  }
  return normalizeAccountControlUrl(rawUrl, baseUrl);
}

function normalizeAcceptanceName(prefix: string): string {
  return prefix
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 24) || 'accept';
}

async function readLocalProvisionCode(): Promise<string> {
  const status = await readJson(
    await fetch(new URL('provision/status', BASE_URL)),
    'GET /provision/status',
  ) as { registered?: boolean; provisionCode?: unknown };
  if (status.registered !== true || typeof status.provisionCode !== 'string' || status.provisionCode.trim() === '') {
    throw new Error('Local Xpod has no active Cloud provision code');
  }
  return status.provisionCode;
}

export async function createCloudAccountPassword(baseUrl: string, prefix: string): Promise<CloudAccountPassword> {
  const normalizedPrefix = normalizeAcceptanceName(prefix);
  const suffix = Date.now().toString(36);
  const email = `${normalizedPrefix}-${suffix}@test.com`;
  const password = 'test123456';
  const createAccountUrl = new URL('.account/account/', baseUrl).toString();

  const createAccount = await fetch(createAccountUrl, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({}),
  });
  const createAccountBody = await readJson(createAccount, 'POST Cloud /.account/account') as { authorization?: string };
  if (!createAccountBody.authorization) {
    throw new Error('Cloud account creation did not return an account token');
  }

  const accountIndexUrl = new URL('.account/', baseUrl).toString();
  const accountIndex = await readJson(await fetch(accountIndexUrl, {
    headers: accountTokenHeaders(createAccountBody.authorization),
    credentials: 'include',
  }), 'GET Cloud account controls') as { controls?: AccountControls };
  const controls = accountIndex.controls ?? {};
  const passwordCreateUrl = requiredAccountControl(controls.password?.create, baseUrl, 'controls.password.create');
  const createPassword = await fetch(passwordCreateUrl, {
    method: 'POST',
    headers: {
      ...accountTokenHeaders(createAccountBody.authorization),
      'Content-Type': 'application/json',
    },
    credentials: 'include',
    body: JSON.stringify({ email, password }),
  });
  if (!createPassword.ok) {
    throw new Error(`Cloud password creation failed: ${createPassword.status} ${redact(await createPassword.text().catch(() => ''))}`);
  }

  return {
    authorization: createAccountBody.authorization,
    controls,
    email,
    password,
  };
}

function parseBindingCandidates(value: unknown): StorageBinding[] {
  const candidates: StorageBinding[] = [];
  const visit = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    const record = node as Record<string, unknown>;
    const webId = typeof record.webId === 'string'
      ? record.webId
      : typeof record.webid === 'string'
        ? record.webid
        : undefined;
    const storageUrl = typeof record.storageUrl === 'string'
      ? record.storageUrl
      : typeof record.podUrl === 'string'
        ? record.podUrl
        : typeof record.pod === 'string'
          ? record.pod
          : undefined;
    if (webId && storageUrl) {
      candidates.push({ webId, storageUrl });
    }
    for (const child of Object.values(record)) {
      if (child && typeof child === 'object') visit(child);
    }
  };
  visit(value);
  return candidates;
}

function normalizeStorageUrl(value: string): string {
  const url = new URL(value);
  url.pathname = url.pathname.endsWith('/') ? url.pathname : `${url.pathname}/`;
  url.search = '';
  url.hash = '';
  return url.toString();
}

function chooseLocalBinding(candidates: StorageBinding[], canonicalBaseUrl: string): StorageBinding | undefined {
  const normalizedCanonical = normalizeStorageUrl(canonicalBaseUrl);
  return candidates.find((candidate) => normalizeStorageUrl(candidate.storageUrl).startsWith(normalizedCanonical));
}

async function fetchCloudAccountBindings(
  baseUrl: string,
  controls: AccountControls,
  authorization: string,
  fetchImpl: typeof fetch = fetch,
): Promise<StorageBinding[]> {
  if (!controls.account?.bindings) throw new Error('Cloud account controls did not expose controls.account.bindings');
  const url = requiredAccountControl(controls.account.bindings, baseUrl, 'controls.account.bindings');
  const response = await fetchImpl(url, {
    headers: accountTokenHeaders(authorization),
    credentials: 'include',
  });
  return parseBindingCandidates(await readJson(response, 'GET Cloud controls.account.bindings'));
}

async function createCloudManagedLocalPod(options: {
  baseUrl: string;
  authorization: string;
  controls: AccountControls;
  canonicalBaseUrl: string;
  provisionCode: string;
  provisionReceipt: string;
  webId: string;
  webIdLink: string;
  podUrl: string;
  username: string;
  fetchImpl?: typeof fetch;
}): Promise<StorageBinding> {
  const createPodUrl = requiredAccountControl(options.controls.account?.pod, options.baseUrl, 'controls.account.pod');
  const response = await (options.fetchImpl ?? fetch)(createPodUrl, {
    method: 'POST',
    headers: {
      ...accountTokenHeaders(options.authorization),
      'Content-Type': 'application/json',
    },
    credentials: 'include',
    body: JSON.stringify({
      name: options.username,
      settings: {
        provisionCode: options.provisionCode,
        provisionReceipt: options.provisionReceipt,
        webId: options.webId,
      },
    }),
  });
  const body = await readJson(response, 'POST Cloud controls.account.pod') as {
    webId?: unknown; pod?: unknown; podUrl?: unknown; webIdResource?: unknown; podResource?: unknown;
  };
  if (!body || body.webId !== options.webId || (body.pod ?? body.podUrl) !== options.podUrl) {
    throw new Error('Cloud finalize returned a different WebID/storage binding');
  }
  const accountRoot = new URL('../', createPodUrl);
  const pointer = (value: unknown): URL => {
    if (typeof value !== 'string' || !value || value !== value.trim()) {
      throw new Error('Cloud finalize did not return valid Account binding pointers');
    }
    const url = new URL(value, options.baseUrl);
    if (url.origin !== accountRoot.origin || !url.pathname.startsWith(accountRoot.pathname) ||
      url.username || url.password || url.search || url.hash) {
      throw new Error('Cloud finalize returned an Account binding pointer outside this Account');
    }
    return url;
  };
  const webIdResource = pointer(body.webIdResource);
  const podResource = pointer(body.podResource);
  if (!webIdResource.pathname.endsWith(`/${encodeURIComponent(options.webIdLink)}/`) ||
    !podResource.pathname.startsWith(new URL(createPodUrl).pathname) || podResource.href === createPodUrl) {
    throw new Error('Cloud finalize returned inconsistent Account binding pointers');
  }

  for (let attempt = 0; attempt < 20; attempt++) {
    const bindings = await fetchCloudAccountBindings(options.baseUrl, options.controls, options.authorization, options.fetchImpl);
    const binding = bindings.find((candidate) => candidate.webId === options.webId && candidate.storageUrl === options.podUrl);
    if (binding) return binding;
    if (bindings.some((candidate) => candidate.storageUrl === options.podUrl)) {
      throw new Error('Cloud Account published a different WebID/storage binding');
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error('Cloud account did not publish the Local-managed WebID/storage binding');
}

async function prepareLocalProvisionedPod(options: {
  cloudBaseUrl: string;
  localBaseUrl: string;
  provisionCode: string;
  username: string;
  webId: string;
  canonicalBaseUrl: string;
  fetchImpl?: typeof fetch;
}): Promise<{ provisionReceipt: string; podUrl: string; webId: unknown }> {
  const payload = new ProvisionCodeCodec(options.cloudBaseUrl).decode(options.provisionCode);
  const callbackToken = payload?.serviceAccessToken ?? payload?.serviceToken;
  if (!payload || !callbackToken) {
    throw new Error('Local provisionCode did not expose a valid Local callback token');
  }

  const response = await (options.fetchImpl ?? fetch)(new URL('provision/pods', options.localBaseUrl), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${callbackToken}`,
    },
    body: JSON.stringify({
      podName: options.username,
      webId: options.webId,
    }),
  });
  const body = await readJson(response, 'POST Local /provision/pods') as {
    podUrl?: unknown;
    webId?: unknown;
    provisionReceipt?: unknown;
  };
  const expectedPodUrl = new URL(`${encodeURIComponent(options.username)}/`, options.canonicalBaseUrl).href;
  if (!body || body.webId !== options.webId || body.podUrl !== expectedPodUrl ||
    typeof body.provisionReceipt !== 'string' || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(body.provisionReceipt)) {
    throw new Error('POST Local /provision/pods returned inconsistent identity, Pod or receipt');
  }
  // Check observable payload consistency; Cloud is responsible for verifying the signature.
  let receipt: Record<string, unknown>;
  try { receipt = JSON.parse(Buffer.from(body.provisionReceipt.split('.')[0], 'base64url').toString('utf8')); }
  catch { throw new Error('Local provision receipt payload is malformed'); }
  if (!receipt || receipt.typ !== 'xpod-provision-receipt' || receipt.webId !== options.webId ||
    receipt.podUrl !== body.podUrl || receipt.podName !== options.username ||
    typeof receipt.exp !== 'number' || !Number.isFinite(receipt.exp) || receipt.exp <= Math.floor(Date.now() / 1000)) {
    throw new Error('Local provision receipt does not bind the prepared Cloud identity and Pod');
  }
  return { provisionReceipt: body.provisionReceipt, podUrl: body.podUrl, webId: body.webId };
}

export async function prepareManagedLocalAcceptancePod(options: {
  baseUrl: string;
  localBaseUrl: string;
  canonicalBaseUrl: string;
  authorization: string;
  controls: AccountControls;
  username: string;
  provisionCode: string;
  fetchImpl?: typeof fetch;
}): Promise<StorageBinding> {
  return (await prepareManagedLocalAcceptancePods({ ...options, usernames: [options.username] }))[0];
}

/** Prepare one identity, then verify each distinct managed storage binding with Cloud.
 * The existing receipt/provisioning implementation is shared with single-Pod acceptance.
 */
export async function prepareManagedLocalAcceptancePods(options: {
  baseUrl: string;
  localBaseUrl: string;
  canonicalBaseUrl: string;
  authorization: string;
  controls: AccountControls;
  usernames: readonly string[];
  provisionCode: string;
  fetchImpl?: typeof fetch;
}): Promise<StorageBinding[]> {
  if (!options.usernames.length || new Set(options.usernames).size !== options.usernames.length
    || options.usernames.some(name => !name || normalizeAcceptanceName(name) !== name)) {
    throw new Error('Acceptance Pod names must be distinct normalized names');
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const profileUrl = requiredAccountControl(options.controls.account?.profile, options.baseUrl, 'controls.account.profile');
  const preparedIdentity = await readJson(await fetchImpl(profileUrl, {
    method: 'POST',
    headers: { ...accountTokenHeaders(options.authorization), 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({ podName: options.usernames[0] }),
  }), 'POST Cloud controls.account.profile') as { webId?: unknown; webIdLink?: unknown };
  if (!preparedIdentity || typeof preparedIdentity.webId !== 'string' || !preparedIdentity.webId ||
    /[\u0000-\u0020\u007f\\]/u.test(preparedIdentity.webId) ||
    typeof preparedIdentity.webIdLink !== 'string' || !preparedIdentity.webIdLink ||
    preparedIdentity.webIdLink !== preparedIdentity.webIdLink.trim()) {
    throw new Error('Cloud profile preparation did not return a valid WebID and Account link');
  }
  const identity = new URL(preparedIdentity.webId);
  const cloud = new URL(options.baseUrl);
  if (!['http:', 'https:'].includes(identity.protocol) || identity.origin !== cloud.origin ||
    !identity.pathname.startsWith(cloud.pathname) || identity.username || identity.password || identity.search) {
    throw new Error('Prepared WebID is outside the acceptance Cloud identity authority');
  }
  const preparedWebId: string = preparedIdentity.webId;
  const webIdLink: string = preparedIdentity.webIdLink;
  const bindings: StorageBinding[] = [];
  for (const username of options.usernames) {
    const preparedPod = await prepareLocalProvisionedPod({
      cloudBaseUrl: options.baseUrl,
      localBaseUrl: options.localBaseUrl,
      canonicalBaseUrl: options.canonicalBaseUrl,
      provisionCode: options.provisionCode,
      username,
      webId: preparedWebId,
      fetchImpl,
    });
    bindings.push(await withProvisionReceiptFailureDiagnostics(() => createCloudManagedLocalPod({ ...options, username, fetchImpl, ...preparedPod,
      webId: preparedWebId, webIdLink }), () => ({
      cloudBaseUrl: options.baseUrl, canonicalBaseUrl: options.canonicalBaseUrl,
      username, provisionCode: options.provisionCode,
      provisionReceipt: preparedPod.provisionReceipt, preparedPodUrl: preparedPod.podUrl,
      preparedWebId,
    }), projection => log('provision-receipt', { ...projection })));
  }
  return bindings;
}

async function createHostedPod(options: {
  baseUrl: string;
  authorization: string;
  controls: AccountControls;
  username: string;
}): Promise<StorageBinding> {
  const createPodUrl = requiredAccountControl(options.controls.account?.pod, options.baseUrl, 'controls.account.pod');
  const response = await fetch(createPodUrl, {
    method: 'POST',
    headers: {
      ...accountTokenHeaders(options.authorization),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ name: options.username }),
  });
  const body = await readJson(response, 'POST hosted controls.account.pod');
  const bindings = parseBindingCandidates(body);
  const binding = chooseLocalBinding(bindings, options.baseUrl);
  if (!binding) {
    throw new Error(`${MODE} account did not return a WebID/Pod hosted by ${options.baseUrl}`);
  }
  return binding;
}

export async function createCloudClientCredentials(options: {
  baseUrl: string;
  authorization: string;
  controls: AccountControls;
  webId: string;
  name: string;
  /** Injected transport for prep/acceptance harnesses; defaults to global fetch. */
  fetchImpl?: typeof fetch;
}): Promise<{ id: string; secret: string; resource: string }> {
  const clientCredentialsUrl = requiredAccountControl(
    options.controls.account?.clientCredentials,
    options.baseUrl,
    'controls.account.clientCredentials',
  );
  const request = options.fetchImpl ?? fetch;
  const response = await request(clientCredentialsUrl, {
    method: 'POST',
    headers: {
      ...accountTokenHeaders(options.authorization),
      'Content-Type': 'application/json',
    },
    credentials: 'include',
    body: JSON.stringify({ name: options.name, webId: options.webId }),
  });
  const body = await readJson(response, 'POST Cloud controls.account.clientCredentials') as {
    id?: string;
    secret?: string;
    resource?: string;
  };
  if (!body.id || !body.secret || !body.resource) {
    throw new Error('Cloud client credentials response did not include id, secret and resource');
  }
  const resource = new URL(body.resource, options.baseUrl);
  if (resource.origin !== new URL(options.baseUrl).origin || !resource.pathname.startsWith('/.account/')
    || resource.username || resource.password || resource.search || resource.hash) {
    throw new Error('Cloud client credential resource is outside the trusted Account endpoint');
  }
  return { id: body.id, secret: body.secret, resource: resource.href };
}

/** Record a fixed runtime reason (and an observed numeric status) then fail. */
function failRuntime(reason: RuntimeFailureReason, httpStatus: number | undefined, detail: string): never {
  report.runtimeReason = reason;
  if (Number.isInteger(httpStatus)) report.runtimeHttpStatus = httpStatus;
  return fail('runtime', detail);
}

/** Which origin is authoritative for OIDC discovery in this mode.
 * Managed Local is NOT its own IdP: Local stores/provisions only and its
 * configured issuer is the Cloud. Cloud and Standalone are their own issuer. */
export function preflightIdentityOrigin(mode: string, baseUrl: string, cloudIdp: string): string {
  return mode === 'local' ? cloudIdp : baseUrl;
}

/** One bounded discovery probe against the authoritative origin.
 * Returns the observed status (or undefined when transport failed) and whether it
 * was OK. Same Accept header and 5s bound as the original checkServer parity. */
export async function probeIdentityDiscovery(origin: string, fetchImpl: typeof fetch = fetch): Promise<{ status?: number; ok: boolean }> {
  try {
    const probe = await fetchImpl(new URL('.well-known/openid-configuration', origin), {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(5_000),
    });
    return { status: probe.status, ok: probe.ok };
  } catch { return { ok: false }; }
}

/** Which transport carries the Pod LDP probe, extracted so the regression test drives
 * the real production choice. The Pod uses the client-credentials session's exchanged
 * DPoP transport; `main` calls this, so changing it changes what the test exercises. */
export function podProbeTransport<T>(session: { fetch: T }): T {
  return session.fetch;
}

/** The Pod LDP read/write the acceptance performs, as ONE production helper.
 *
 * `main` calls this with the exchanged DPoP session transport, so a regression test
 * can drive the same code path instead of re-implementing it. The result is a fixed
 * classification plus an integer status: no body, URL, credential or header value is
 * ever returned, so a failure can be projected without leaking private material. */
export interface PodProbeResult {
  readonly ok: boolean;
  readonly reason?: PodFailureReason;
  readonly status?: number;
  readonly detail: string;
}

export async function probePodReadWrite(input: {
  fetch: typeof fetch;
  probeUrl: string;
  probeBody: string;
  acceptId: string;
  onPhase?: (phase: 'put-probe' | 'get-probe', canonical?: string) => void;
}): Promise<PodProbeResult> {
  input.onPhase?.('put-probe', input.probeUrl);
  let put: Response;
  try {
    put = await input.fetch(input.probeUrl, {
      method: 'PUT',
      headers: { 'content-type': 'text/turtle' },
      body: input.probeBody,
    });
  } catch {
    return { ok: false, reason: 'put-http', detail: 'Pod PUT transport failed' };
  }
  if (!put.ok) {
    // The fixed reason and the integer status ARE the evidence. No response body,
    // header, challenge or URL is read here: any of them can echo private material
    // into a report, and `redact` is not a closed whitelist.
    return { ok: false, reason: 'put-http', status: put.status, detail: `Pod PUT HTTP ${put.status}` };
  }
  input.onPhase?.('get-probe', input.probeUrl);
  let got: Response;
  try {
    got = await input.fetch(input.probeUrl, { headers: { accept: 'text/turtle' } });
  } catch {
    return { ok: false, reason: 'get-http', detail: 'Pod GET transport failed' };
  }
  // A broken response stream must be classified, not thrown: otherwise the failure
  // escapes with an arbitrary implementation message instead of fixed facts.
  let gotBody: string;
  try {
    gotBody = await got.text();
  } catch {
    return { ok: false, reason: 'get-http', status: got.status, detail: `Pod GET body read failed (HTTP ${got.status})` };
  }
  if (!got.ok) {
    return { ok: false, reason: 'get-http', status: got.status, detail: `Pod GET HTTP ${got.status}` };
  }
  if (!gotBody.includes(input.acceptId)) {
    return { ok: false, reason: 'content-mismatch', status: got.status, detail: 'Pod GET content mismatch' };
  }
  return { ok: true, status: got.status, detail: 'pod probe ok' };
}

async function main(): Promise<void> {
  const platformBuiltin = (() => {
    try {
      return requirePlatformBuiltinMode(process.env.XPOD_LIVE_PLATFORM_BUILTIN, MODE);
    } catch (error) {
      return fail('aiConnections', error instanceof Error ? error.message : 'Invalid platform builtin flag');
    }
  })();
  report.stage = 'runtime';
  // checkServer() probes this origin's discovery endpoint and swallows transport
  // errors, returning false. A false here means either transport failure or a
  // non-2xx discovery response; record the observable status separately.
  // One probe supplies BOTH the boolean checkServer would compute and the status
  // we want to report, so the success path makes no extra request.
  // The preflight verifies the AUTHORITATIVE identity origin, which is not the
  // canary's own BASE_URL for managed Local: Local is the storage/provision target
  // and its configured SOLID_OIDC_ISSUER is the Cloud issuer. Probing Local's own
  // well-known is therefore wrong by contract (it answers 404 on purpose). Cloud
  // and Standalone are their own issuer, so their BASE_URL stays authoritative.
  // No new configuration: these are the existing XPOD_BASE_URL / XPOD_LIVE_CLOUD_IDP
  // inputs the harness already supplies.
  const identityOrigin = preflightIdentityOrigin(MODE, BASE_URL, CLOUD_IDP);
  const preflight = await probeIdentityDiscovery(identityOrigin);
  const discoveryStatus = preflight.status;
  if (!preflight.ok) {
    // Attribute to the origin actually probed: a Cloud discovery failure must not
    // be reported as a Local gateway failure.
    failRuntime(discoveryStatus === undefined ? 'discovery-unreachable' : 'discovery-http', discoveryStatus,
      MODE === 'local' ? `Identity issuer unreachable at ${identityOrigin}` : `Gateway unreachable at ${BASE_URL}`);
  }
  const statusResponse = await fetch(new URL('service/status', BASE_URL));
  if (!statusResponse.ok) {
    failRuntime('service-status-http', statusResponse.status, `service/status HTTP ${statusResponse.status}`);
  }
  // An OK-but-malformed payload is its own honest reason, distinct from transport
  // failure and from CSS/API reporting a non-running status.
  let statusPayload: Array<{ name?: string; status?: string; pid?: number }>;
  try {
    const parsed = JSON.parse(await statusResponse.text()) as unknown;
    if (!Array.isArray(parsed)) throw new Error('not an array');
    statusPayload = parsed as Array<{ name?: string; status?: string; pid?: number }>;
  } catch {
    failRuntime('service-status-invalid', statusResponse.status, 'service/status returned malformed JSON');
  }
  const css = statusPayload.find((item) => item.name === 'css');
  const api = statusPayload.find((item) => item.name === 'api');
  if (css?.status !== 'running' || api?.status !== 'running') {
    failRuntime('css-api-not-running', statusResponse.status, `CSS/API not running: css=${css?.status ?? 'missing'} api=${api?.status ?? 'missing'}`);
  }
  layer('runtime', true, `css pid ${css.pid} api pid ${api.pid}`);
  report.stage = 'identity';
  const localSolidTargets: Array<{ url: string; method: string }> = [];
  const observedTransportFetch: typeof fetch = async(input, init) => {
    localSolidTargets.push({ url: inputUrl(input), method: init?.method ?? (input instanceof Request ? input.method : 'GET') });
    return fetch(input, init);
  };
  let localSolidTransport = observedTransportFetch;
  let identityBaseUrl = BASE_URL;
  let account: AccountSetup;
  let cloudAccount: CloudAccountPassword;
  let session: Awaited<ReturnType<typeof loginWithClientCredentials>>;
  try {
    let localRoute: Awaited<ReturnType<typeof discoverSolidLocalRoute>>;
    if (MODE === 'local') {
      report.substage = 'route-discovery';
      localRoute = await discoverSolidLocalRoute({
        fetch,
        localBaseUrl: BASE_URL,
        statusUrl: new URL('provision/status', BASE_URL).toString(),
      });
      if (!localRoute) {
        throw new Error('Gateway did not expose a canonical-to-local Solid route');
      }
      if (new URL(localRoute.localBaseUrl).origin !== new URL(BASE_URL).origin) {
        throw new Error(`Local route points at ${localRoute.localBaseUrl}, expected ${BASE_URL}`);
      }
      const canonicalPodUrl = new URL(localRoute.canonicalBaseUrl);
      if (canonicalPodUrl.protocol !== 'https:') {
        throw new Error(`Canonical Pod route must use HTTPS, got ${canonicalPodUrl.protocol}`);
      }
      if (canonicalPodUrl.origin === new URL(BASE_URL).origin
        || [ 'localhost', '127.0.0.1', '::1' ].includes(canonicalPodUrl.hostname)) {
        throw new Error(`Canonical Pod route is not a Cloud-assigned protocol address: ${canonicalPodUrl.origin}`);
      }
      const verifiedRoute = localRoute;
      report.localRoute = {
        canonicalBaseUrl: verifiedRoute.canonicalBaseUrl,
        localBaseUrl: verifiedRoute.localBaseUrl,
      };
      localSolidTransport = createSolidLocalRouteFetch({
        fetch: observedTransportFetch,
        routes: () => [verifiedRoute],
      });
      identityBaseUrl = CLOUD_IDP;
    } else {
      const discovery = await readJson(
        await fetch(new URL('.well-known/openid-configuration', BASE_URL)),
        'GET hosted OIDC discovery',
      ) as { issuer?: string };
      if (!discovery.issuer || new URL(discovery.issuer).origin !== new URL(BASE_URL).origin) {
        throw new Error(`${MODE} must use its own IdP, got ${discovery.issuer ?? 'no issuer'}`);
      }
      identityBaseUrl = discovery.issuer;
    }
    report.substage = 'account-create';
    cloudAccount = await createCloudAccountPassword(identityBaseUrl, `accept-${MODE}`);
    const username = normalizeAcceptanceName(`a-${MODE}-${randomUUID().slice(0, 8)}`);
    const podOptions = {
      baseUrl: identityBaseUrl,
      authorization: cloudAccount.authorization,
      controls: cloudAccount.controls,
      username,
    };
    if (MODE === 'local' && localRoute) report.substage = 'managed-pod-claim';
    const binding = MODE === 'local' && localRoute
      ? await prepareManagedLocalAcceptancePod({
        ...podOptions,
        localBaseUrl: localRoute.localBaseUrl,
        canonicalBaseUrl: localRoute.canonicalBaseUrl,
        provisionCode: await readLocalProvisionCode(),
      })
      : await createHostedPod(podOptions);
    report.substage = 'client-credential';
    const credentials = await createCloudClientCredentials({
      baseUrl: identityBaseUrl,
      authorization: cloudAccount.authorization,
      controls: cloudAccount.controls,
      webId: binding.webId,
      name: `accept-client-${ACCEPT_ID}`,
    });
    account = {
      clientId: credentials.id,
      clientSecret: credentials.secret,
      webId: binding.webId,
      podUrl: normalizeStorageUrl(binding.storageUrl),
      issuer: await discoverOidcIssuerFromWebId(binding.webId, identityBaseUrl),
      email: cloudAccount.email,
      password: cloudAccount.password,
    };
    if (new URL(account.issuer).origin !== new URL(identityBaseUrl).origin) {
      throw new Error(`OIDC issuer ${account.issuer} does not match acceptance Cloud/standalone ${identityBaseUrl}`);
    }
    report.webId = account.webId;
    report.podUrl = account.podUrl;
    log('auth', { phase: 'client-credentials-login', issuer: account.issuer, webId: account.webId });
    report.substage = 'session-login';
    session = await loginWithClientCredentials(account, localSolidTransport);
    log('auth', { phase: 'client-credentials-login-complete', isLoggedIn: session.info.isLoggedIn });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unknown identity setup error';
    fail('identity', redact(message));
  }
  layer('identity', true, `mode=${MODE} issuer=${account.issuer} webId=${account.webId} pod=${account.podUrl}`);
  delete report.substage;
  report.stage = 'podReadWrite';
  // The Gateway refuses a DPoP-bound session for Pod-backed work
  // (`caller_dpop_replay_unsupported`) for API calls that act on the caller's behalf. That is an
  // API-layer refusal and does not change how this session authenticates directly to the Pod.
  // The canary therefore probes the Pod with the DPoP session it already exchanged above.
  // It does not go through the page's on-demand
  // capability: those helpers resolve controls against `window`, which a server-side acceptance
  // does not have.
  const sessionCredential = `sk-${Buffer.from(
    `${account.clientId}:${account.clientSecret}`,
    'utf8',
  ).toString('base64')}`;
  // The retried request leaves through the route-aware plain transport, never the session
  // transport: the session transport attaches the session's own token and would overwrite the
  // credential the retry is carrying. A pooled connection the ingress already closed surfaces as
  // a socket error on that fresh request, so one transport-level retry keeps a credential that
  // the Gateway accepts from being reported as a credential failure.
  const credentialTransport: typeof fetch = async (input, init) => {
    try {
      return await localSolidTransport(input, init);
    } catch {
      return await localSolidTransport(input, init);
    }
  };
  // Gateway API calls keep the session transport: a 403 `service_access_missing` is
  // retried once with the session credential, which is what that wrapper is for.
  const authenticatedFetch = withRequestPodAuthorization(
    session.fetch,
    async () => `Bearer ${sessionCredential}`,
    credentialTransport,
  );
  // The Pod probe reuses the client-credentials session and its route-aware
  // transport. The `sk-` interface key is for Gateway API calls: the server decodes
  // it, sends Basic credentials to the token endpoint and gets back an access token
  // bound to a DPoP key, which is what authorizes Pod traffic here.
  const podCredentialFetch = podProbeTransport(session);

  const probePath = `acceptance/${ACCEPT_ID}.ttl`;
  const probeUrl = new URL(probePath, account.podUrl).toString();
  const probeBody = [
    '@prefix xpod: <https://undefineds.co/ns#> .',
    '<> a xpod:AcceptanceProbe ;',
    `  xpod:id "${ACCEPT_ID}" .`,
    '',
  ].join('\n');
  // One production helper owns the Pod LDP exchange so the test exercises the same
  // code `main` runs, rather than a parallel copy.
  const probe = await probePodReadWrite({
    fetch: podCredentialFetch,
    probeUrl,
    probeBody,
    acceptId: ACCEPT_ID,
    onPhase: (phase, canonical) => {
      report.podPhase = phase;
      log('podReadWrite', { phase, ...(canonical ? { canonical } : {}) });
    },
  });
  if (!probe.ok) {
    report.podReason = probe.reason;
    if (probe.status !== undefined) report.podHttpStatus = probe.status;
    fail('podReadWrite', probe.detail);
  }
  const expectedProbeTarget = report.localRoute
    ? new URL(probeUrl.slice(report.localRoute.canonicalBaseUrl.length), report.localRoute.localBaseUrl).toString()
    : probeUrl;
  for (const method of ['PUT', 'GET']) {
    if (!localSolidTargets.some((target) => target.url === expectedProbeTarget && target.method === method)) {
      // Fixed classification: the canonical->local route was not preserved for this
      // method. No URL is projected.
      report.podPhase = 'route-observation';
      report.podReason = 'route-target-mismatch';
      fail('podReadWrite', `${method} canonical Pod request was not observed at the expected local target`);
    }
  }
  report.probeUrl = probeUrl;
  if (report.localRoute) report.localRoute.verifiedTarget = expectedProbeTarget;
  layer('podReadWrite', true, `canonical=${probeUrl} networkTarget=${expectedProbeTarget}`);
  report.stage = 'aiConnections';

  const authSession: SolidAuthSession = {
    info: session.info,
    fetch: authenticatedFetch,
  };
  const database = drizzle(authSession, {
    podUrl: account.podUrl,
    schema: {
      aiModel: aiModelResource,
      aiProvider: aiProviderResource,
      credential: credentialResource,
    },
    autoConnect: false,
    resourcePreparation: 'off',
  }) as unknown as SolidDatabase;
  const podStore = createXpodAiConnectionsPodStore({
    database,
    authenticatedFetch,
    webId: account.webId,
    podUrl: account.podUrl,
  });
  if (
    !podStore.createApiKeyCredential
    || !podStore.markCredentialHealth
    || !podStore.saveDiscoveredModels
    || !podStore.saveModelSelection
  ) {
    fail('aiConnections', 'The Pod store does not expose the required credential and model persistence operations');
  }
  // Xpod holds no owner key (docs/pod-interface-key.md decision 7), so every Pod-backed API call
  // has to carry the caller's own interface key - the same credential the host's session fetch
  // attaches after the API answers 403 service_access_missing. This acceptance drives the API
  // directly, so it attaches the account's interface key itself; the Solid session stays in use for
  // the direct Pod reads and writes above.
  const ownerCredentialFetch = createOwnerCredentialFetch(account, localSolidTransport);
  const client = createXpodAiConnectionsClient({
    webId: account.webId,
    podUrl: account.podUrl,
    authenticatedFetch: ownerCredentialFetch,
  });

  const verifyTaskApproval = async (ownerInterfaceKey: string): Promise<void> => {
    if (!TASK_APPROVAL_ENABLED) return;
    const result = await acceptLiveTaskApproval({
      mode: 'device', gateway: BASE_URL, podUrl: account.podUrl, webId: account.webId,
      ownerInterfaceKey, ownerFetch: ownerCredentialFetch, session: authSession,
      onEvidence: (evidence) => { report.taskApproval = evidence; writeEvidence(); },
    });
    if (!result.ok) fail('taskApproval', result.failure ?? 'Task acceptance cleanup failed');
    layer('taskApproval', true, 'Device approve/reject/Stop, same Run and attempt, owner CAS, terminal Session and stable duplicate delivery verified');
  };

  const { gatewayKey, initialModelIds } = await verifyGatewayKeyLifecycle({
    baseUrl: identityBaseUrl,
    authorization: cloudAccount.authorization,
    controls: cloudAccount.controls,
    webId: account.webId,
  });
  report.stage = 'aiConnections';

  if (platformBuiltin) {
    // The owned Cloud container serves its deployment builtin; the actual inference path is
    // Cloud container -> real public RC builtin -> platform upstream. No Pod provider CRUD is
    // performed or claimed in this mode.
    const response = await fetch(new URL('/api/ai/providers', BASE_URL), {
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${gatewayKey}`,
        'X-Xpod-Pod-Url': account.podUrl,
      },
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
    });
    const listing = await response.text();
    if (response.status !== 200) {
      fail('aiConnections', `Authenticated builtin provider listing expected HTTP 200, got ${response.status}`);
    }
    let payload: unknown;
    try {
      payload = JSON.parse(listing) as unknown;
    } catch {
      fail('aiConnections', 'Authenticated builtin provider listing returned non-JSON');
    }
    let builtin: { id: string; models: string[] };
    try {
      builtin = requireReadOnlyPlatformBuiltin(payload);
    } catch (error) {
      fail('aiConnections', error instanceof Error ? error.message : 'Builtin provider projection failed');
    }
    report.provider = builtin.id;
    report.offeringId = 'deployment-builtin';
    report.modelIds = [...builtin.models];
    layer('aiConnections', true,
      `deployment-owned read-only builtin provider ${builtin.id} serves selected models ${builtin.models.join(', ')}; user provider CRUD is not exercised in cloud mode`);
    if (TASK_APPROVAL_ENABLED) {
      fail('taskApproval', 'Task approval requires a Pod-owned credential and is not supported for the deployment builtin');
    }
    await projectModelsAndChat(gatewayKey, ['linx-lite'], 'linx-lite');
    writeEvidence();
    return;
  }

  const fileState = providerFromFile();
  if (fileState.present && !fileState.spec) {
    fail('aiConnections', `Provider key file is present but invalid: ${PROVIDER_KEY_FILE}`);
  }
  const provider = fileState.spec ?? providerFromEnv();
  if (!provider) {
    const missing = fileState.present
      ? `key file present but empty: ${PROVIDER_KEY_FILE}`
      : `write provider=deepseek and apiKey=... to ${PROVIDER_KEY_FILE}`;
    try {
      const credential = await client.createLocalCredential('openai', {
        offeringId: 'official-subscription',
        label: `Live acceptance ${ACCEPT_ID}`,
      });
      const discovery = await client.discoverModels('openai');
      const selected = discovery.models.slice(0, 3);
      if (selected.length === 0) {
        fail('aiConnections', `Imported the local OpenAI subscription, but model discovery returned no models; ${missing}`);
      }
      await podStore.markCredentialHealth('openai', credential.id, 'healthy', credential.version);
      await podStore.saveDiscoveredModels('openai', credential.id, discovery.models);
      await podStore.saveModelSelection('openai', selected, credential.id);
      const selectedIds = selected.map((model: { id: string }) => model.id);
      report.provider = 'openai';
      report.offeringId = 'official-subscription';
      report.modelIds = selectedIds;
      layer(
        'aiConnections',
        true,
        `imported the existing local OpenAI subscription into the Pod; discovered ${discovery.models.length}; selected ${selectedIds.join(', ')}; ${missing}`,
      );
      await projectModelsAndChat(gatewayKey, selectedIds);
      await verifyTaskApproval(gatewayKey);
      writeEvidence();
      return;
    } catch (error) {
      if (report.taskApproval) throw error;
      const detail = error instanceof Error ? redact(error.message) : 'unknown local subscription import error';
      layer('aiConnections', false, `${missing}; local OpenAI subscription import failed: ${detail}`);
      layer('models', false, initialModelIds.length === 0
        ? 'data: [] — auth/route only, Chat not proven'
        : `${initialModelIds.length} existing model(s) — Provider persistence not verified`);
      layer('chat', false, 'Skipped: no verified provider credential');
      report.failedStage ??= report.stage;
      writeEvidence();
      process.exitCode = 2;
      return;
    }
  }
  report.provider = provider.id;
  report.offeringId = provider.offeringId;
  const proxy = await proxyUrl();
  const credential = await podStore.createApiKeyCredential(provider.id, {
    offeringId: provider.offeringId,
    apiKey: provider.apiKey,
    label: `Live acceptance ${ACCEPT_ID}`,
    ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
    ...(proxy ? { proxyUrl: proxy } : {}),
  });
  if (!credential || typeof credential !== 'object' || !('id' in credential)
    || typeof credential.id !== 'string' || !credential.id) {
    fail('aiConnections', 'The Pod store did not return a persisted provider credential id');
  }
  const discovery = await client.discoverModels(provider.id, {
    credentialId: credential.id,
    offeringId: provider.offeringId,
    apiKey: provider.apiKey,
    ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
    ...(proxy ? { proxyUrl: proxy } : {}),
  });
  const discoveredIds = discovery.models.map((model: { id: string }) => model.id);
  let toSave: typeof discovery.models;
  try {
    toSave = selectDiscoveredModels(provider, discovery.models);
  } catch (error) {
    fail('aiConnections', error instanceof Error ? error.message : 'Declared model selection failed');
  }
  if (toSave.length === 0) {
    fail('aiConnections', `${provider.id} discovery returned no models`);
  }
  if (!('version' in credential) || typeof credential.version !== 'number' || !Number.isFinite(credential.version)) {
    fail('aiConnections', 'The Pod store did not return a valid persisted credential version');
  }
  const credentialVersion = credential.version;
  await podStore.markCredentialHealth(provider.id, credential.id, 'healthy', credentialVersion);
  await podStore.saveDiscoveredModels(provider.id, credential.id, discovery.models);
  await podStore.saveModelSelection(provider.id, toSave, credential.id);
  const selectedIds = toSave.map((model: { id: string }) => model.id);
  const selectionDb = database as unknown as SelectionStateDb;
  const providerRows = await selectionDb.select().from(aiProviderResource).execute();
  const modelRows = await selectionDb.select().from(aiModelResource).execute();
  const providerSummary = (await client.listProviders()).find((item) => item.id === provider.id);
  log('aiConnectionsState', {
    providerRows: providerRows.map((row) => ({
      id: row.id,
      hasModel: Array.isArray(row.hasModel) ? row.hasModel : row.hasModel ? [row.hasModel] : [],
    })),
    modelRows: modelRows.map((row) => ({
      id: row.id,
      isProvidedBy: row.isProvidedBy,
      status: row.status,
    })),
    gatewayCredentialCount: providerSummary?.credentials.length ?? 0,
    gatewaySelectedModels: providerSummary?.selectedModels.map((model) => model.id) ?? [],
  });
  report.modelIds = selectedIds;
  layer(
    'aiConnections',
    true,
    `wrote ${provider.id}/${provider.offeringId} credential; discovered ${discoveredIds.length}; selected ${selectedIds.join(', ')}${proxy ? '; proxy used' : ''}`,
  );

  await projectModelsAndChat(gatewayKey, selectedIds);
  await verifyTaskApproval(gatewayKey);
  writeEvidence();
}

/**
 * The owner's own interface key as a request credential.
 *
 * Xpod keys are Account client credentials now: the runtime authenticates the
 * `sk-base64(client_id:client_secret)` wrapper against the Account that issued it, and no Gateway
 * key is registered in the Pod. A DPoP-bound session token cannot be replayed by the API, which is
 * why the host attaches that wrapper instead - and why this caller does too.
 */
export function createOwnerCredentialFetch(
  account: { clientId: string; clientSecret: string },
  transport: typeof fetch = fetch,
): typeof fetch {
  const wrapper = `sk-${Buffer.from(`${account.clientId}:${account.clientSecret}`, 'utf8').toString('base64')}`;
  return (input, init) => {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    headers.set('authorization', `Bearer ${wrapper}`);
    // A Request body's encoded length can change when it is replayed with a new init object.
    headers.delete('content-length');
    // A stale DPoP proof/header belongs to the session token being replaced here; sending it
    // alongside the `sk-` wrapper would make the Pod evaluate a proof for a different token.
    headers.delete('dpop');
    // The transport keeps canonical Pod/API URLs routed to this runtime; a bare `fetch` would
    // send them to the node's public entry, which a managed local node need not serve.
    return transport(input, { ...init, headers });
  };
}

/**
 * Wait until the issuer accepts a freshly created credential.
 *
 * The account service answers with the credential before every reader is guaranteed to see it, and
 * Xpod validates the wrapper the moment it is registered. Prove the exchange first so a failure
 * here is reported as what it is instead of surfacing as a registration error.
 */
async function waitForCredentialExchange(
  credential: { id: string; secret: string },
  webId: string,
  issuer: string,
  deadlineMs = 15_000,
): Promise<boolean> {
  const startedAt = Date.now();
  let lastError = 'unknown';
  while (Date.now() - startedAt < deadlineMs) {
    try {
      await loginWithClientCredentials({
        clientId: credential.id,
        clientSecret: credential.secret,
        webId,
        podUrl: '',
        // The credential belongs to the account host that issued it: Cloud in local+Cloud mode, the
        // runtime's own IdP in standalone.
        issuer,
      });
      return true;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      await new Promise((resolve) => setTimeout(resolve, 1_500));
    }
  }
  log('gatewayAuth', { phase: 'credential-not-exchangeable', detail: redact(lastError) });
  return false;
}

async function verifyGatewayKeyLifecycle(
  account: Omit<Parameters<typeof createCloudClientCredentials>[0], 'name'>,
): Promise<{
  gatewayKey: string;
  initialModelIds: string[];
}> {
  report.stage = 'gatewayAuth';
  let phase = 'unauthenticated rejection';
  try {
    const unauthenticated = await fetch(new URL('v1/models', BASE_URL));
    await unauthenticated.arrayBuffer();
    if (unauthenticated.status !== 401) {
      throw new Error(`Unauthenticated /v1/models expected 401, got ${unauthenticated.status}`);
    }
    phase = 'create Account client credential';
    // The Account owns issuance: Xpod keys are Account client credentials, so
    // there is no Gateway key route and no Pod registration to create here.
    // Keep this credential separate from the Solid management session so
    // revocation does not prevent subsequent Pod companion cleanup.
    let credentials = await createCloudClientCredentials({
      ...account, name: `accept-key-${ACCEPT_ID}`,
    });
    phase = 'confirm the new Account client credential is exchangeable';
    if (!(await waitForCredentialExchange(credentials, account.webId, account.baseUrl))) {
      // The account service answered a create before its own readers saw the credential; ask once for
      // a replacement instead of reporting an authentication failure for a credential the issuer has
      // not published yet.
      credentials = await createCloudClientCredentials({
        ...account, name: `accept-key-${ACCEPT_ID}-again`,
      });
      if (!(await waitForCredentialExchange(credentials, account.webId, account.baseUrl))) {
        throw new Error('The account issuer never accepted the freshly created CSS credential');
      }
    }
    const gatewayKey = `sk-${Buffer.from(`${credentials.id}:${credentials.secret}`, 'utf8').toString('base64')}`;
    gatewayKeyCleanup = {
      plaintext: gatewayKey, credentialResource: credentials.resource,
      clientId: credentials.id, webId: account.webId, accountAuthorization: account.authorization,
    };
    phase = 'Account metadata excludes secrets';
    // The Account collection is the only key index now. Inspect the wire form as
    // well: it is a label-to-resource map and must never carry the secret or the
    // derived wrapper.
    const collectionUrl = requiredAccountControl(
      account.controls.account?.clientCredentials, account.baseUrl, 'controls.account.clientCredentials',
    );
    const collectionResponse = await fetch(collectionUrl, {
      headers: accountTokenHeaders(account.authorization), credentials: 'include',
    });
    const collection = await readJson(collectionResponse, 'GET Account client-credentials collection') as {
      clientCredentials?: Record<string, unknown>;
    };
    const entries = collection.clientCredentials ?? {};
    if (!(credentials.id in entries)) {
      throw new Error('The Account collection does not list the created client credential');
    }
    const serializedCollection = JSON.stringify(collection, (name, value: unknown) => {
      if (/^(?:key|plaintext|apiKey|secret|client_secret|clientSecret|encryptedSecret|secretPayload|access_token|refresh_token)$/iu.test(name)) {
        throw new Error('Account client-credential metadata exposes a secret field');
      }
      return value;
    });
    if (serializedCollection.includes(gatewayKey) || serializedCollection.includes(credentials.secret)) {
      throw new Error('Account client-credential metadata exposes credential secret material');
    }
    const headers = { Authorization: `Bearer ${gatewayKey}`, Accept: 'application/json' };
    const modelUrl = new URL('v1/models', BASE_URL);
    phase = 'active client-credential wrapper authentication';
    await readJson(await fetch(modelUrl, { headers }), 'GET /v1/models with active client-credential wrapper');
    phase = 'active client-credential wrapper model access';
    const modelsPayload = await readJson(await fetch(modelUrl, { headers }), 'GET /v1/models with active client-credential wrapper') as {
      data?: Array<{ id?: string }>;
    };
    const initialModelIds = (modelsPayload.data ?? []).flatMap((model) => model.id ? [model.id] : []);
    layer('gatewayAuth', true, `Account client credential created and wrapped once; Account metadata lists it without secrets; unauthenticated calls rejected; ${initialModelIds.length} model(s), not Chat proof; revocation is verified during cleanup`);
    return { gatewayKey, initialModelIds };
  } catch (error) {
    fail('gatewayAuth', `${phase}: ${error instanceof Error ? redact(error.message) : 'Unknown Xpod key error'}`);
  }
}

async function projectModelsAndChat(gatewayKey: string, selectedIds: string[], requiredModel?: string): Promise<void> {
  report.stage = 'models';
  const modelsAfter = await fetch(new URL('v1/models', BASE_URL), {
    headers: { Authorization: `Bearer ${gatewayKey}`, Accept: 'application/json' },
  });
  const modelsAfterPayload = await readJson(modelsAfter, 'GET /v1/models after key') as { data?: Array<{ id?: string }> };
  const projected = (modelsAfterPayload.data ?? []).flatMap((model) => model.id ? [model.id] : []);
  if (projected.length === 0) {
    fail('models', 'data: [] after writing provider credential — Chat not proven');
  }
  layer('models', true, `HTTP ${modelsAfter.status}; ${projected.length} model(s): ${projected.join(', ')}`);
  if (requiredModel && !projected.includes(requiredModel)) {
    fail('models', `Required model ${requiredModel} is absent from the actual /v1/models projection`);
  }

  const chatModel = requiredModel ?? selectedIds.find((id) => projected.includes(id)) ?? projected[0];
  report.stage = 'chat';
  await chatOnce(gatewayKey, chatModel);
}

async function chatOnce(gatewayKey: string, chatModel: string): Promise<void> {
  report.chatModel = chatModel;
  const conversationId = randomUUID();
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  const chatResponse = await fetch(new URL('v1/chat/completions', BASE_URL), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${gatewayKey}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'x-opencode-session': conversationId,
      'User-Agent': `Xpod/${version}`,
    },
    body: JSON.stringify({
      model: chatModel,
      messages: [{ role: 'user', content: 'Reply with exactly: XPOD_OK' }],
      max_tokens: CHAT_ACCEPTANCE_MAX_OUTPUT_TOKENS,
      temperature: 0,
    }),
  });
  report.chatStatus = chatResponse.status;
  // A non-200 is already a fixed fact here. Record the fixed reason BEFORE reading
  // the body because readJson throws on a non-2xx response; the reason is a closed
  // enum literal, never parsed text.
  if (chatResponse.status !== 200) report.chatReason = 'http-error';
  const chatPayload = await readJson(chatResponse, 'POST /v1/chat/completions') as {
    choices?: Array<{ message?: { content?: unknown } }>;
    error?: { message?: string; code?: string };
  };
  if (chatPayload.error) {
    report.chatReason = 'upstream-error';
    fail('chat', `Chat error ${chatPayload.error.code ?? ''}: ${redact(chatPayload.error.message ?? 'unknown')}`);
  }
  const content = chatPayload.choices?.[0]?.message?.content;
  const text = typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((part) => (typeof part === 'object' && part && 'text' in part ? String(part.text) : '')).join('')
      : '';
  if (chatResponse.status !== 200 || !chatCompletionBodyMatches(chatPayload, 'XPOD_OK')) {
    // Only a genuine 200 whose body lacks the exact marker is a completion
    // mismatch; a non-200 already carries the fixed http-error reason.
    if (chatResponse.status === 200) report.chatReason = 'completion-mismatch';
    const observed = text.trim().slice(0, 160);
    const payloadShape = redact(JSON.stringify(chatPayload).slice(0, 500));
    fail('chat', `Chat HTTP ${chatResponse.status} did not return the exact acceptance marker${observed ? `; observed=${redact(observed)}` : '; observed=<empty>'}; payload=${payloadShape}`);
  }
  layer('chat', true, `HTTP ${chatResponse.status} model=${chatModel} contentChars=${text.trim().length}`);
  report.stage = 'after-layers';
}

// Imports expose protocol probes without executing the live canary.
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main()
    .catch((error) => {
      const message = error instanceof Error ? redact(error.message) : 'unknown error';
      log('fatal', { message });
      // A throw that bypassed `fail()` still happened inside the phase recorded
      // in `report.stage`; serialize that explicit phase. Successful layers keep
      // their own ok:true and are never rewritten, and no completion is invented.
      report.failedStage ??= report.stage;
      writeEvidence();
      process.exitCode = 1;
    })
    .finally(deleteAcceptanceGatewayKey);
}
