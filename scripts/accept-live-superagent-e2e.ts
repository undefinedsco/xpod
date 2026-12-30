#!/usr/bin/env bun
/**
 * Real end-to-end live acceptance for Xpod native SuperAgent orchestration.
 *
 * Zero Mock LLM, Zero Mock Pod:
 * 1. Boots an isolated local XpodTestStack on random ports under `.test-data/live-superagent-e2e/`.
 * 2. Registers an isolated test account + Pod + client credentials + active TaskCredential (SEC-2).
 * 3. Configures a real OpenCode Go AI Connection into the test Pod via drizzle-solid.
 * 4. Verifies all 4 AGENTS.md AI layers (Pod RDF PUT/GET, Gateway auth, /v1/models, /v1/chat/completions).
 * 5. Writes real `/agents/superagent/AGENTS.md` + `/agents/superagent/.meta` into the test Pod and
 *    initializes `.test-data/live-superagent-e2e/workspace/README.md`.
 * 6. Launches a SuperAgent task via real human Xpod Tasks UI API (`POST /api/tasks` + `POST /api/tasks/run`),
 *    bound to the verified execution device/runner from `GET /api/tasks/execution`
 *    (optional `--device-id <id>` / `--runner <protocol:type>` narrow the choice).
 * 7. Verifies the full real Pure Solid-Native loop:
 *    SuperAgent (read-only OS sandbox + bash `xpod` CLI) -> `xpod task dispatch` (`PATCH <pod>/.data/task/index.ttl`) -> Worker (edit README.md + create DELIVERABLE.txt)
 *    -> `xpod/run.finished` -> Pod `Evidence` persistence -> Reverse wake SuperAgent
 *    -> `xpod rdf sparql` (`POST <pod>/.data/-/sparql`) + read-only verification -> `xpod report submit` (`PATCH <pod>/.data/reports/.../reports.ttl`) -> Pod `Report` persistence.
 *
 * Security rules:
 * - Silently reads `/Users/gbb/.config/opencode-go/a.key` (fallback `b.key`).
 * - NEVER prints, truncates, echoes, or logs any secret, API key, clientSecret, or Authorization header.
 * - NEVER touches port 3000, user's running desktop Xpod, user's main Pod, or `~/.config/xpod/api.key`.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { drizzle, type PodColumn } from '@undefineds.co/drizzle-solid';
import {
  aiModelResource,
  aiProviderResource,
  credentialResource,
  evidenceResource,
  reportResource,
  toAIModelClassUri,
} from '@undefineds.co/models';
import { XpodTestStack } from '../tests/helpers/XpodTestStack';
import { createFakeQleverRuntimeCommand } from '../tests/helpers/qleverRuntime';
import { loginWithClientCredentials, setupAccount } from '../tests/integration/helpers/solidAccount';

const OPENCODE_BASE_URL = 'https://opencode.ai/zen/go/v1';
const USER_AGENT = 'Xpod-SuperAgent-E2E/0.1';
const CREDENTIAL_KEY = 'custom-opencode-go';
const PROVIDER_LABEL = 'OpenCode Go';
const OFFERING_ID = 'openai-compatible';
const PREFERRED_MODELS = ['deepseek-v4.1-flash', 'kimi-k3', 'kimi-k2.5', 'deepseek-v3.2'];

const ACCEPTANCE_ROOT = path.resolve('.test-data', 'live-superagent-e2e');
const RUNTIME_ROOT = path.join(ACCEPTANCE_ROOT, 'runtime');
const DATA_ROOT = path.join(ACCEPTANCE_ROOT, 'data');
const WORKSPACE_ROOT = path.join(ACCEPTANCE_ROOT, 'workspace');

const TEST_SECRET_CELL_KEY_ID = 'live-superagent-e2e';
const TEST_SECRET_CELL_KEY = Buffer.alloc(32, 7).toString('base64');

const POLL_TIMEOUT_MS = Number(process.env.XPOD_SUPERAGENT_E2E_TIMEOUT_MS ?? 240_000);
const POLL_INTERVAL_MS = 2_000;

interface DiscoveredModel {
  id: string;
  displayName?: string;
}

interface TaskSummary {
  id: string;
  title?: string;
  status: string;
  assignedTo?: string;
  agentId?: string;
  agentRole?: string;
  createdAt?: number;
}

interface RunSummary {
  id: string;
  thread: string;
  status: string;
  error?: string;
  createdAt?: number;
  completedAt?: number;
}

interface ExecutionCatalogDevice {
  deviceId: string;
  acceptsTaskAssignments?: boolean;
  executors?: Array<{ runner: string; installed?: boolean; probed?: boolean; availability?: string }>;
}

export interface ExecutionTarget {
  deviceId: string;
  runner: string;
}

/**
 * Picks the verified execution device and runner the root Task is bound to.
 *
 * `GET /api/tasks/execution` is the authority: only a device that accepts Task
 * assignments and a runner that is installed and probed (`unverified` is the
 * selectable availability) qualify. Explicit `--device-id` / `--runner` narrow
 * the choice; they never bypass the catalog.
 */
export function selectExecutionTarget(
  catalog: unknown,
  requested: { deviceId?: string; runner?: string } = {},
): ExecutionTarget {
  const execution = (catalog as { execution?: ExecutionCatalogDevice } | undefined)?.execution;
  if (!execution || typeof execution.deviceId !== 'string' || !execution.deviceId) {
    throw new Error('No execution device is authorized for this Pod; install and verify an executor first');
  }
  if (requested.deviceId && requested.deviceId !== execution.deviceId) {
    throw new Error('The requested --device-id is not an authorized execution device of this Pod');
  }
  if (!execution.acceptsTaskAssignments) {
    throw new Error('The execution device does not accept Task assignments');
  }
  const ready = (execution.executors ?? []).filter(executor =>
    executor.installed === true && executor.probed === true && executor.availability === 'unverified');
  const chosen = requested.runner ? ready.find(executor => executor.runner === requested.runner) : ready[0];
  if (!chosen) {
    throw new Error(requested.runner
      ? 'The requested --runner is not installed and probed on the execution device'
      : 'The execution device has no installed and probed runner');
  }
  return { deviceId: execution.deviceId, runner: chosen.runner };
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
  for (const preferred of PREFERRED_MODELS) {
    if (ids.has(preferred)) {
      return preferred;
    }
  }
  const kimiMatch = models.find((m) => m.id.toLowerCase().includes('kimi'));
  if (kimiMatch) return kimiMatch.id;
  const deepseekMatch = models.find((m) => m.id.toLowerCase().includes('deepseek'));
  if (deepseekMatch) return deepseekMatch.id;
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

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`ASSERTION FAILED: ${message}`);
  }
}

async function readJsonSafe(res: Response, label: string): Promise<any> {
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`${label} failed with HTTP ${res.status}: ${text.slice(0, 400)}`);
  }
  return text ? JSON.parse(text) : {};
}

function logStep(step: string, details: Record<string, unknown>): void {
  console.log(JSON.stringify({ ts: new Date().toISOString(), step, ...details }));
}

function normalizeStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    return [value.trim()];
  }
  return [];
}

async function main(): Promise<void> {
  const { values: cliOptions } = parseArgs({
    options: { 'device-id': { type: 'string' }, runner: { type: 'string' } },
    strict: true,
  });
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
  // Put targetModel first so default resolution also prefers it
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

  // Clean and prepare isolated acceptance root
  fs.rmSync(ACCEPTANCE_ROOT, { recursive: true, force: true });
  fs.mkdirSync(WORKSPACE_ROOT, { recursive: true });
  const readmePath = path.join(WORKSPACE_ROOT, 'README.md');
  const deliverablePath = path.join(WORKSPACE_ROOT, 'DELIVERABLE.txt');
  fs.writeFileSync(readmePath, 'STATUS: DRAFT\n', 'utf8');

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
    const account = await setupAccount(baseUrl, 'superagent-e2e');
    assert(account, 'Failed to create isolated test account and Pod');
    const session = await loginWithClientCredentials(account);
    const skApiKey = `sk-${Buffer.from(`${account.clientId}:${account.clientSecret}`, 'utf8').toString('base64')}`;

    logStep('account_ready', {
      webId: account.webId,
      podUrl: account.podUrl,
      issuer: account.issuer,
    });

    // Create TaskCredential via real HTTP API
    const grantRes = await session.fetch(`${baseUrl}/api/ai/task-credentials`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ apiKey: skApiKey }),
    });
    const grantText = await grantRes.text();
    assert(grantRes.status === 201, `POST /api/ai/task-credentials expected 201, got ${grantRes.status}: ${grantText}`);
    const grantBody = JSON.parse(grantText) as { credential: { credentialRef: string; status: string; version: number } };
    const credentialRef = grantBody.credential?.credentialRef;
    assert(typeof credentialRef === 'string' && credentialRef.startsWith('taskcred_'), `Unexpected credentialRef: ${credentialRef}`);

    // Explicitly exercise activation endpoint as well
    const activateRes = await session.fetch(`${baseUrl}/api/ai/task-credentials/${encodeURIComponent(credentialRef)}/activate`, {
      method: 'POST',
      headers: { Accept: 'application/json' },
    });
    const activateText = await activateRes.text();
    assert(activateRes.status === 200, `POST /api/ai/task-credentials/:ref/activate expected 200, got ${activateRes.status}: ${activateText}`);
    const activatedBody = JSON.parse(activateText) as { credential: { credentialRef: string; status: string } };
    assert(activatedBody.credential?.status === 'active', `TaskCredential not active: ${activatedBody.credential?.status}`);

    logStep('task_credential_ready', {
      credentialRef,
      status: activatedBody.credential.status,
    });

    // 3. Write OpenCode Go AI Connection into test Pod via drizzle-solid
    const settingsSparqlEndpoint = new URL('settings/-/sparql', account.podUrl).toString();
    credentialResource.setSparqlEndpoint(settingsSparqlEndpoint);
    aiProviderResource.setSparqlEndpoint(settingsSparqlEndpoint);
    aiModelResource.setSparqlEndpoint(settingsSparqlEndpoint);

    const db = drizzle(
      {
        fetch: session.fetch,
        info: { isLoggedIn: true, webId: account.webId, podUrl: account.podUrl, sessionId: 'live-superagent-e2e' },
      } as any,
      {
        schema: {
          credential: credentialResource,
          aiProvider: aiProviderResource,
          aiModel: aiModelResource,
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
    // Layer 1: Pod RDF PUT / GET
    const probeRdfUrl = new URL('live-probe.ttl', account.podUrl).toString();
    const probeRdfPut = await session.fetch(probeRdfUrl, {
      method: 'PUT',
      headers: { 'Content-Type': 'text/turtle' },
      body: `@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .\n<#probe> rdfs:label "XPOD_LIVE_RDF_PROBE_OK" .\n`,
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
    assert(probeRdfText.includes('XPOD_LIVE_RDF_PROBE_OK'), 'Layer 1 Pod RDF GET body missing marker');
    logStep('layer1_pod_rdf', {
      putStatus: probeRdfPut.status,
      getStatus: probeRdfGet.status,
      verified: true,
    });

    // Helper for Xpod API Server calls authenticated with client credentials (`sk-`).
    // DPoP tokens are sender-constrained and intentionally cannot be replayed by API Server to CSS;
    // direct Pod calls use DPoP `session.fetch`, while Pod-backed API routes use `sk-` (or Gateway API keys).
    const apiHeaders = (extra: Record<string, string> = {}): Record<string, string> => ({
      Authorization: `Bearer ${skApiKey}`,
      Accept: 'application/json',
      ...extra,
    });

    // Layer 2 & 3: Gateway Client Auth (sk- + DPoP on /api/ai/task-credentials) + GET /v1/models
    const skModelsRes = await fetch(`${baseUrl}/v1/models`, {
      method: 'GET',
      headers: apiHeaders(),
    });
    const skModelsBody = await readJsonSafe(skModelsRes, 'Layer 2/3 sk- GET /v1/models') as {
      data?: Array<{ id?: string }>;
    };
    const dpopCredsCheck = await session.fetch(`${baseUrl}/api/ai/task-credentials`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    assert(dpopCredsCheck.status === 200, `Layer 2 DPoP GET /api/ai/task-credentials failed: HTTP ${dpopCredsCheck.status}`);

    const gatewayModelIds = (skModelsBody.data ?? []).map((m) => m.id).filter((id): id is string => Boolean(id));
    assert(gatewayModelIds.length > 0, 'Layer 3 GET /v1/models returned empty array');
    assert(gatewayModelIds.includes(targetModel), `Layer 3 GET /v1/models missing target model ${targetModel}; got ${JSON.stringify(gatewayModelIds)}`);

    logStep('layer2_gateway_auth', {
      skModelsStatus: skModelsRes.status,
      dpopTaskCredsStatus: dpopCredsCheck.status,
      verified: true,
    });
    logStep('layer3_models', {
      status: skModelsRes.status,
      modelCount: gatewayModelIds.length,
      models: gatewayModelIds,
      containsTargetModel: true,
    });

    // Layer 4: POST /v1/chat/completions
    const chatRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${skApiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
        'x-opencode-session': `superagent-e2e-probe-${Date.now().toString(36)}`,
      },
      body: JSON.stringify({
        model: targetModel,
        stream: false,
        max_tokens: 512,
        messages: [
          { role: 'user', content: 'Reply with exact token SUPERAGENT_PROBE_OK and nothing else.' },
        ],
      }),
    });
    const chatBody = await readJsonSafe(chatRes, 'Layer 4 POST /v1/chat/completions') as {
      id?: string;
      model?: string;
      choices?: Array<{
        finish_reason?: string;
        message?: { content?: string };
      }>;
    };
    const finishReason = chatBody.choices?.[0]?.finish_reason;
    const chatContent = String(chatBody.choices?.[0]?.message?.content ?? '').trim();
    assert(chatRes.status === 200, `Layer 4 expected 200, got ${chatRes.status}`);
    assert(finishReason === 'stop', `Layer 4 expected finish_reason="stop", got ${String(finishReason)}`);
    assert(chatContent.includes('SUPERAGENT_PROBE_OK'), `Layer 4 content did not include SUPERAGENT_PROBE_OK: ${chatContent}`);

    logStep('layer4_chat_completions', {
      status: chatRes.status,
      model: chatBody.model ?? targetModel,
      finishReason,
      content: chatContent,
      verified: true,
    });

    // 5. Write real /agents/superagent/AGENTS.md and /agents/superagent/.meta into test Pod
    const agentsMdUrl = new URL('agents/superagent/AGENTS.md', account.podUrl).toString();
    const agentsMetaUrl = new URL('agents/superagent/.meta', account.podUrl).toString();
    const superAgentInstructions = [
      '# SuperAgent',
      '',
      'You are Xpod native SuperAgent operating inside a **read-only OS sandbox** (`plan` mode).',
      'You NEVER edit workspace files directly. Your available tools are `read`, `grep`, `find`, `ls`, and `bash`.',
      '',
      '## Solid-Native Pod CLI (via `bash` + `xpod`)',
      'Your sandbox shell `PATH` already includes the read-only `xpod` CLI, and `$XPOD_POD_URL` + `$XPOD_INVOCATION_TOKEN` are already set.',
      'NEVER print, echo, or log the raw value of `$XPOD_INVOCATION_TOKEN`.',
      '',
      '- Inspect SPARQL schema: `xpod rdf sparql --schema --scope .data/ --json`',
      '- Query Pod state (read-only SPARQL `SELECT`): `xpod rdf sparql --scope .data/ --json "SELECT ..."` (`udfs:Evidence` links via `udfs:task` / `udfs:run` and stores summary in `dcterms:abstract`)',
      `- Dispatch a worker task: \`xpod task dispatch --title "..." --instruction "..." --target-agent worker-editor --model ${targetModel} --notify-on-finish --json\``,
      '- Cancel a task: `xpod task cancel "<taskId>" --reason "..." --json`',
      '- Submit a review report: `xpod report submit --task "<taskId>" --run "<runId>" --verdict approved --summary "..." --evidence "<evIri>" --finding "..." --next-action deliver_to_user --json`',
      '',
      '## Operating Procedure',
      '1. When given a new user objective:',
      '   - Read `README.md` first using `read` to verify the initial state.',
      `   - Use \`bash\` to call \`xpod task dispatch\` ONCE with \`--target-agent worker-editor\`, \`--model ${targetModel}\`, \`--notify-on-finish --json\`, and a clear self-contained \`--instruction\` for the worker to perform all requested file modifications.`,
      '   - After `xpod task dispatch` returns `{ ok: true, taskId, runId }`, summarize the dispatched task ID and stop immediately.',
      '2. When woken up by a worker completion review prompt (`Worker agent ... finished task ...`):',
      '   - Use `bash` to run `xpod rdf sparql --scope .data/ --json` to find the worker\'s `udfs:Evidence` IRI(s).',
      '   - Use `read` to verify `README.md` and `DELIVERABLE.txt` in the workspace match the exact expected contents.',
      '   - Use `bash` to run `xpod report submit` with:',
      '     - `--task`: the worker taskId',
      '     - `--run`: the worker runId',
      '     - `--verdict approved` (when verified)',
      '     - `--summary`: concise factual verification summary',
      '     - `--evidence`: exact `udfs:Evidence` IRI(s) returned by SPARQL',
      '     - `--finding`: concrete verified facts (contents of README.md and DELIVERABLE.txt)',
      '     - `--next-action deliver_to_user --json`',
      '   - Stop immediately after `xpod report submit` returns `{ ok: true, reportId }`.',
    ].join('\n');

    const putAgentsMd = await session.fetch(agentsMdUrl, {
      method: 'PUT',
      headers: { 'Content-Type': 'text/markdown' },
      body: superAgentInstructions,
    });
    if (!(putAgentsMd.status === 201 || putAgentsMd.status === 200 || putAgentsMd.status === 205)) {
      throw new Error(`PUT /agents/superagent/AGENTS.md failed: HTTP ${putAgentsMd.status} ${await putAgentsMd.text()}`);
    }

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

    let metaWriteMethod = 'PUT';
    let putMeta = await session.fetch(agentsMetaUrl, {
      method: 'PUT',
      headers: { 'Content-Type': 'text/turtle' },
      body: agentMetaTurtle,
    });
    if (putMeta.status === 405 || putMeta.status === 400) {
      metaWriteMethod = 'PATCH';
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
    if (putMeta.status < 200 || putMeta.status >= 300) {
      throw new Error(`${metaWriteMethod} /agents/superagent/.meta failed: HTTP ${putMeta.status} ${await putMeta.text()}`);
    }

    const verifyMetaRes = await session.fetch(agentsMetaUrl, {
      method: 'GET',
      headers: { Accept: 'text/turtle' },
    });
    assert(verifyMetaRes.status === 200, `GET /agents/superagent/.meta failed: HTTP ${verifyMetaRes.status}`);
    const verifyMetaBody = await verifyMetaRes.text();
    assert(verifyMetaBody.includes('AgentConfig') && verifyMetaBody.includes(targetModel), 'Agent .meta verification failed');

    logStep('superagent_profile_ready', {
      agentsMdUrl,
      agentsMetaUrl,
      metaWriteMethod,
      metaStatus: putMeta.status,
      model: targetModel,
      workspaceRoot: WORKSPACE_ROOT,
    });

    // 6. Launch SuperAgent Task via real Xpod HTTP API (POST /api/tasks + POST /api/tasks/run)
    const workspaceUri = pathToFileURL(WORKSPACE_ROOT).href;
    const superAgentPrompt = [
      'Execute this end-to-end orchestration workflow:',
      '1. Read `README.md` in the workspace using your read-only `read` tool.',
      '2. Use `bash` to run `xpod task dispatch` ONCE (`--target-agent worker-editor`, `--notify-on-finish`, `--json`) with explicit instructions to:',
      '   - Update `README.md` so its exact content is `STATUS: VERIFIED_BY_XPOD_SUPERAGENT\\n`',
      '   - Create `DELIVERABLE.txt` with exact content `XPOD_NATIVE_SUPERAGENT_OK\\n`',
      `   - Pass \`--model ${targetModel}\` and \`--notify-on-finish\`.`,
      '3. Once `xpod task dispatch` returns `ok: true`, report the dispatched taskId and stop.',
    ].join('\n');

    // A new scheduled AI Task must name its runner and the exact verified execution
    // device (TaskHandler POST /api/tasks). Both come from the device catalog.
    const podHeaders = { 'X-Xpod-Pod-Url': account.podUrl };
    const catalogRes = await session.fetch(`${baseUrl}/api/tasks/execution`, {
      method: 'GET',
      headers: { Accept: 'application/json', ...podHeaders },
    });
    const executionTarget = selectExecutionTarget(
      await readJsonSafe(catalogRes, 'GET /api/tasks/execution'),
      { deviceId: cliOptions['device-id'], runner: cliOptions.runner },
    );
    logStep('execution_target_selected', { ...executionTarget });

    const createTaskRes = await session.fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...podHeaders },
      body: JSON.stringify({
        kind: 'event',
        runner: executionTarget.runner,
        deviceId: executionTarget.deviceId,
        eventName: 'superagent.live.e2e',
        title: 'SuperAgent Live E2E Orchestration',
        agentId: 'superagent',
        agentRole: 'superagent',
        model: targetModel,
        workspace: workspaceUri,
        prompt: superAgentPrompt,
      }),
    });
    const createdTaskBody = await readJsonSafe(createTaskRes, 'POST /api/tasks') as { task: TaskSummary };
    const rootTaskId = createdTaskBody.task?.id;
    assert(typeof rootTaskId === 'string' && rootTaskId.length > 0, 'POST /api/tasks did not return task.id');

    const runTaskRes = await session.fetch(`${baseUrl}/api/tasks/run?id=${encodeURIComponent(rootTaskId)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...podHeaders },
      body: JSON.stringify({}),
    });
    const runTaskBody = await readJsonSafe(runTaskRes, 'POST /api/tasks/run') as { task: TaskSummary; run: RunSummary };
    const rootRunId = runTaskBody.run?.id;
    assert(typeof rootRunId === 'string' && rootRunId.length > 0, 'POST /api/tasks/run did not return run.id');

    logStep('root_superagent_dispatched', {
      rootTaskId,
      rootRunId,
      rootTaskAgentId: createdTaskBody.task.agentId,
      rootTaskAgentRole: createdTaskBody.task.agentRole,
    });

    // 7. Poll real Xpod API + real Pod RDF until full closed loop finishes
    const deadline = Date.now() + POLL_TIMEOUT_MS;
    let allTasks: TaskSummary[] = [];
    const runsByTask = new Map<string, RunSummary[]>();
    let evidences: Array<Record<string, any>> = [];
    let reports: Array<Record<string, any>> = [];
    let lastProgressSignature = '';

    while (Date.now() < deadline) {
      const tasksRes = await fetch(`${baseUrl}/api/tasks`, {
        headers: apiHeaders(),
      });
      const tasksBody = await readJsonSafe(tasksRes, 'GET /api/tasks') as { tasks: TaskSummary[] };
      allTasks = tasksBody.tasks ?? [];

      for (const t of allTasks) {
        const runsRes = await fetch(`${baseUrl}/api/tasks/runs?id=${encodeURIComponent(t.id)}`, {
          headers: apiHeaders(),
        });
        const runsBody = await readJsonSafe(runsRes, `GET /api/tasks/runs?id=${t.id}`) as { runs: RunSummary[] };
        runsByTask.set(t.id, runsBody.runs ?? []);
      }

      // Query real Pod Evidence and Report rows via drizzle-solid (no .limit() per F-01)
      try {
        const rawEvidences = await db.select().from(evidenceResource).execute();
        evidences = Array.isArray(rawEvidences) ? rawEvidences as Array<Record<string, any>> : [];
      } catch {
        evidences = [];
      }
      try {
        const rawReports = await db.select().from(reportResource).execute();
        reports = Array.isArray(rawReports) ? rawReports as Array<Record<string, any>> : [];
      } catch {
        reports = [];
      }

      const taskSnapshot = allTasks.map((t) => {
        const runs = runsByTask.get(t.id) ?? [];
        return {
          id: t.id,
          agentId: t.agentId,
          agentRole: t.agentRole,
          status: t.status,
          runs: runs.map((r) => ({ id: r.id, status: r.status, error: r.error })),
        };
      });

      const sig = JSON.stringify({
        tasks: taskSnapshot.map((t) => `${t.id}:${t.status}:${t.runs.map((r) => `${r.id}=${r.status}`).join(',')}`),
        evidences: evidences.length,
        reports: reports.length,
      });
      if (sig !== lastProgressSignature) {
        lastProgressSignature = sig;
        logStep('poll_progress', {
          elapsedMs: Date.now() - startedAt,
          taskCount: allTasks.length,
          tasks: taskSnapshot,
          evidenceCount: evidences.length,
          reportCount: reports.length,
          readmeExists: fs.existsSync(readmePath),
          deliverableExists: fs.existsSync(deliverablePath),
        });
      }

      // Fail fast on failed runs with full step diagnostics
      for (const t of allTasks) {
        const runs = runsByTask.get(t.id) ?? [];
        const failedRun = runs.find((r) => r.status === 'failed');
        if (failedRun) {
          let steps: unknown[] = [];
          try {
            const stepsRes = await fetch(`${baseUrl}/api/tasks/steps?id=${encodeURIComponent(failedRun.id)}`, {
              headers: apiHeaders(),
            });
            const stepsBody = await readJsonSafe(stepsRes, 'GET /api/tasks/steps');
            steps = stepsBody.steps ?? [];
          } catch {
            // ignore step fetch error
          }
          throw new Error(
            `Run ${failedRun.id} (task ${t.id}, agentId=${t.agentId ?? 'unknown'}) failed: ${failedRun.error ?? 'unknown error'}\nSteps: ${JSON.stringify(steps, null, 2)}`,
          );
        }
      }

      const acceptedReport = reports.find((r) =>
        String(r.outcome ?? '') === 'accepted' && normalizeStringArray(r.evidence).length >= 1,
      );
      const allRunsTerminal = allTasks.length >= 3 && allTasks.every((t) => {
        const runs = runsByTask.get(t.id) ?? [];
        return runs.length > 0 && runs.every((r) => r.status === 'completed');
      });

      if (acceptedReport && evidences.length >= 1 && fs.existsSync(deliverablePath) && allRunsTerminal) {
        break;
      }

      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    }

    // 8. Final Hard Assertions (Filesystem + Real Pod + TaskCredential)
    const readmeContent = fs.readFileSync(readmePath, 'utf8');
    assert(
      readmeContent.includes('STATUS: VERIFIED_BY_XPOD_SUPERAGENT'),
      `README.md mismatch. Actual content: ${JSON.stringify(readmeContent)}`,
    );

    assert(fs.existsSync(deliverablePath), 'DELIVERABLE.txt was not created by Worker');
    const deliverableContent = fs.readFileSync(deliverablePath, 'utf8');
    assert(
      deliverableContent.includes('XPOD_NATIVE_SUPERAGENT_OK'),
      `DELIVERABLE.txt mismatch. Actual content: ${JSON.stringify(deliverableContent)}`,
    );

    // Identify child worker task(s) & run(s)
    const workerTasks = allTasks.filter((t) => t.id !== rootTaskId && t.agentRole === 'worker');
    const reviewTasks = allTasks.filter((t) => t.id !== rootTaskId && t.agentRole === 'superagent');
    assert(workerTasks.length >= 1, `Expected >= 1 worker task, found ${workerTasks.length}`);
    assert(reviewTasks.length >= 1, `Expected >= 1 reverse-wake superagent review task, found ${reviewTasks.length}`);

    const workerRunIds = new Set(
      workerTasks.flatMap((t) => (runsByTask.get(t.id) ?? []).map((r) => r.id)),
    );
    const workerEvidences = evidences.filter((ev) => {
      const evRun = String(ev.run ?? '');
      return Array.from(workerRunIds).some((runId) => evRun.includes(runId) || runId.includes(evRun));
    });
    assert(
      workerEvidences.length >= 1,
      `Expected >= 1 Pod evidenceResource linked to worker run (${[...workerRunIds].join(', ')}), got ${JSON.stringify(evidences)}`,
    );

    const acceptedReports = reports.filter((r) =>
      String(r.outcome ?? '') === 'accepted' && normalizeStringArray(r.evidence).length >= 1,
    );
    assert(
      acceptedReports.length >= 1,
      `Expected >= 1 Pod reportResource with outcome="accepted" and evidence.length >= 1, got ${JSON.stringify(reports)}`,
    );

    // Verify TaskCredential was actually leased and used (SEC-2 unattended path)
    const credsListRes = await session.fetch(`${baseUrl}/api/ai/task-credentials`, {
      headers: { Accept: 'application/json' },
    });
    const credsListBody = await readJsonSafe(credsListRes, 'GET /api/ai/task-credentials') as {
      data?: Array<{ credentialRef: string; status: string; lastUsedAt?: string | null }>;
    };
    const activeCred = (credsListBody.data ?? []).find((c) => c.credentialRef === credentialRef);
    assert(activeCred && activeCred.status === 'active', 'TaskCredential missing or not active');
    assert(
      typeof activeCred.lastUsedAt === 'string' && activeCred.lastUsedAt.length > 0,
      `Expected TaskCredential.lastUsedAt to be recorded after unattended runs, got ${JSON.stringify(activeCred)}`,
    );

    logStep('LIVE_SUPERAGENT_E2E_PASSED', {
      totalDurationMs: Date.now() - startedAt,
      targetModel,
      credentialRef,
      credentialLastUsedAt: activeCred.lastUsedAt,
      rootTaskId,
      rootRunId,
      workerTasks: workerTasks.map((t) => ({
        id: t.id,
        agentId: t.agentId,
        status: t.status,
        runIds: (runsByTask.get(t.id) ?? []).map((r) => r.id),
      })),
      reviewTasks: reviewTasks.map((t) => ({
        id: t.id,
        agentId: t.agentId,
        status: t.status,
        runIds: (runsByTask.get(t.id) ?? []).map((r) => r.id),
      })),
      readmeContent: readmeContent.trim(),
      deliverableContent: deliverableContent.trim(),
      evidences: workerEvidences.map((ev) => ({
        id: ev.id ?? ev['@id'],
        run: ev.run,
        task: ev.task,
        outcome: ev.outcome,
        evidenceKind: ev.evidenceKind,
      })),
      reports: acceptedReports.map((r) => ({
        id: r.id ?? r['@id'],
        task: r.task,
        run: r.run,
        outcome: r.outcome,
        status: r.status,
        evidence: normalizeStringArray(r.evidence),
        summary: r.summary,
      })),
    });
  } finally {
    await stack.stop().catch(() => undefined);
    qleverRuntimeFixture.cleanup();
    fs.rmSync(ACCEPTANCE_ROOT, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error('LIVE_SUPERAGENT_E2E_FAILED:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
