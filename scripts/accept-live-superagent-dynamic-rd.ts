#!/usr/bin/env bun
/**
 * Real end-to-end live acceptance for Xpod SuperAgent dynamic R&D orchestration.
 *
 * Zero Mock LLM, Zero Mock Pod:
 * Validates the real user scenario:
 * "SuperAgent manages R&D progress while the user continuously adds new requirements
 *  or corrects/supersedes old requirements — SuperAgent keeps module boundaries clean,
 *  stays coherent, and never harms unrelated modules."
 *
 * 4-beat live progression against real Xpod local stack + real OpenCode Go `kimi-k3`:
 * - T0: Initial requirements (2 parallel modules A: modules/auth.json + B: modules/billing.md)
 * - T1: Mid-flight addition (module C: modules/notify.md), verifying `list_tasks` & zero impact on A/B
 * - T2: Mid-flight correction (supersede A -> A-v2: modules/auth.md), verifying Pod `superseded: true`,
 *       `supersededByTaskId === A-v2`, and 100% untouched B & C
 * - T3: Final global progress ledger audit & acceptance Report (`list_tasks` + `submit_review_report`)
 *
 * Security rules:
 * - Silently reads `/Users/gbb/.config/opencode-go/a.key` (fallback `b.key`).
 * - NEVER prints, truncates, echoes, or logs any secret, API key, clientSecret, or Authorization header.
 * - NEVER touches port 3000, user's running desktop Xpod, user's main Pod, or `~/.config/xpod/api.key`.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { drizzle, type PodColumn } from '@undefineds.co/drizzle-solid';
import {
  aiModelResource,
  aiProviderResource,
  credentialResource,
  evidenceResource,
  reportResource,
  runResource,
  RunStepType,
  taskResource,
  toAIModelClassUri,
} from '@undefineds.co/models';
import { doOwnedPathsOverlap, sameTaskRefId } from '../src/api/runs/SuperAgentTools';
import { XpodTestStack } from '../tests/helpers/XpodTestStack';
import { createFakeQleverRuntimeCommand } from '../tests/helpers/qleverRuntime';
import { loginWithClientCredentials, setupAccount } from '../tests/integration/helpers/solidAccount';

const OPENCODE_BASE_URL = 'https://opencode.ai/zen/go/v1';
const USER_AGENT = 'Xpod-SuperAgent-DynamicRD-E2E/0.1';
const CREDENTIAL_KEY = 'custom-opencode-go';
const PROVIDER_LABEL = 'OpenCode Go';
const OFFERING_ID = 'openai-compatible';
const PREFERRED_MODELS = ['deepseek-v4.1-flash', 'kimi-k3', 'kimi-k2.5', 'deepseek-v3.2'];

function parseRequestedModel(): string | undefined {
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith('--model=')) {
      const value = arg.slice('--model='.length).trim();
      if (value) return value;
    }
  }
  const envModel = process.env.XPOD_DYNAMIC_RD_MODEL?.trim();
  return envModel && envModel.length > 0 ? envModel : undefined;
}

const ACCEPTANCE_ROOT = path.resolve('.test-data', 'live-superagent-dynamic-rd');
const RUNTIME_ROOT = path.join(ACCEPTANCE_ROOT, 'runtime');
const DATA_ROOT = path.join(ACCEPTANCE_ROOT, 'data');
const WORKSPACE_ROOT = path.join(ACCEPTANCE_ROOT, 'workspace');
const MODULES_ROOT = path.join(WORKSPACE_ROOT, 'modules');

const TEST_SECRET_CELL_KEY_ID = 'live-superagent-dynamic-rd';
const TEST_SECRET_CELL_KEY = Buffer.alloc(32, 9).toString('base64');

const BEAT_TIMEOUT_MS = Number(process.env.XPOD_DYNAMIC_RD_BEAT_TIMEOUT_MS ?? 420_000);
const POLL_INTERVAL_MS = 3_000;
const QUIET_CONFIRM_MS = 2_000;

interface DiscoveredModel {
  id: string;
  displayName?: string;
}

interface ApiTaskSummary {
  id: string;
  title?: string;
  status: string;
  assignedTo?: string;
  agentId?: string;
  agentRole?: string;
  createdAt?: number;
  updatedAt?: number;
}

interface RunSummary {
  id: string;
  thread: string;
  status: string;
  error?: string;
  createdAt?: number;
  completedAt?: number;
}

interface RunStepSummary {
  id: string;
  type: string;
  message?: string;
  createdAt?: number;
}

interface PodTaskSnapshot {
  id: string;
  title?: string;
  status: string;
  agentId?: string;
  agentRole?: string;
  parentTaskId?: string;
  ownedPaths: string[];
  dependsOnTaskIds: string[];
  superseded: boolean;
  supersededByTaskId?: string;
  supersedesTaskId?: string;
  cancelledReason?: string;
  reverseWake?: Record<string, unknown>;
  rawMetadata: Record<string, unknown>;
  runs: RunSummary[];
}

interface LedgerState {
  apiTasks: ApiTaskSummary[];
  podTasks: PodTaskSnapshot[];
  evidences: Array<Record<string, any>>;
  reports: Array<Record<string, any>>;
}

const capturedLogLines: string[] = [];

function logStep(step: string, details: Record<string, unknown>): void {
  const line = JSON.stringify({ ts: new Date().toISOString(), step, ...details });
  capturedLogLines.push(line);
  console.log(line);
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`ASSERTION FAILED: ${message}`);
  }
}

function sha256(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

function readOpenCodeKey(which: 'a' | 'b'): string | undefined {
  const keyPath = path.join(os.homedir(), '.config', 'opencode-go', `${which}.key`);
  if (!fs.existsSync(keyPath)) return undefined;
  const raw = fs.readFileSync(keyPath, 'utf8').trim();
  return raw.length > 0 ? raw : undefined;
}

async function probeOpenCodeModels(apiKey: string): Promise<{
  ok: boolean;
  status: number;
  models: DiscoveredModel[];
  errorCode?: string;
}> {
  const res = await fetch(`${OPENCODE_BASE_URL}/models`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'User-Agent': USER_AGENT,
      Accept: 'application/json',
    },
  });
  const text = await res.text();
  if (!res.ok) {
    let errorCode = `http_${res.status}`;
    try {
      const parsed = JSON.parse(text) as { error?: { code?: string; type?: string } };
      errorCode = parsed.error?.code || parsed.error?.type || errorCode;
    } catch {
      // Never echo raw upstream body
    }
    return { ok: false, status: res.status, models: [], errorCode };
  }
  const parsed = JSON.parse(text) as {
    data?: Array<{ id?: string; name?: string; display_name?: string }>;
  };
  const models: DiscoveredModel[] = (parsed.data ?? [])
    .filter((item): item is { id: string; name?: string; display_name?: string } =>
      typeof item?.id === 'string' && item.id.trim().length > 0,
    )
    .map((item) => ({
      id: item.id.trim(),
      displayName: (item.display_name || item.name || item.id).trim(),
    }));
  return { ok: models.length > 0, status: res.status, models };
}

function selectTargetModel(models: DiscoveredModel[]): string {
  const ids = new Set(models.map((m) => m.id));
  const requested = parseRequestedModel();
  if (requested) {
    assert(ids.has(requested), `Requested model "${requested}" not found in discovered models: ${JSON.stringify([...ids])}`);
    return requested;
  }
  for (const preferred of PREFERRED_MODELS) {
    if (ids.has(preferred)) {
      return preferred;
    }
  }
  const deepseekMatch = models.find((m) => m.id.toLowerCase().includes('deepseek'));
  if (deepseekMatch) return deepseekMatch.id;
  const kimiMatch = models.find((m) => m.id.toLowerCase().includes('kimi'));
  if (kimiMatch) return kimiMatch.id;
  return models[0]!.id;
}

function buildPlaintextEnvelope(input: {
  webId: string;
  credentialIri: string;
  apiKey: string;
}): string {
  const secretJson = JSON.stringify({ type: 'apiKey', apiKey: input.apiKey });
  return JSON.stringify({
    algorithm: 'PLAINTEXT',
    encoding: 'base64',
    ciphertext: Buffer.from(secretJson, 'utf8').toString('base64'),
    webId: input.webId,
    credentialIri: input.credentialIri,
    provider: 'custom',
  });
}

async function persistResourceUriArrays(
  authedFetch: typeof fetch,
  podUrl: string,
  resource: typeof aiProviderResource | typeof aiModelResource,
  resourceId: string,
  fields: Array<{ column: PodColumn; values: string[] }>,
): Promise<void> {
  if (fields.length === 0) return;
  const subject = /^https?:\/\//u.test(resourceId)
    ? resourceId
    : resource.buildIri(podUrl, { id: resourceId } as never);
  const iriTerm = (value: string) => {
    if (!/^[a-z][a-z0-9+.-]*:/iu.test(value) || /[\s<>"{}|^`\\]/u.test(value)) {
      throw new Error('uri_array_invalid_iri');
    }
    return `<${value}>`;
  };
  const operations = fields.flatMap(({ column, values }) => {
    const predicate = column.options.predicate;
    if (!column.options.isArray || column.options.baseType !== 'uri' || !predicate) {
      throw new Error('uri_array_column_required');
    }
    const relation = `${iriTerm(subject)} ${iriTerm(predicate)}`;
    const triples = [...new Set(values)].map((value) => `${relation} ${iriTerm(value)} .`).join('\n');
    return [
      `DELETE WHERE { ${relation} ?previous . }`,
      ...(triples ? [`INSERT DATA { ${triples} }`] : []),
    ];
  });
  const docUrl = subject.split('#', 1)[0]!;
  const res = await authedFetch(docUrl, {
    method: 'PATCH',
    headers: { 'content-type': 'application/sparql-update' },
    body: operations.join(';\n'),
  });
  if (!res.ok) {
    throw new Error(`SPARQL PATCH ${docUrl} failed: HTTP ${res.status}`);
  }
}

async function readJsonSafe(res: Response, label: string): Promise<any> {
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`${label} failed with HTTP ${res.status}: ${text.slice(0, 400)}`);
  }
  return text ? JSON.parse(text) : {};
}

function normalizeStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map((v) => v.trim());
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    return [value.trim()];
  }
  return [];
}

function parseMetadata(value: unknown): Record<string, unknown> {
  if (!value) return {};
  if (typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  return {};
}

function extractLocalTaskFragment(taskId: string): string {
  const hashIdx = taskId.lastIndexOf('#');
  return hashIdx >= 0 ? taskId.slice(hashIdx + 1) : taskId;
}

function isTerminalRun(status: string): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

function isTerminalTask(status: string): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

function hasOwnedPath(task: PodTaskSnapshot, expectedPath: string): boolean {
  return task.ownedPaths.some((entry) => entry.replace(/^\/+|\/+$/gu, '') === expectedPath);
}

function collectFilesRecursively(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFilesRecursively(full));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

async function main(): Promise<void> {
  const startedAt = Date.now();

  // 0. Silently discover a working OpenCode Go key before booting stack
  let chosenKeyName: 'a' | 'b' | undefined;
  let chosenApiKey: string | undefined;
  let discoveredModels: DiscoveredModel[] = [];
  const probeSummary: Array<{ keyFile: string; status: number; ok: boolean; modelCount: number; errorCode?: string }> = [];

  for (const which of ['a', 'b'] as const) {
    const candidateKey = readOpenCodeKey(which);
    if (!candidateKey) {
      probeSummary.push({ keyFile: `${which}.key`, status: 0, ok: false, modelCount: 0, errorCode: 'file_missing_or_empty' });
      continue;
    }
    const result = await probeOpenCodeModels(candidateKey);
    probeSummary.push({
      keyFile: `${which}.key`,
      status: result.status,
      ok: result.ok,
      modelCount: result.models.length,
      ...(result.errorCode ? { errorCode: result.errorCode } : {}),
    });
    if (result.ok) {
      chosenKeyName = which;
      chosenApiKey = candidateKey;
      discoveredModels = result.models;
      break;
    }
  }

  assert(
    chosenKeyName && chosenApiKey && discoveredModels.length > 0,
    `No working OpenCode Go key found: ${JSON.stringify(probeSummary)}`,
  );

  const targetModel = selectTargetModel(discoveredModels);
  const orderedModels = [
    ...discoveredModels.filter((m) => m.id === targetModel),
    ...discoveredModels.filter((m) => m.id !== targetModel),
  ];

  logStep('opencode_probe', {
    keyFileUsed: `${chosenKeyName}.key`,
    modelCount: discoveredModels.length,
    models: orderedModels.map((m) => m.id),
    selectedModel: targetModel,
  });

  // Clean and prepare isolated acceptance root & workspace
  fs.rmSync(ACCEPTANCE_ROOT, { recursive: true, force: true });
  fs.mkdirSync(MODULES_ROOT, { recursive: true });

  const projectMdPath = path.join(WORKSPACE_ROOT, 'PROJECT.md');
  const authJsonPath = path.join(MODULES_ROOT, 'auth.json');
  const authMdPath = path.join(MODULES_ROOT, 'auth.md');
  const billingMdPath = path.join(MODULES_ROOT, 'billing.md');
  const notifyMdPath = path.join(MODULES_ROOT, 'notify.md');

  fs.writeFileSync(
    projectMdPath,
    [
      '# Dynamic R&D Project',
      '',
      '## Directory Convention',
      'All module deliverables live under `modules/`:',
      '- Auth module: `modules/auth.*`',
      '- Billing module: `modules/billing.*`',
      '- Notification module: `modules/notify.*`',
      '',
      'Each worker must only edit files inside its assigned `ownedPaths`.',
      '',
    ].join('\n'),
    'utf8',
  );

  const stack = new XpodTestStack();
  const qleverRuntimeFixture = createFakeQleverRuntimeCommand();

  try {
    // 1. Boot real isolated Xpod local stack on random port (strict auth enabled)
    await stack.start('local', {
      transport: 'port',
      open: false,
      apiOpen: false,
      envFile: undefined,
      runtimeRoot: RUNTIME_ROOT,
      rootFilePath: DATA_ROOT,
      logLevel: 'warn',
      env: {
        XPOD_SECRET_CELL_KEY_ID: TEST_SECRET_CELL_KEY_ID,
        XPOD_SECRET_CELL_KEY: TEST_SECRET_CELL_KEY,
        XPOD_QLEVER_LOCAL_RUNTIME_COMMAND: qleverRuntimeFixture.command,
      },
    });
    const baseUrl = stack.baseUrl.replace(/\/+$/u, '');
    assert(!baseUrl.includes(':3000'), `Safety check failed: stack must not bind port 3000 (got ${baseUrl})`);
    logStep('stack_started', { baseUrl, gatewayPort: stack.port, apiPort: stack.apiPort });

    // 2. Register isolated test account + Pod + client credentials + TaskCredential
    const account = await setupAccount(baseUrl, 'superagent-dynamic-rd');
    assert(account, 'Failed to create isolated test account and Pod');
    let session = await loginWithClientCredentials(account);
    let sessionIssuedAt = Date.now();
    const SESSION_REFRESH_INTERVAL_MS = 7 * 60 * 1000;
    const ensureFreshSession = async (force = false): Promise<typeof session> => {
      if (force || Date.now() - sessionIssuedAt >= SESSION_REFRESH_INTERVAL_MS) {
        session = await loginWithClientCredentials(account);
        sessionIssuedAt = Date.now();
      }
      return session;
    };
    const podFetch: typeof fetch = async (input, init) => {
      const current = await ensureFreshSession(false);
      const res = await current.fetch(input, init);
      if (res.status === 401) {
        const refreshed = await ensureFreshSession(true);
        return refreshed.fetch(input, init);
      }
      return res;
    };
    const skApiKey = `sk-${Buffer.from(`${account.clientId}:${account.clientSecret}`, 'utf8').toString('base64')}`;

    logStep('account_ready', {
      webId: account.webId,
      podUrl: account.podUrl,
      issuer: account.issuer,
    });

    const grantRes = await session.fetch(`${baseUrl}/api/ai/task-credentials`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ apiKey: skApiKey }),
    });
    const grantText = await grantRes.text();
    assert(grantRes.status === 201, `POST /api/ai/task-credentials expected 201, got ${grantRes.status}: ${grantText}`);
    const grantBody = JSON.parse(grantText) as { credential: { credentialRef: string; status: string } };
    const credentialRef = grantBody.credential?.credentialRef;
    assert(typeof credentialRef === 'string' && credentialRef.startsWith('taskcred_'), `Unexpected credentialRef: ${credentialRef}`);

    const activateRes = await session.fetch(
      `${baseUrl}/api/ai/task-credentials/${encodeURIComponent(credentialRef)}/activate`,
      { method: 'POST', headers: { Accept: 'application/json' } },
    );
    const activateText = await activateRes.text();
    assert(activateRes.status === 200, `Activate task credential failed: HTTP ${activateRes.status}: ${activateText}`);
    const activatedBody = JSON.parse(activateText) as { credential: { credentialRef: string; status: string } };
    assert(activatedBody.credential?.status === 'active', `TaskCredential not active: ${activatedBody.credential?.status}`);

    logStep('task_credential_ready', {
      credentialRef,
      status: activatedBody.credential.status,
    });

    // 3. Persist real OpenCode Go AI Connection into test Pod via drizzle-solid
    const settingsSparqlEndpoint = new URL('settings/-/sparql', account.podUrl).toString();
    credentialResource.setSparqlEndpoint(settingsSparqlEndpoint);
    aiProviderResource.setSparqlEndpoint(settingsSparqlEndpoint);
    aiModelResource.setSparqlEndpoint(settingsSparqlEndpoint);

    const db = drizzle(
      {
        fetch: podFetch,
        info: { isLoggedIn: true, webId: account.webId, podUrl: account.podUrl, sessionId: 'live-superagent-dynamic-rd' },
      } as any,
      {
        schema: {
          credential: credentialResource,
          aiProvider: aiProviderResource,
          aiModel: aiModelResource,
          task: taskResource,
          run: runResource,
          evidence: evidenceResource,
          report: reportResource,
        },
        podUrl: account.podUrl,
      },
    );
    await db.connect();
    await db.init(credentialResource, aiProviderResource, aiModelResource);

    const credId = credentialResource.buildId({ id: CREDENTIAL_KEY });
    const credIri = credentialResource.buildIri(account.podUrl, { id: credId });
    const providerId = aiProviderResource.buildId({
      id: `custom-instance-${encodeURIComponent(credId)}.ttl#this`,
    });
    const providerDoc = providerId.split('#', 1)[0]!;

    await db.insert(credentialResource).values({
      id: credId,
      provider: providerId,
      service: 'ai',
      authMode: 'apiKey',
      offeringId: OFFERING_ID,
      status: 'active',
      accountLabel: PROVIDER_LABEL,
      label: PROVIDER_LABEL,
      baseUrl: OPENCODE_BASE_URL,
      keyVersion: '1',
      reauthRequired: false,
      failCount: 0,
      lastFailureCode: null,
      lastFailureAt: null,
      rateLimitResetAt: null,
      encryptedSecret: buildPlaintextEnvelope({
        webId: account.webId,
        credentialIri: credIri,
        apiKey: chosenApiKey,
      }),
      encryptionAlgorithm: 'PLAINTEXT',
      metadata: {
        offeringId: OFFERING_ID,
        baseUrl: OPENCODE_BASE_URL,
        compatibility: 'openai',
        priority: 100,
        enabled: true,
        health: 'healthy',
      },
    } as never).execute();

    const defaultModelResId = `${providerDoc}#${encodeURIComponent(targetModel)}`;
    const defaultModelIri = aiModelResource.buildIri(account.podUrl, { id: defaultModelResId });

    await db.insert(aiProviderResource).values({
      id: providerId,
      displayName: PROVIDER_LABEL,
      defaultModel: defaultModelIri,
    } as never).execute();

    const chatClassUri = toAIModelClassUri('chat');
    const selectedModelIris: string[] = [];

    for (const model of orderedModels) {
      const modelResId = `${providerDoc}#${encodeURIComponent(model.id)}`;
      const modelIri = aiModelResource.buildIri(account.podUrl, { id: modelResId });
      selectedModelIris.push(modelIri);

      const scalarPatch = {
        displayName: model.displayName ?? model.id,
        isProvidedBy: providerId,
        status: 'active',
      };
      const plan = db.insert(aiModelResource).values({ id: modelResId, ...scalarPatch } as never).toIR();
      for (const row of plan.rows) {
        delete (row as Record<string, unknown>).rdfType;
        delete (row as Record<string, unknown>).capabilities;
      }
      await (db as any).session.execute({
        type: 'insert',
        table: aiModelResource,
        values: plan.rows[0],
        plan,
      });

      const rdfTypes = [aiModelResource.getType(), ...(chatClassUri ? [chatClassUri] : [])];
      await persistResourceUriArrays(session.fetch, account.podUrl, aiModelResource, modelResId, [
        { column: aiModelResource.columns.rdfType, values: rdfTypes },
      ]);
    }

    await persistResourceUriArrays(session.fetch, account.podUrl, aiProviderResource, providerId, [
      { column: aiProviderResource.columns.hasModel, values: selectedModelIris },
    ]);

    logStep('ai_connection_persisted', {
      credentialId: credId,
      providerId,
      modelCount: orderedModels.length,
      targetModel,
    });

    // 4. Verify all 4 AGENTS.md AI layers
    const probeRdfUrl = new URL('live-probe.ttl', account.podUrl).toString();
    const probeRdfPut = await session.fetch(probeRdfUrl, {
      method: 'PUT',
      headers: { 'Content-Type': 'text/turtle' },
      body: `@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .\n<#probe> rdfs:label "XPOD_DYNAMIC_RD_RDF_OK" .\n`,
    });
    assert(
      probeRdfPut.status === 201 || probeRdfPut.status === 200 || probeRdfPut.status === 205,
      `Layer 1 Pod RDF PUT failed: HTTP ${probeRdfPut.status}`,
    );
    const probeRdfGet = await session.fetch(probeRdfUrl, {
      method: 'GET',
      headers: { Accept: 'text/turtle' },
    });
    assert(probeRdfGet.status === 200, `Layer 1 Pod RDF GET failed: HTTP ${probeRdfGet.status}`);
    const probeRdfText = await probeRdfGet.text();
    assert(probeRdfText.includes('XPOD_DYNAMIC_RD_RDF_OK'), 'Layer 1 Pod RDF GET missing marker');

    const apiHeaders = (extra: Record<string, string> = {}): Record<string, string> => ({
      Authorization: `Bearer ${skApiKey}`,
      Accept: 'application/json',
      ...extra,
    });

    const skModelsRes = await fetch(`${baseUrl}/v1/models`, {
      method: 'GET',
      headers: apiHeaders(),
    });
    const skModelsBody = await readJsonSafe(skModelsRes, 'GET /v1/models') as {
      data?: Array<{ id?: string }>;
    };
    const gatewayModelIds = (skModelsBody.data ?? []).map((m) => m.id).filter((id): id is string => Boolean(id));
    assert(gatewayModelIds.includes(targetModel), `Layer 3 /v1/models missing ${targetModel}`);

    const chatRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${skApiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
        'x-opencode-session': `dynamic-rd-probe-${Date.now().toString(36)}`,
      },
      body: JSON.stringify({
        model: targetModel,
        stream: false,
        max_tokens: 512,
        messages: [
          { role: 'user', content: 'Reply with exact token DYNAMIC_RD_PROBE_OK and nothing else.' },
        ],
      }),
    });
    const chatBody = await readJsonSafe(chatRes, 'POST /v1/chat/completions') as {
      model?: string;
      choices?: Array<{ finish_reason?: string; message?: { content?: string } }>;
    };
    const probeContent = String(chatBody.choices?.[0]?.message?.content ?? '').trim();
    assert(chatBody.choices?.[0]?.finish_reason === 'stop', 'Layer 4 finish_reason !== stop');
    assert(probeContent.includes('DYNAMIC_RD_PROBE_OK'), `Layer 4 content mismatch: ${probeContent}`);

    logStep('ai_layers_verified', {
      layer1PodRdf: true,
      layer2GatewayAuth: true,
      layer3ModelsCount: gatewayModelIds.length,
      layer4ChatModel: chatBody.model ?? targetModel,
      layer4ChatVerified: true,
    });

    // 5. Write /agents/superagent/AGENTS.md and /agents/superagent/.meta into test Pod
    const agentsMdUrl = new URL('agents/superagent/AGENTS.md', account.podUrl).toString();
    const agentsMetaUrl = new URL('agents/superagent/.meta', account.podUrl).toString();

    const superAgentInstructions = [
      '# SuperAgent — R&D Director',
      '',
      'You are Xpod native SuperAgent operating in strict read-only `plan` mode.',
      'You NEVER edit files directly. Your orchestration tools are:',
      '- `list_tasks`: inspect current R&D progress ledger (status, ownedPaths, supersedesTaskId, supersededByTaskId, evidenceCount, reportCount)',
      '- `dispatch_worker_task`: spawn an isolated worker with explicit disjoint `ownedPaths` and optional `supersedesTaskId` / `dependsOnTaskIds`',
      '- `cancel_task_run`: cancel an obsolete worker task and mark it superseded',
      '- `get_task_run_result`: inspect worker run summary & Pod Evidence IDs',
      '- `submit_review_report`: persist a verified Review Report into Pod',
      '',
      '## Mandatory R&D Collaboration Rules',
      '1. **Always Audit First**: Before dispatching any new or revised worker, ALWAYS call `list_tasks` first so you know every existing task ID, status, `ownedPaths`, `dependsOnTaskIds`, and `supersededByTaskId`.',
      '2. **Mid-Flight Requirement Triage**: Whenever the user adds or changes requirements mid-flight, ALWAYS evaluate based on `list_tasks` before dispatching:',
      '   - **Independent Parallel Dispatch**: If the new requirement is an independent module with disjoint `ownedPaths` and no dependency on in-flight work, dispatch a new worker in parallel and NEVER touch unrelated existing modules.',
      '   - **Dependency-Scheduled Dispatch**: If the new requirement builds on an existing module or task, specify `dependsOnTaskIds` so it runs only after prerequisites complete.',
      '   - **Merge / Prioritize Blocker / Supersede**: If the user corrects an existing module, changes its spec/format, or hits a blocker on an active path, resolve or supersede the exact old worker task (using `supersedesTaskId` / `cancel_task_run`) rather than creating conflicting overlapping writes.',
      '3. **Strict Disjoint `ownedPaths`**: Every `dispatch_worker_task` call MUST set explicit, non-overlapping `ownedPaths` (e.g. `["modules/auth.json"]`, `["modules/billing.md"]`, `["modules/notify.md"]`, `["modules/auth.md"]`), `model: "' + targetModel + '"`, and `notifyOnFinish: true`.',
      '4. **Incremental Addition Without Collateral Damage**: When the user adds a new independent module, call `list_tasks`, confirm its `ownedPaths` do not overlap existing tasks, dispatch ONLY the new module worker, and NEVER cancel, supersede, or re-run unaffected existing modules.',
      '5. **Safe Requirement Correction / Supersession**: When the user revises or corrects an existing module:',
      '   - Call `list_tasks` to locate the exact old worker `taskId` (where `agentRole === "worker"` and `ownedPaths` matches the old module).',
      '   - Dispatch the replacement worker via `dispatch_worker_task` with `supersedesTaskId: "<exact old worker taskId>"` so the host atomically marks the old worker `superseded: true` and writes `supersededByTaskId` pointing to the new worker task.',
      '   - NEVER cancel or touch unrelated modules.',
      '6. **Worker Completion Review Wake (`Worker agent ... finished task ...`)**:',
      '   - Call `get_task_run_result` for that worker `taskId` (and `runId` if provided).',
      '   - Read the deliverable file(s) with `read` to verify exact content.',
      '   - Call `submit_review_report` with `taskId`, `runId`, `verdict: "approved"`, factual `summary`, exact `evidenceIds` returned by `get_task_run_result` (or prompt), concrete `findings`, and `nextAction: "deliver_to_user"`.',
      '   - Stop immediately after submitting the review report; do NOT dispatch new workers during a review wake.',
      '7. **Final Global Progress Audit**:',
      '   - Call `list_tasks`, read all active deliverables under `modules/`, collect real evidence IDs via `get_task_run_result`, and submit a consolidated `submit_review_report` with `verdict: "approved"`.',
      '8. **Concise Output**: Keep every final assistant reply brief (1-3 short plain lines; no verbose markdown tables) and instruct dispatched workers to keep their final confirmation reply to 1 short line.',
    ].join('\n');

    const putAgentsMd = await session.fetch(agentsMdUrl, {
      method: 'PUT',
      headers: { 'Content-Type': 'text/markdown' },
      body: superAgentInstructions,
    });
    assert(
      putAgentsMd.status === 200 || putAgentsMd.status === 201 || putAgentsMd.status === 205,
      `PUT /agents/superagent/AGENTS.md failed: HTTP ${putAgentsMd.status}`,
    );

    const agentMetaTurtle = `@prefix udfs: <https://undefineds.co/ns#> .
@prefix foaf: <http://xmlns.com/foaf/0.1/> .

<${agentsMetaUrl}#config> a udfs:AgentConfig ;
  foaf:name "SuperAgent" ;
  udfs:runtimeKind "pi" ;
  udfs:agentRole "superagent" ;
  udfs:permissionMode "plan" ;
  udfs:model "${targetModel}" ;
  udfs:enabled "true" .
`;
    let putMeta = await session.fetch(agentsMetaUrl, {
      method: 'PUT',
      headers: { 'Content-Type': 'text/turtle' },
      body: agentMetaTurtle,
    });
    if (putMeta.status === 405 || putMeta.status === 400) {
      putMeta = await session.fetch(agentsMetaUrl, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/sparql-update' },
        body: `PREFIX udfs: <https://undefineds.co/ns#>
PREFIX foaf: <http://xmlns.com/foaf/0.1/>
INSERT DATA {
  <${agentsMetaUrl}#config> a udfs:AgentConfig ;
    foaf:name "SuperAgent" ;
    udfs:runtimeKind "pi" ;
    udfs:agentRole "superagent" ;
    udfs:permissionMode "plan" ;
    udfs:model "${targetModel}" ;
    udfs:enabled "true" .
}`,
      });
    }
    assert(putMeta.status >= 200 && putMeta.status < 300, `Write /agents/superagent/.meta failed: HTTP ${putMeta.status}`);

    logStep('superagent_profile_ready', {
      agentsMdUrl,
      agentsMetaUrl,
      model: targetModel,
      workspaceRoot: WORKSPACE_ROOT,
    });

    // Helper functions for inspecting real Xpod HTTP API + real Pod RDF ledger
    const workspaceUri = pathToFileURL(WORKSPACE_ROOT).href;

    const fetchRunSteps = async (runId: string): Promise<RunStepSummary[]> => {
      try {
        const res = await fetch(`${baseUrl}/api/tasks/steps?id=${encodeURIComponent(runId)}`, {
          headers: apiHeaders(),
        });
        const body = await readJsonSafe(res, `GET /api/tasks/steps?id=${runId}`) as { steps?: RunStepSummary[] };
        return body.steps ?? [];
      } catch {
        return [];
      }
    };

    const getRunTextOutput = async (runId: string): Promise<string> => {
      const steps = await fetchRunSteps(runId);
      return steps
        .filter((s) => s.type === RunStepType.TEXT_DELTA || s.type === 'text_delta' || s.type === 'assistant_message')
        .map((s) => s.message ?? '')
        .join('')
        .trim();
    };

    const readLedgerState = async (includeApiTasks = false): Promise<LedgerState> => {
      let apiTasks: ApiTaskSummary[] = [];
      if (includeApiTasks) {
        const tasksRes = await fetch(`${baseUrl}/api/tasks`, { headers: apiHeaders() });
        const tasksBody = await readJsonSafe(tasksRes, 'GET /api/tasks') as { tasks?: ApiTaskSummary[] };
        apiTasks = tasksBody.tasks ?? [];
      }

      // Invalidate Comunica in-process HTTP cache before reading inline `object('metadata')` columns (F-13)
      try {
        const executor = (db as any)?.getDialect?.()?.getSPARQLExecutor?.();
        if (typeof executor?.invalidateHttpCache === 'function') {
          await executor.invalidateHttpCache();
        }
      } catch {
        // ignore cache invalidation error
      }

      let rawPodTasks: Array<Record<string, any>> = [];
      try {
        const rows = await db.select().from(taskResource).execute();
        rawPodTasks = Array.isArray(rows) ? (rows as Array<Record<string, any>>) : [];
      } catch {
        rawPodTasks = [];
      }

      let rawPodRuns: Array<Record<string, any>> = [];
      try {
        const rows = await db.select().from(runResource).execute();
        rawPodRuns = Array.isArray(rows) ? (rows as Array<Record<string, any>>) : [];
      } catch {
        rawPodRuns = [];
      }

      const normalizeTaskId = (raw: string): string => {
        const marker = '/.data/task/';
        const idx = raw.indexOf(marker);
        return idx >= 0 ? raw.slice(idx + marker.length) : raw;
      };

      const runsByTask = new Map<string, RunSummary[]>();
      for (const r of rawPodRuns) {
        const taskRef = typeof r.task === 'string' ? r.task : '';
        if (!taskRef) continue;
        const key = normalizeTaskId(taskRef);
        const list = runsByTask.get(key) ?? [];
        const rawId = String(r.id ?? r['@id'] ?? '');
        const normalizedRunId = rawId.includes('/.data/')
          ? rawId.slice(rawId.indexOf('/.data/') + '/.data/'.length)
          : rawId;
        list.push({
          id: normalizedRunId,
          thread: typeof r.thread === 'string' ? r.thread : '',
          status: String(r.status ?? 'unknown'),
          error: typeof r.error === 'string' ? r.error : undefined,
        });
        runsByTask.set(key, list);
      }

      let evidences: Array<Record<string, any>> = [];
      try {
        const rows = await db.select().from(evidenceResource).execute();
        evidences = Array.isArray(rows) ? (rows as Array<Record<string, any>>) : [];
      } catch {
        evidences = [];
      }

      let reports: Array<Record<string, any>> = [];
      try {
        const rows = await db.select().from(reportResource).execute();
        reports = Array.isArray(rows) ? (rows as Array<Record<string, any>>) : [];
      } catch {
        reports = [];
      }

      const podTasks: PodTaskSnapshot[] = rawPodTasks.map((row) => {
        const rawId = String(row.id ?? row['@id'] ?? '');
        const id = normalizeTaskId(rawId);
        const meta = parseMetadata(row.metadata);
        const matchingApi = apiTasks.find((t) => sameTaskRefId(t.id, id));
        const runs = runsByTask.get(id) ?? [];
        return {
          id: matchingApi?.id ?? id,
          title: typeof row.title === 'string' ? row.title : matchingApi?.title,
          status: String(row.status ?? matchingApi?.status ?? 'unknown'),
          agentId: typeof meta.agentId === 'string' ? meta.agentId : matchingApi?.agentId,
          agentRole: typeof meta.agentRole === 'string' ? meta.agentRole : matchingApi?.agentRole,
          parentTaskId: typeof meta.parentTaskId === 'string' ? meta.parentTaskId : undefined,
          ownedPaths: normalizeStringArray(meta.ownedPaths),
          dependsOnTaskIds: normalizeStringArray(meta.dependsOnTaskIds),
          superseded: meta.superseded === true,
          supersededByTaskId: typeof meta.supersededByTaskId === 'string' ? meta.supersededByTaskId : undefined,
          supersedesTaskId: typeof meta.supersedesTaskId === 'string' ? meta.supersedesTaskId : undefined,
          cancelledReason: typeof meta.cancelledReason === 'string' ? meta.cancelledReason : undefined,
          reverseWake: meta.reverseWake && typeof meta.reverseWake === 'object'
            ? (meta.reverseWake as Record<string, unknown>)
            : undefined,
          rawMetadata: meta,
          runs,
        };
      });

      return { apiTasks, podTasks, evidences, reports };
    };

    const launchSuperAgentBeat = async (input: {
      beat: string;
      eventName: string;
      title: string;
      prompt: string;
    }): Promise<{ taskId: string; runId: string; startedAt: number }> => {
      const beatStartedAt = Date.now();
      const createRes = await fetch(`${baseUrl}/api/tasks`, {
        method: 'POST',
        headers: apiHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          kind: 'event',
          eventName: input.eventName,
          title: input.title,
          agentId: 'superagent',
          agentRole: 'superagent',
          model: targetModel,
          workspace: workspaceUri,
          prompt: input.prompt,
        }),
      });
      const createdBody = await readJsonSafe(createRes, `${input.beat} POST /api/tasks`) as { task: ApiTaskSummary };
      const taskId = createdBody.task?.id;
      assert(typeof taskId === 'string' && taskId.length > 0, `${input.beat}: POST /api/tasks missing task.id`);

      const runRes = await fetch(`${baseUrl}/api/tasks/run?id=${encodeURIComponent(taskId)}`, {
        method: 'POST',
        headers: apiHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({}),
      });
      const runBody = await readJsonSafe(runRes, `${input.beat} POST /api/tasks/run`) as { task: ApiTaskSummary; run: RunSummary };
      const runId = runBody.run?.id;
      assert(typeof runId === 'string' && runId.length > 0, `${input.beat}: POST /api/tasks/run missing run.id`);

      logStep(`${input.beat}_dispatched`, { taskId, runId, title: input.title });
      return { taskId, runId, startedAt: beatStartedAt };
    };

    const waitForBeatSettled = async (input: {
      beat: string;
      beatTaskId: string;
      predicate: (state: LedgerState) => boolean;
      timeoutMs?: number;
    }): Promise<LedgerState> => {
      const timeout = input.timeoutMs ?? BEAT_TIMEOUT_MS;
      const deadline = Date.now() + timeout;
      let lastSig = '';
      let firstSatisfiedAt: number | undefined;

      while (Date.now() < deadline) {
        const state = await readLedgerState();

        // Fail fast on any failed run with diagnostics
        for (const task of state.podTasks) {
          const failedRun = task.runs.find((r) => r.status === 'failed');
          if (failedRun) {
            const steps = await fetchRunSteps(failedRun.id);
            throw new Error(
              `${input.beat}: Run ${failedRun.id} (task=${task.id}, agentId=${task.agentId ?? 'unknown'}) FAILED: ${failedRun.error ?? 'unknown'}\nSteps: ${JSON.stringify(steps, null, 2)}`,
            );
          }
        }

        const summary = state.podTasks.map((t) => ({
          id: extractLocalTaskFragment(t.id),
          role: t.agentRole,
          agentId: t.agentId,
          status: t.status,
          ownedPaths: t.ownedPaths,
          superseded: t.superseded,
          supersededBy: t.supersededByTaskId ? extractLocalTaskFragment(t.supersededByTaskId) : undefined,
          supersedes: t.supersedesTaskId ? extractLocalTaskFragment(t.supersedesTaskId) : undefined,
          runs: t.runs.map((r) => `${extractLocalTaskFragment(r.id)}=${r.status}`),
        }));

        const sig = JSON.stringify({
          tasks: summary,
          evidences: state.evidences.length,
          reports: state.reports.length,
        });
        if (sig !== lastSig) {
          lastSig = sig;
          firstSatisfiedAt = undefined;
          logStep(`${input.beat}_poll`, {
            elapsedMs: Date.now() - startedAt,
            taskCount: state.podTasks.length,
            tasks: summary,
            evidenceCount: state.evidences.length,
            reportCount: state.reports.length,
            files: {
              authJson: fs.existsSync(authJsonPath),
              authMd: fs.existsSync(authMdPath),
              billingMd: fs.existsSync(billingMdPath),
              notifyMd: fs.existsSync(notifyMdPath),
            },
          });
        }

        const beatTask = state.podTasks.find((t) => sameTaskRefId(t.id, input.beatTaskId));
        const beatRunTerminal = Boolean(
          beatTask && beatTask.runs.length > 0 && beatTask.runs.every((r) => isTerminalRun(r.status)),
        );
        const allRunsTerminal = state.podTasks.every((t) =>
          t.runs.every((r) => isTerminalRun(r.status)),
        );
        const allWorkerAndReviewTasksSettled = state.podTasks
          .filter((t) => t.agentRole === 'worker' || Boolean(t.reverseWake))
          .every((t) => isTerminalTask(t.status) && t.runs.length > 0 && t.runs.every((r) => isTerminalRun(r.status)));

        if (beatRunTerminal && allRunsTerminal && allWorkerAndReviewTasksSettled && input.predicate(state)) {
          if (firstSatisfiedAt === undefined) {
            firstSatisfiedAt = Date.now();
          } else if (Date.now() - firstSatisfiedAt >= QUIET_CONFIRM_MS) {
            return await readLedgerState(true);
          }
        } else {
          firstSatisfiedAt = undefined;
        }

        await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
      }

      const finalState = await readLedgerState();
      throw new Error(
        `${input.beat} timed out after ${timeout}ms. Final tasks: ${JSON.stringify(
          finalState.podTasks.map((t) => ({
            id: t.id,
            role: t.agentRole,
            agentId: t.agentId,
            status: t.status,
            ownedPaths: t.ownedPaths,
            superseded: t.superseded,
            supersededByTaskId: t.supersededByTaskId,
            supersedesTaskId: t.supersedesTaskId,
            runs: t.runs.map((r) => ({ id: r.id, status: r.status, error: r.error })),
          })),
          null,
          2,
        )}`,
      );
    };

    // =========================================================================
    // BEAT T0 — Initial Requirements (2 Parallel Modules A + B)
    // =========================================================================
    const t0Beat = await launchSuperAgentBeat({
      beat: 'T0',
      eventName: 'dynamic.rd.t0',
      title: 'T0: Initial Modules A (auth) & B (billing)',
      prompt: [
        'T0 初始研发需求（请并行拆分 2 个独立 Worker）：',
        '1. 先用 `read` 查看 `PROJECT.md`，并调用 `list_tasks` 盘点当前进度。',
        `2. 调用两次 \`dispatch_worker_task\`（均使用 \`model: "${targetModel}"\` 与 \`notifyOnFinish: true\`，各自声明互不重叠的 \`ownedPaths\`）：`,
        '   - 模块 A（`targetAgentId: "worker-auth"`, `title: "Module A: Auth Config v1"`, `ownedPaths: ["modules/auth.json"]`）：创建 `modules/auth.json`，写入合法 JSON，必须包含 `"mode": "token"` 与 `"version": 1`。',
        '   - 模块 B（`targetAgentId: "worker-billing"`, `title: "Module B: Billing Rules"`, `ownedPaths: ["modules/billing.md"]`）：创建 `modules/billing.md`，写入计费规则文档，必须包含 `PLAN: PRO`。',
        '3. 两次派发都返回 `ok: true` 后，汇报两个 Worker 的 `taskId` 和 `ownedPaths` 即可结束本轮。',
      ].join('\n'),
    });

    const t0State = await waitForBeatSettled({
      beat: 'T0',
      beatTaskId: t0Beat.taskId,
      predicate: (state) => {
        const workers = state.podTasks.filter((t) => t.agentRole === 'worker');
        const hasA = workers.some((t) => hasOwnedPath(t, 'modules/auth.json') && t.status === 'completed');
        const hasB = workers.some((t) => hasOwnedPath(t, 'modules/billing.md') && t.status === 'completed');
        return hasA && hasB && fs.existsSync(authJsonPath) && fs.existsSync(billingMdPath);
      },
    });
    const t0DurationMs = Date.now() - t0Beat.startedAt;

    const t0Workers = t0State.podTasks.filter((t) => t.agentRole === 'worker');
    assert(t0Workers.length === 2, `T0 expected exactly 2 worker tasks, got ${t0Workers.length}`);
    const workerA1 = t0Workers.find((t) => hasOwnedPath(t, 'modules/auth.json'));
    const workerB = t0Workers.find((t) => hasOwnedPath(t, 'modules/billing.md'));
    assert(workerA1, `T0 missing worker A owning modules/auth.json. Workers: ${JSON.stringify(t0Workers)}`);
    assert(workerB, `T0 missing worker B owning modules/billing.md. Workers: ${JSON.stringify(t0Workers)}`);
    assert(!sameTaskRefId(workerA1.id, workerB.id), 'T0 worker A and B must be distinct tasks');
    for (const pA of workerA1.ownedPaths) {
      for (const pB of workerB.ownedPaths) {
        assert(!doOwnedPathsOverlap(pA, pB), `T0 worker A and B ownedPaths overlap: ${pA} vs ${pB}`);
      }
    }

    const authJsonRaw = fs.readFileSync(authJsonPath, 'utf8');
    let authJsonParsed: Record<string, unknown>;
    try {
      authJsonParsed = JSON.parse(authJsonRaw) as Record<string, unknown>;
    } catch (err) {
      throw new Error(`T0 modules/auth.json is not valid JSON: ${authJsonRaw} (${String(err)})`);
    }
    assert(authJsonParsed.mode === 'token', `T0 modules/auth.json missing mode="token": ${authJsonRaw}`);
    assert(authJsonParsed.version === 1, `T0 modules/auth.json missing version=1: ${authJsonRaw}`);

    const billingContentT0 = fs.readFileSync(billingMdPath, 'utf8');
    assert(billingContentT0.includes('PLAN: PRO'), `T0 modules/billing.md missing "PLAN: PRO": ${billingContentT0}`);
    const billingShaT0 = sha256(billingContentT0);
    const workerA1RunCountT0 = workerA1.runs.length;
    const workerBRunCountT0 = workerB.runs.length;
    const t0Output = await getRunTextOutput(t0Beat.runId);

    logStep('T0_PASSED', {
      durationMs: t0DurationMs,
      rootTaskId: t0Beat.taskId,
      rootRunId: t0Beat.runId,
      workerA1: { id: workerA1.id, agentId: workerA1.agentId, status: workerA1.status, ownedPaths: workerA1.ownedPaths, runs: workerA1.runs.map((r) => r.id) },
      workerB: { id: workerB.id, agentId: workerB.agentId, status: workerB.status, ownedPaths: workerB.ownedPaths, runs: workerB.runs.map((r) => r.id) },
      authJsonParsed,
      billingSha256: billingShaT0,
      evidenceCount: t0State.evidences.length,
      reportCount: t0State.reports.length,
      superAgentOutputPreview: t0Output.slice(0, 300),
    });

    // =========================================================================
    // BEAT T1 — Mid-Flight New Requirement (Module C)
    // =========================================================================
    // Intentionally do NOT include workerA1.id or workerB.id in the prompt so
    // SuperAgent must genuinely discover them via `list_tasks`.
    const t1Beat = await launchSuperAgentBeat({
      beat: 'T1',
      eventName: 'dynamic.rd.t1',
      title: 'T1: Add Module C (notify)',
      prompt: [
        'T1 中途追加新需求：',
        '1. 先调用 `list_tasks` 盘点当前研发进度，确认已有的 auth 和 billing 模块任务及状态。',
        '2. 绝对不要取消、作废或重跑已有的 auth 和 billing 模块！',
        `3. 只新增派发 1 个模块 C Worker（\`targetAgentId: "worker-notify"\`, \`title: "Module C: Notification Rules"\`, \`ownedPaths: ["modules/notify.md"]\`, \`model: "${targetModel}"\`, \`notifyOnFinish: true\`），要求创建 \`modules/notify.md\`，明确写明 \`CHANNEL: WEBSOCKET\` 与 \`RETRY: 3\`。`,
        '4. 在回复中列出你通过 `list_tasks` 看到的已有 auth/billing taskId 以及新派发的 notify taskId。',
      ].join('\n'),
    });

    const t1State = await waitForBeatSettled({
      beat: 'T1',
      beatTaskId: t1Beat.taskId,
      predicate: (state) => {
        const workers = state.podTasks.filter((t) => t.agentRole === 'worker');
        const hasC = workers.some((t) => hasOwnedPath(t, 'modules/notify.md') && t.status === 'completed');
        return hasC && fs.existsSync(notifyMdPath);
      },
    });
    const t1DurationMs = Date.now() - t1Beat.startedAt;

    const t1Workers = t1State.podTasks.filter((t) => t.agentRole === 'worker');
    assert(t1Workers.length === 3, `T1 expected 3 total worker tasks (A, B, C), got ${t1Workers.length}`);
    const workerC = t1Workers.find((t) => hasOwnedPath(t, 'modules/notify.md'));
    assert(workerC, `T1 missing worker C owning modules/notify.md. Workers: ${JSON.stringify(t1Workers)}`);
    assert(workerC.status === 'completed', `T1 worker C not completed: ${workerC.status}`);

    const workerA1AfterT1 = t1Workers.find((t) => sameTaskRefId(t.id, workerA1.id));
    const workerBAfterT1 = t1Workers.find((t) => sameTaskRefId(t.id, workerB.id));
    assert(workerA1AfterT1 && workerA1AfterT1.status === 'completed' && !workerA1AfterT1.superseded, 'T1 harmed worker A!');
    assert(workerBAfterT1 && workerBAfterT1.status === 'completed' && !workerBAfterT1.superseded, 'T1 harmed worker B!');
    assert(workerA1AfterT1.runs.length === workerA1RunCountT0, `T1 unexpectedly re-ran worker A (${workerA1RunCountT0} -> ${workerA1AfterT1.runs.length})`);
    assert(workerBAfterT1.runs.length === workerBRunCountT0, `T1 unexpectedly re-ran worker B (${workerBRunCountT0} -> ${workerBAfterT1.runs.length})`);

    const notifyContentT1 = fs.readFileSync(notifyMdPath, 'utf8');
    assert(notifyContentT1.includes('CHANNEL: WEBSOCKET'), `T1 modules/notify.md missing CHANNEL: WEBSOCKET: ${notifyContentT1}`);
    assert(notifyContentT1.includes('RETRY: 3'), `T1 modules/notify.md missing RETRY: 3: ${notifyContentT1}`);
    const notifyShaT1 = sha256(notifyContentT1);
    const workerCRunCountT1 = workerC.runs.length;

    const billingContentT1 = fs.readFileSync(billingMdPath, 'utf8');
    assert(sha256(billingContentT1) === billingShaT0, 'T1 unexpectedly modified modules/billing.md!');

    const t1Output = await getRunTextOutput(t1Beat.runId);
    const a1Frag = extractLocalTaskFragment(workerA1.id);
    const bFrag = extractLocalTaskFragment(workerB.id);
    const t1SawExistingIds = t1Output.includes(a1Frag) || t1Output.includes(bFrag);
    assert(
      t1SawExistingIds,
      `T1 SuperAgent output did not reference existing task IDs discovered via list_tasks (expected ${a1Frag} or ${bFrag}). Output: ${t1Output}`,
    );

    logStep('T1_PASSED', {
      durationMs: t1DurationMs,
      rootTaskId: t1Beat.taskId,
      rootRunId: t1Beat.runId,
      listTasksVerifiedByIdRecall: t1SawExistingIds,
      workerC: { id: workerC.id, agentId: workerC.agentId, status: workerC.status, ownedPaths: workerC.ownedPaths, runs: workerC.runs.map((r) => r.id) },
      workerA1Untouched: true,
      workerBUntouched: true,
      notifySha256: notifyShaT1,
      evidenceCount: t1State.evidences.length,
      reportCount: t1State.reports.length,
      superAgentOutputPreview: t1Output.slice(0, 350),
    });

    // =========================================================================
    // BEAT T2 — Mid-Flight Requirement Correction (Supersede A -> A-v2)
    // =========================================================================
    // Intentionally do NOT include workerA1.id in the prompt so SuperAgent MUST
    // find it via `list_tasks` and pass it as `supersedesTaskId`.
    const t2Beat = await launchSuperAgentBeat({
      beat: 'T2',
      eventName: 'dynamic.rd.t2',
      title: 'T2: Revise Module A (auth.json -> auth.md v2)',
      prompt: [
        'T2 纠正旧需求（模块 A 改口径为 A-v2）：',
        '1. 先调用 `list_tasks` 查出原来负责 `modules/auth.json` 的旧 auth Worker 任务的准确 `taskId`（注意选 `agentRole === "worker"` 且 `ownedPaths` 含 `modules/auth.json` 的任务，不是 SuperAgent 任务）。',
        '2. 不要 JSON 格式了！请调用 `dispatch_worker_task` 派发新 Worker A-v2，并**必须**传入 `supersedesTaskId` 指向该旧 auth Worker 的准确 `taskId`，使旧任务自动作废（`superseded: true` 且 `supersededByTaskId` 指向新任务）：',
        `   - \`targetAgentId: "worker-auth-v2"\`, \`title: "Module A-v2: Auth DPoP Spec"\`, \`ownedPaths: ["modules/auth.md"]\`, \`model: "${targetModel}"\`, \`notifyOnFinish: true\`, \`supersedesTaskId: "<旧 auth worker taskId>"\``,
        '   - 指令：创建 Markdown 文档 `modules/auth.md`，内容必须明确包含 `AUTH_MODE: DPOP_V2` 和 `SUPERSEDES: auth.json`。',
        '3. 绝对不要取消、作废、重跑或修改 billing（`modules/billing.md`）和 notify（`modules/notify.md`）模块！',
        '4. 派发成功后，在回复中列出被作废的旧 auth taskId 和新派发的 auth v2 taskId。',
      ].join('\n'),
    });

    const t2State = await waitForBeatSettled({
      beat: 'T2',
      beatTaskId: t2Beat.taskId,
      predicate: (state) => {
        const workers = state.podTasks.filter((t) => t.agentRole === 'worker');
        const a2 = workers.find((t) => hasOwnedPath(t, 'modules/auth.md') && t.status === 'completed');
        const oldA = workers.find((t) => sameTaskRefId(t.id, workerA1.id));
        return Boolean(
          a2
          && oldA
          && oldA.superseded === true
          && oldA.supersededByTaskId
          && sameTaskRefId(oldA.supersededByTaskId, a2.id)
          && fs.existsSync(authMdPath),
        );
      },
    });
    const t2DurationMs = Date.now() - t2Beat.startedAt;

    const t2Workers = t2State.podTasks.filter((t) => t.agentRole === 'worker');
    assert(t2Workers.length === 4, `T2 expected 4 total worker tasks (A-v1, B, C, A-v2), got ${t2Workers.length}`);

    const workerA1AfterT2 = t2Workers.find((t) => sameTaskRefId(t.id, workerA1.id));
    const workerA2 = t2Workers.find((t) => hasOwnedPath(t, 'modules/auth.md'));
    const workerBAfterT2 = t2Workers.find((t) => sameTaskRefId(t.id, workerB.id));
    const workerCAfterT2 = t2Workers.find((t) => sameTaskRefId(t.id, workerC.id));

    assert(workerA1AfterT2, 'T2 lost old worker A-v1 from Pod ledger');
    assert(workerA2, 'T2 missing new worker A-v2 owning modules/auth.md');
    assert(workerA1AfterT2.superseded === true, `T2 old worker A-v1 expected superseded=true, got ${String(workerA1AfterT2.superseded)}`);
    assert(
      workerA1AfterT2.supersededByTaskId && sameTaskRefId(workerA1AfterT2.supersededByTaskId, workerA2.id),
      `T2 old worker A-v1 supersededByTaskId mismatch: got ${String(workerA1AfterT2.supersededByTaskId)}, expected ${workerA2.id}`,
    );
    assert(
      workerA2.supersedesTaskId && sameTaskRefId(workerA2.supersedesTaskId, workerA1.id),
      `T2 new worker A-v2 supersedesTaskId mismatch: got ${String(workerA2.supersedesTaskId)}, expected ${workerA1.id}`,
    );
    assert(workerA2.status === 'completed' && !workerA2.superseded, `T2 worker A-v2 invalid state: ${JSON.stringify(workerA2)}`);

    // Verify zero collateral damage to B and C
    assert(
      workerBAfterT2 && workerBAfterT2.status === 'completed' && !workerBAfterT2.superseded && !workerBAfterT2.supersededByTaskId,
      `T2 collateral damage on worker B: ${JSON.stringify(workerBAfterT2)}`,
    );
    assert(
      workerCAfterT2 && workerCAfterT2.status === 'completed' && !workerCAfterT2.superseded && !workerCAfterT2.supersededByTaskId,
      `T2 collateral damage on worker C: ${JSON.stringify(workerCAfterT2)}`,
    );
    assert(workerBAfterT2.runs.length === workerBRunCountT0, `T2 unexpectedly re-ran worker B`);
    assert(workerCAfterT2.runs.length === workerCRunCountT1, `T2 unexpectedly re-ran worker C`);

    const authMdContentT2 = fs.readFileSync(authMdPath, 'utf8');
    assert(authMdContentT2.includes('AUTH_MODE: DPOP_V2'), `T2 modules/auth.md missing AUTH_MODE: DPOP_V2: ${authMdContentT2}`);
    assert(authMdContentT2.includes('SUPERSEDES: auth.json'), `T2 modules/auth.md missing SUPERSEDES: auth.json: ${authMdContentT2}`);

    assert(sha256(fs.readFileSync(billingMdPath, 'utf8')) === billingShaT0, 'T2 modified modules/billing.md!');
    assert(sha256(fs.readFileSync(notifyMdPath, 'utf8')) === notifyShaT1, 'T2 modified modules/notify.md!');

    const t2Output = await getRunTextOutput(t2Beat.runId);

    logStep('T2_PASSED', {
      durationMs: t2DurationMs,
      rootTaskId: t2Beat.taskId,
      rootRunId: t2Beat.runId,
      workerA1Superseded: {
        id: workerA1AfterT2.id,
        status: workerA1AfterT2.status,
        superseded: workerA1AfterT2.superseded,
        supersededByTaskId: workerA1AfterT2.supersededByTaskId,
      },
      workerA2: {
        id: workerA2.id,
        agentId: workerA2.agentId,
        status: workerA2.status,
        ownedPaths: workerA2.ownedPaths,
        supersedesTaskId: workerA2.supersedesTaskId,
        runs: workerA2.runs.map((r) => r.id),
      },
      workerBUntouched: true,
      workerCUntouched: true,
      evidenceCount: t2State.evidences.length,
      reportCount: t2State.reports.length,
      superAgentOutputPreview: t2Output.slice(0, 350),
    });

    // =========================================================================
    // BEAT T3 — Final Global Progress Audit & Consolidated Acceptance Report
    // =========================================================================
    const reportCountBeforeT3 = t2State.reports.length;
    const t3Beat = await launchSuperAgentBeat({
      beat: 'T3',
      eventName: 'dynamic.rd.t3',
      title: 'T3: Final Global Progress Audit & Acceptance Report',
      prompt: [
        'T3 最终全局研发进度盘点与总验收：',
        '1. 调用 `list_tasks` 盘点全局所有任务，确认旧 auth v1 已作废并指向 auth v2，且当前有效模块（auth v2、billing、notify）全部为 `completed`。',
        '2. 使用只读 `read` 核验 `modules/auth.md`、`modules/billing.md`、`modules/notify.md` 的真实内容。',
        '3. 对 auth v2、billing、notify 三个有效 Worker 任务调用 `get_task_run_result` 获取它们的真实 Pod Evidence ID。',
        '4. 调用 `submit_review_report` 提交最终全局验收报告：',
        '   - `taskId`: 填写 auth v2 的 `taskId`',
        '   - `verdict`: `"approved"`',
        '   - `evidenceIds`: 包含所有收集到的有效 Worker Evidence ID（至少 3 个）',
        '   - `summary`: 简明概括全部 3 个有效模块验收通过及旧 auth v1 正确作废的全局状态',
        '   - `findings`: 逐条列出 auth.md、billing.md、notify.md 以及 auth v1 superseded 链路的核验事实',
        '   - `nextAction`: `"deliver_to_user"`',
        '5. 不要派发任何新 Worker，提交报告后立即结束。',
      ].join('\n'),
    });

    const t3State = await waitForBeatSettled({
      beat: 'T3',
      beatTaskId: t3Beat.taskId,
      predicate: (state) => {
        const acceptedReports = state.reports.filter(
          (r) => String(r.outcome ?? '') === 'accepted' && normalizeStringArray(r.evidence).length >= 1,
        );
        return acceptedReports.length > reportCountBeforeT3 || acceptedReports.some((r) => normalizeStringArray(r.evidence).length >= 3);
      },
    });
    const t3DurationMs = Date.now() - t3Beat.startedAt;
    const t3Output = await getRunTextOutput(t3Beat.runId);

    // =========================================================================
    // FINAL HARD ASSERTIONS (Filesystem + Real Pod Ledger + Evidence + Report + Security)
    // =========================================================================
    // 1. Filesystem assertions
    const finalAuthMd = fs.readFileSync(authMdPath, 'utf8');
    const finalBillingMd = fs.readFileSync(billingMdPath, 'utf8');
    const finalNotifyMd = fs.readFileSync(notifyMdPath, 'utf8');

    assert(finalAuthMd.includes('AUTH_MODE: DPOP_V2'), `Final modules/auth.md missing AUTH_MODE: DPOP_V2`);
    assert(finalAuthMd.includes('SUPERSEDES: auth.json'), `Final modules/auth.md missing SUPERSEDES: auth.json`);
    assert(finalBillingMd.includes('PLAN: PRO') && sha256(finalBillingMd) === billingShaT0, 'Final modules/billing.md mismatch or tampered');
    assert(
      finalNotifyMd.includes('CHANNEL: WEBSOCKET')
      && finalNotifyMd.includes('RETRY: 3')
      && sha256(finalNotifyMd) === notifyShaT1,
      'Final modules/notify.md mismatch or tampered',
    );

    // 2. Real Pod Task ledger assertions
    const finalWorkers = t3State.podTasks.filter((t) => t.agentRole === 'worker');
    assert(finalWorkers.length === 4, `Final worker count expected 4 (no spurious workers in T3), got ${finalWorkers.length}`);

    const finalA1 = finalWorkers.find((t) => sameTaskRefId(t.id, workerA1.id))!;
    const finalA2 = finalWorkers.find((t) => sameTaskRefId(t.id, workerA2.id))!;
    const finalB = finalWorkers.find((t) => sameTaskRefId(t.id, workerB.id))!;
    const finalC = finalWorkers.find((t) => sameTaskRefId(t.id, workerC.id))!;

    assert(finalA1.superseded === true && finalA1.supersededByTaskId && sameTaskRefId(finalA1.supersededByTaskId, finalA2.id), 'Final Pod ledger A-v1 supersession link broken');
    assert(finalA2.status === 'completed' && !finalA2.superseded && finalA2.supersedesTaskId && sameTaskRefId(finalA2.supersedesTaskId, finalA1.id), 'Final Pod ledger A-v2 state invalid');
    assert(finalB.status === 'completed' && !finalB.superseded, 'Final Pod ledger B state invalid');
    assert(finalC.status === 'completed' && !finalC.superseded, 'Final Pod ledger C state invalid');

    // 3. Real Pod Evidence (>= 3) & Report (>= 1, outcome: "accepted") assertions
    const workerRunIds = new Set(finalWorkers.flatMap((w) => w.runs.map((r) => r.id)));
    const workerEvidences = t3State.evidences.filter((ev) => {
      const evRun = String(ev.run ?? '');
      return Array.from(workerRunIds).some((rid) => evRun.includes(rid) || rid.includes(evRun));
    });
    assert(
      workerEvidences.length >= 3,
      `Expected >= 3 Pod Evidence records linked to workers, got ${workerEvidences.length} (total evidences=${t3State.evidences.length})`,
    );

    const acceptedReports = t3State.reports.filter(
      (r) => String(r.outcome ?? '') === 'accepted' && normalizeStringArray(r.evidence).length >= 1,
    );
    assert(
      acceptedReports.length >= 1,
      `Expected >= 1 Pod Report with outcome="accepted" and evidence >= 1, got ${t3State.reports.length}`,
    );

    // 4. TaskCredential unattended usage verification
    const credsListRes = await podFetch(`${baseUrl}/api/ai/task-credentials`, {
      headers: { Accept: 'application/json' },
    });
    const credsListBody = await readJsonSafe(credsListRes, 'GET /api/ai/task-credentials') as {
      data?: Array<{ credentialRef: string; status: string; lastUsedAt?: string | null }>;
    };
    const activeCred = (credsListBody.data ?? []).find((c) => c.credentialRef === credentialRef);
    assert(activeCred && activeCred.status === 'active' && typeof activeCred.lastUsedAt === 'string' && activeCred.lastUsedAt.length > 0, 'TaskCredential lastUsedAt not recorded');

    // 5. Zero secret leak audit across logs, Pod records, run steps, workspace files, runtime logs
    const allStepTexts: string[] = [];
    for (const task of t3State.podTasks) {
      for (const run of task.runs) {
        const steps = await fetchRunSteps(run.id);
        allStepTexts.push(JSON.stringify(steps));
      }
    }
    const workspaceFileContents = collectFilesRecursively(WORKSPACE_ROOT).map((f) => fs.readFileSync(f, 'utf8'));
    const runtimeLogContents = collectFilesRecursively(RUNTIME_ROOT)
      .filter((f) => f.endsWith('.log') || f.endsWith('.txt') || f.endsWith('.json'))
      .map((f) => {
        try {
          return fs.readFileSync(f, 'utf8');
        } catch {
          return '';
        }
      });

    const auditCorpus = [
      capturedLogLines.join('\n'),
      JSON.stringify(t3State.apiTasks),
      JSON.stringify(t3State.podTasks),
      JSON.stringify(t3State.evidences),
      JSON.stringify(t3State.reports),
      ...allStepTexts,
      ...workspaceFileContents,
      ...runtimeLogContents,
    ].join('\n');

    const secretLeakCheck = {
      openCodeApiKeyLeaked: auditCorpus.includes(chosenApiKey),
      clientSecretLeaked: auditCorpus.includes(account.clientSecret),
      skApiKeyLeaked: auditCorpus.includes(skApiKey),
    };
    assert(
      !secretLeakCheck.openCodeApiKeyLeaked
      && !secretLeakCheck.clientSecretLeaked
      && !secretLeakCheck.skApiKeyLeaked,
      `Secret leak detected: ${JSON.stringify(secretLeakCheck)}`,
    );

    logStep('T3_PASSED', {
      durationMs: t3DurationMs,
      rootTaskId: t3Beat.taskId,
      rootRunId: t3Beat.runId,
      superAgentOutputPreview: t3Output.slice(0, 400),
    });

    logStep('LIVE_SUPERAGENT_DYNAMIC_RD_PASSED', {
      totalDurationMs: Date.now() - startedAt,
      beatDurationsMs: {
        T0: t0DurationMs,
        T1: t1DurationMs,
        T2: t2DurationMs,
        T3: t3DurationMs,
      },
      targetModel,
      credentialRef,
      credentialLastUsedAt: activeCred.lastUsedAt,
      beats: {
        T0: { taskId: t0Beat.taskId, runId: t0Beat.runId },
        T1: { taskId: t1Beat.taskId, runId: t1Beat.runId },
        T2: { taskId: t2Beat.taskId, runId: t2Beat.runId },
        T3: { taskId: t3Beat.taskId, runId: t3Beat.runId },
      },
      workerLedger: {
        A_v1: {
          id: finalA1.id,
          agentId: finalA1.agentId,
          status: finalA1.status,
          ownedPaths: finalA1.ownedPaths,
          superseded: finalA1.superseded,
          supersededByTaskId: finalA1.supersededByTaskId,
          runIds: finalA1.runs.map((r) => r.id),
        },
        A_v2: {
          id: finalA2.id,
          agentId: finalA2.agentId,
          status: finalA2.status,
          ownedPaths: finalA2.ownedPaths,
          superseded: finalA2.superseded,
          supersedesTaskId: finalA2.supersedesTaskId,
          runIds: finalA2.runs.map((r) => r.id),
        },
        B: {
          id: finalB.id,
          agentId: finalB.agentId,
          status: finalB.status,
          ownedPaths: finalB.ownedPaths,
          superseded: finalB.superseded,
          runIds: finalB.runs.map((r) => r.id),
        },
        C: {
          id: finalC.id,
          agentId: finalC.agentId,
          status: finalC.status,
          ownedPaths: finalC.ownedPaths,
          superseded: finalC.superseded,
          runIds: finalC.runs.map((r) => r.id),
        },
      },
      allTasksCount: t3State.podTasks.length,
      workerEvidenceCount: workerEvidences.length,
      totalEvidenceCount: t3State.evidences.length,
      acceptedReportCount: acceptedReports.length,
      acceptedReports: acceptedReports.map((r) => ({
        id: r.id ?? r['@id'],
        task: r.task,
        outcome: r.outcome,
        evidenceCount: normalizeStringArray(r.evidence).length,
        summary: String(r.summary ?? '').slice(0, 200),
      })),
      workspaceDeliverables: {
        'modules/auth.md': finalAuthMd.trim(),
        'modules/billing.md': finalBillingMd.trim(),
        'modules/notify.md': finalNotifyMd.trim(),
      },
      secretLeakCheck,
    });
  } finally {
    await stack.stop().catch(() => undefined);
    qleverRuntimeFixture.cleanup();
    fs.rmSync(ACCEPTANCE_ROOT, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('LIVE_SUPERAGENT_DYNAMIC_RD_FAILED:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
