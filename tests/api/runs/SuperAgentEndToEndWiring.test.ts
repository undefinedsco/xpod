import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { DataFactory, Parser, Store, Writer, type Quad } from 'n3';
import { QueryEngine } from '@comunica/query-sparql-solid';
import { createContainer, asValue, InjectionMode } from 'awilix';
import * as pi from '@earendil-works/pi-coding-agent';
import {
  EvidenceKind,
  ReportKind,
  ReportOutcome,
  ReportStatus,
  deliveryResource,
  reportResource,
} from '@undefineds.co/models';
import { AesInvocationTokenCodec } from '../../../src/api/ai-gateway/auth/InvocationTokenCodec';
import { AiConnectionsInvocationKeyIssuer } from '../../../src/api/ai-gateway/auth/AiConnectionsInvocationKeyIssuer';
import { PodChatKitStore } from '../../../src/api/chatkit/pod-store';
import { ChatKitService } from '../../../src/api/chatkit/service';
import { InMemoryStore, type StoreContext } from '../../../src/api/chatkit/store';
import { registerCommonServices } from '../../../src/api/container/common';
import {
  createPodAgentProfileResolver,
  mergeAgentProfileIntoRuntimeConfig,
  resolvePodAgentProfileForRun,
} from '../../../src/api/runs/AgentProfileResolver';
import { resolveAgentConfig } from '../../../src/agents/config/resolve';
import type { AgentRuntimeEvent } from '../../../src/api/runs/AgentRuntimeTypes';
import {
  advanceCausalChain,
  CausalChainError,
  createRootCausalChain,
} from '../../../src/api/runs/CausalChain';
import { InlineRunExecutionBackend } from '../../../src/api/runs/InlineRunExecutionBackend';
import { PiAgentRuntimeDriver } from '../../../src/api/runs/PiAgentRuntimeDriver';
import type { RunExecutionInput } from '../../../src/api/runs/RunExecutionBackend';
import { RunStatus } from '../../../src/api/runs/schema';
import { recordIndependentOpinion } from './recordIndependentOpinion';
import { SuperAgentHost } from '../../../src/api/runs/SuperAgentHost';
import {
  SUPERAGENT_CANCEL_TASK_RUN_TOOL,
  SUPERAGENT_DISPATCH_WORKER_TASK_TOOL,
  SUPERAGENT_GET_TASK_RUN_RESULT_TOOL,
  SUPERAGENT_LIST_TASKS_TOOL,
  SUPERAGENT_SUBMIT_REVIEW_REPORT_TOOL,
} from '../../../src/api/runs/SuperAgentTools';
import {
  TaskAuthBindingKind,
  TaskAuthBindingService,
  TaskAuthBindingStatus,
} from '../../../src/api/tasks/TaskAuthBinding';
import { TASK_CREDENTIAL_REF_PREFIX } from '../../../src/api/tasks/TaskCredentialStore';
import { TaskTriggerKind } from '../../../src/api/tasks/schema';
import { TaskService } from '../../../src/api/tasks/TaskService';
import type { SolidFS } from '../../../src/solidfs';

async function commitWorkerReview(
  store: PodChatKitStore, host: SuperAgentHost<StoreContext>, context: StoreContext, taskId: string,
  findings: string[], deliveryIds: () => string[],
) {
  const target = await host.getTaskRunResult({ taskId, storeContext: context });
  expect(target.latestRun?.status).toBe(RunStatus.COMPLETED);
  const runId = target.latestRun!.runId;
  const parentId = (await store.loadTask(taskId, context)).metadata!.parentTaskId as string;
  const parentRuns = await store.listRuns({ task: parentId }, context);
  const original = parentRuns.find(run => run.task === parentId)!;
  expect(original).toBeDefined();
  // Committed controller/reviewer fixtures exercise the real conditional review protocol.
  // The target remains the real, completed Pi Worker execution.
  const controllerId = original.id.replace(/#[^#]+$/, '#review_controller');
  await store.saveRun({ ...original, id: controllerId, status: RunStatus.RUNNING,
    completedAt: undefined, metadata: { agentRole: 'superagent', agentId: 'superagent' },
  }, context);
  const { reviewerId, evidenceDigest, evidence } = await recordIndependentOpinion(
    store, host, context, controllerId, taskId, runId,
  );
  expect(evidence.snapshot.evidenceIds.length).toBeGreaterThan(0);
  const decision = {
    taskId, runId, reviewerRunId: reviewerId, callerRunId: controllerId,
    reviewerAgentId: 'superagent', verdict: 'approved' as const, reportOutcome: ReportOutcome.ACCEPTED,
    summary: 'Worker output and Pod Evidence independently verified.',
    causalChain: createRootCausalChain({ rootTriggerId: 'review', agentId: 'superagent' }),
    evidenceIds: evidence.snapshot.evidenceIds, findings, nextAction: 'deliver_to_user', storeContext: context,
  };
  // Claim and reviewer authorization persist one runtime-intent Delivery before publication.
  const controls = deliveryIds();
  expect(controls).toHaveLength(1);
  const report = await host.submitReviewReport(decision);
  expect(deliveryIds()).toEqual(controls);
  expect(await host.submitReviewReport(decision)).toEqual(report);
  expect(deliveryIds()).toEqual(controls);
  expect(await host.currentReview(report.reportId, context)).toMatchObject({
    reviewerRun: reviewerId, evidenceDigest, actor: 'urn:xpod:agent:superagent',
    reviewer: 'urn:xpod:agent:independent-reviewer', metadata: { opinion: 'approved' },
  });
}

const TEST_ROOT = path.join(process.cwd(), '.test-data', 'superagent-e2e-wiring');
const IDP_ORIGIN = 'https://id.example/';
const WEB_ID = `${IDP_ORIGIN}alice/profile/card#me`;
const POD_URL = 'https://storage.example/alice/';
const TASK_CREDENTIAL_REF = `${TASK_CREDENTIAL_REF_PREFIX}superagent_e2e_grant_1`;

interface CapturedChatCompletionRequest {
  authorization?: string;
  model?: string;
  messages: Array<Record<string, any>>;
  toolNames: string[];
}

interface MockGatewayScriptResponse {
  text?: string;
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
}

/**
 * Hermetic in-memory Solid Pod supporting both RDF Turtle / SPARQL queries (via
 * n3.Store + Comunica) and Markdown profile documents (`/agents/<id>/AGENTS.md`).
 */
function createInMemorySolidPod(seedDocuments: {
  turtle?: Record<string, string>;
  markdown?: Record<string, string>;
} = {}) {
  const store = new Store();
  const engine = new QueryEngine();
  const markdownDocs = new Map<string, string>(Object.entries(seedDocuments.markdown ?? {}));

  for (const [docUrl, ttl] of Object.entries(seedDocuments.turtle ?? {})) {
    const graphNode = DataFactory.namedNode(docUrl);
    const parsed = new Parser({ baseIRI: docUrl }).parse(ttl);
    for (const quad of parsed) {
      store.addQuad(DataFactory.quad(quad.subject, quad.predicate, quad.object, graphNode));
    }
  }

  const parsePrefixBlock = (sparql: string): string => sparql
    .split('\n')
    .filter((line) => /^\s*(PREFIX|BASE)\s+/i.test(line))
    .join('\n');

  const applySparqlUpdate = (docUrl: string, body: string): void => {
    const prefixes = parsePrefixBlock(body);
    const graphNode = DataFactory.namedNode(docUrl);

    const deleteWhereRegex = /DELETE\s+WHERE\s*\{([\s\S]*?)\}/gi;
    for (const match of body.matchAll(deleteWhereRegex)) {
      const clause = match[1] ?? '';
      const tripleMatch = clause.match(/<([^>]+)>\s+<([^>]+)>\s+\?\w+/);
      if (tripleMatch) {
        const subject = DataFactory.namedNode(tripleMatch[1]);
        const predicate = DataFactory.namedNode(tripleMatch[2]);
        const existing = store.getQuads(subject, predicate, null, graphNode);
        store.removeQuads(existing);
      }
    }

    const extractBlockQuads = (keyword: 'DELETE' | 'INSERT'): Quad[] => {
      const quads: Quad[] = [];
      const regex = new RegExp(`${keyword}\\s+DATA\\s*\\{`, 'gi');
      let match: RegExpExecArray | null;
      while ((match = regex.exec(body)) !== null) {
        let depth = 1;
        let idx = match.index + match[0].length;
        const start = idx;
        while (idx < body.length && depth > 0) {
          if (body[idx] === '{') depth += 1;
          else if (body[idx] === '}') depth -= 1;
          idx += 1;
        }
        let inner = body.slice(start, idx - 1).trim();
        const graphMatch = inner.match(/^GRAPH\s+<[^>]+>\s*\{([\s\S]*)\}\s*$/i);
        if (graphMatch) {
          inner = graphMatch[1].trim();
        }
        if (!inner) continue;
        const ttl = `${prefixes}\n${inner}`.replace(/PREFIX\s+([a-zA-Z0-9_-]*):\s*<([^>]+)>/gi, '@prefix $1: <$2> .');
        const parsed = new Parser({ baseIRI: docUrl }).parse(ttl);
        quads.push(...parsed);
      }
      return quads;
    };

    for (const quad of extractBlockQuads('DELETE')) {
      store.removeQuads(store.getQuads(quad.subject, quad.predicate, quad.object, graphNode));
    }
    for (const quad of extractBlockQuads('INSERT')) {
      store.addQuad(DataFactory.quad(quad.subject, quad.predicate, quad.object, graphNode));
    }
  };

  const serializeDocument = (docUrl: string): string => {
    const quads = store.getQuads(null, null, null, DataFactory.namedNode(docUrl))
      .map((q) => DataFactory.quad(q.subject, q.predicate, q.object));
    return new Writer({ format: 'text/turtle' }).quadsToString(quads);
  };

  const strongEtag = (content: string): string =>
    `"${crypto.createHash('sha256').update(content).digest('hex').slice(0, 16)}"`;

  const getHeader = (headers: HeadersInit | undefined, name: string): string | undefined => {
    if (!headers) return undefined;
    if (headers instanceof Headers) return headers.get(name) ?? undefined;
    if (Array.isArray(headers)) {
      const found = headers.find(([key]) => key.toLowerCase() === name.toLowerCase());
      return found?.[1];
    }
    const foundKey = Object.keys(headers).find((key) => key.toLowerCase() === name.toLowerCase());
    return foundKey ? String((headers as Record<string, unknown>)[foundKey]) : undefined;
  };

  const serializeSparqlBindings = async (query: string) => {
    const view = new Store(
      store.getQuads(null, null, null, null).map((q) => DataFactory.quad(q.subject, q.predicate, q.object)),
    );
    const stream = await engine.queryBindings(query, { sources: [view] });
    const rows = await stream.toArray();
    const vars = new Set<string>();
    const bindings: Array<Record<string, unknown>> = [];

    for (const row of rows) {
      const entry: Record<string, unknown> = {};
      for (const [key, term] of row) {
        const varName = key.value;
        vars.add(varName);
        if (term.termType === 'NamedNode') {
          entry[varName] = { type: 'uri', value: term.value };
        } else if (term.termType === 'BlankNode') {
          entry[varName] = { type: 'bnode', value: term.value };
        } else if (term.termType === 'Literal') {
          entry[varName] = {
            type: 'literal',
            value: term.value,
            ...(term.datatype ? { datatype: term.datatype.value } : {}),
            ...(term.language ? { 'xml:lang': term.language } : {}),
          };
        }
      }
      bindings.push(entry);
    }

    return {
      head: { vars: [...vars] },
      results: { bindings },
    };
  };

  const podFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();

    if (url.startsWith(IDP_ORIGIN)) {
      return new Response('Forbidden IdP access', { status: 403 });
    }

    if (markdownDocs.has(url) && (method === 'GET' || method === 'HEAD')) {
      return new Response(method === 'HEAD' ? null : markdownDocs.get(url)!, {
        status: 200,
        headers: { 'content-type': 'text/markdown' },
      });
    }

    if (url.includes('/-/sparql')) {
      const parsedUrl = new URL(url);
      const query = method === 'GET'
        ? (parsedUrl.searchParams.get('query') ?? '')
        : String(init?.body ?? '');
      if (!query.trim()) {
        return new Response(JSON.stringify({ head: { vars: [] }, results: { bindings: [] } }), {
          status: 200,
          headers: { 'content-type': 'application/sparql-results+json' },
        });
      }
      const result = await serializeSparqlBindings(query);
      return new Response(JSON.stringify(result), {
        status: 200,
        headers: { 'content-type': 'application/sparql-results+json' },
      });
    }

    if (method === 'PATCH') {
      const ifMatch = getHeader(init?.headers, 'if-match');
      if (ifMatch) {
        const currentEtag = strongEtag(serializeDocument(url));
        if (ifMatch !== currentEtag && ifMatch !== '*') {
          return new Response('Precondition Failed', { status: 412 });
        }
      }
      applySparqlUpdate(url, String(init?.body ?? ''));
      return new Response(null, {
        status: 204,
        headers: { etag: strongEtag(serializeDocument(url)) },
      });
    }

    if (method === 'PUT') {
      if (getHeader(init?.headers, 'if-none-match') === '*' && serializeDocument(url).trim()) {
        return new Response('Precondition Failed', { status: 412 });
      }
      const ifMatch = getHeader(init?.headers, 'if-match');
      if (ifMatch) {
        const currentEtag = strongEtag(serializeDocument(url));
        if (ifMatch !== currentEtag && ifMatch !== '*') {
          return new Response('Precondition Failed', { status: 412 });
        }
      }
      const graphNode = DataFactory.namedNode(url);
      store.removeQuads(store.getQuads(null, null, null, graphNode));
      const body = String(init?.body ?? '');
      if (body.trim()) {
        const parsed = new Parser({ baseIRI: url }).parse(body);
        for (const quad of parsed) {
          store.addQuad(DataFactory.quad(quad.subject, quad.predicate, quad.object, graphNode));
        }
      }
      return new Response(null, {
        status: 201,
        headers: { etag: strongEtag(serializeDocument(url)) },
      });
    }

    if (method === 'HEAD') {
      const ttl = serializeDocument(url);
      if (!ttl.trim()) {
        return new Response(null, { status: 404 });
      }
      return new Response(null, {
        status: 200,
        headers: { 'content-type': 'text/turtle', etag: strongEtag(ttl) },
      });
    }

    if (method === 'GET') {
      const ttl = serializeDocument(url);
      if (!ttl.trim()) {
        return new Response('Not Found', { status: 404 });
      }
      return new Response(ttl, {
        status: 200,
        headers: { 'content-type': 'text/turtle', etag: strongEtag(ttl) },
      });
    }

    return new Response(null, { status: 405 });
  });

  return { store, podFetch };
}

/**
 * Hermetic local OpenAI-compatible SSE HTTP gateway so real Pi SDK HTTP calls
 * execute end-to-end without touching external networks.
 */
async function startScriptedOpenAiGateway(
  responder: (req: CapturedChatCompletionRequest) => MockGatewayScriptResponse,
) {
  const requests: CapturedChatCompletionRequest[] = [];
  let seq = 0;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => {
      if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'Not found' }));
        return;
      }

      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        model?: string;
        messages?: Array<Record<string, any>>;
        tools?: Array<{ function?: { name?: string } }>;
      };
      const captured: CapturedChatCompletionRequest = {
        authorization: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
        model: body.model,
        messages: body.messages ?? [],
        toolNames: (body.tools ?? [])
          .map((tool) => tool.function?.name)
          .filter((name): name is string => typeof name === 'string'),
      };
      requests.push(captured);

      const reply = responder(captured);
      seq += 1;
      const completionId = `chatcmpl-test-${seq}`;
      const model = body.model ?? 'kimi-k3';

      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');

      const writeChunk = (delta: Record<string, unknown>, finishReason: string | null) => {
        const payload = {
          id: completionId,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        };
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      };

      if (reply.toolCalls && reply.toolCalls.length > 0) {
        writeChunk({
          role: 'assistant',
          content: null,
          tool_calls: reply.toolCalls.map((call, index) => ({
            index,
            id: call.id,
            type: 'function',
            function: {
              name: call.name,
              arguments: JSON.stringify(call.arguments),
            },
          })),
        }, null);
        writeChunk({}, 'tool_calls');
      } else {
        writeChunk({ role: 'assistant', content: reply.text ?? 'OK' }, null);
        writeChunk({}, 'stop');
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind scripted OpenAI gateway');
  }

  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    close: async () => {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    },
  };
}

/**
 * Copy-on-write test SolidFS backed by a canonical workspace directory:
 * edits happen in a staging dir and are ONLY promoted to canonicalDir on `commit()`.
 */
function createStagedTestSolidFs(canonicalDir: string) {
  const stagingRoot = fs.mkdtempSync(path.join(TEST_ROOT, 'staging-'));
  const commit = vi.fn(async (stagingDir: string) => {
    for (const entry of fs.readdirSync(stagingDir)) {
      fs.copyFileSync(path.join(stagingDir, entry), path.join(canonicalDir, entry));
    }
  });
  const rollback = vi.fn(async (stagingDir: string) => {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  });

  const solidfs: SolidFS = {
    prepare: async (input) => {
      const stagingDir = fs.mkdtempSync(path.join(stagingRoot, 'run-'));
      for (const entry of fs.readdirSync(canonicalDir)) {
        const src = path.join(canonicalDir, entry);
        if (fs.statSync(src).isFile()) {
          fs.copyFileSync(src, path.join(stagingDir, entry));
        }
      }
      const manifest = { workspace: input.workspace, cwd: stagingDir, projection: 'copy' as const, entries: [] };
      return {
        cwd: stagingDir,
        manifest,
        commit: async () => {
          await commit(stagingDir);
          return manifest;
        },
        rollback: async () => {
          await rollback(stagingDir);
        },
      };
    },
  };

  return { solidfs, commit, rollback };
}

function flattenMessageText(message: Record<string, any> | undefined): string {
  if (!message) return '';
  if (typeof message.content === 'string') return message.content;
  if (Array.isArray(message.content)) {
    return message.content
      .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
      .join('\n');
  }
  return '';
}

async function waitForCondition(predicate: () => Promise<boolean> | boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

describe('SuperAgent End-to-End Native Xpod Container Wiring', () => {
  afterAll(() => {
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  });

  it('runs the complete SuperAgent loop through Pod profile, Pi SDK, SEC-2 xpod_inv_v1, Worker write + approval-pause safety, Evidence persistence, reverse wake, and Pod Report', async () => {
    fs.mkdirSync(TEST_ROOT, { recursive: true });
    const canonicalWorkspaceDir = fs.mkdtempSync(path.join(TEST_ROOT, 'workspace-'));
    const workspaceRef = pathToFileURL(canonicalWorkspaceDir).href;

    const superAgentMetaTurtle = `@prefix udfs: <https://undefineds.co/ns#>.
@prefix foaf: <http://xmlns.com/foaf/0.1/>.
@prefix dcterms: <http://purl.org/dc/terms/>.

<${POD_URL}agents/superagent/.meta#config> a udfs:AgentConfig;
  foaf:name "SuperAgent";
  dcterms:description "Plan-mode orchestrator";
  udfs:runtimeKind "pi";
  udfs:agentRole "superagent";
  udfs:model "kimi-k3";
  udfs:permissionMode "default";
  udfs:allowedTool "read", "grep", "find", "ls";
  udfs:enabled "true".
`;
    const superAgentInstructions = '# SuperAgent Pod Profile\n\nYou are the canonical Pod SuperAgent orchestrator. Never edit files directly; delegate to workers and submit review reports.';

    const pod = createInMemorySolidPod({
      turtle: {
        [`${POD_URL}agents/superagent/.meta`]: superAgentMetaTurtle,
      },
      markdown: {
        [`${POD_URL}agents/superagent/AGENTS.md`]: superAgentInstructions,
      },
    });

    const podStore = new PodChatKitStore({
      podAccess: {
        getPodFetch: async (owner) => (owner === WEB_ID ? pod.podFetch as unknown as typeof fetch : undefined),
      },
      podBaseUrlResolver: async (owner) => (owner === WEB_ID ? POD_URL : undefined),
    });

    const taskAuthBindingService = new TaskAuthBindingService<StoreContext>({
      repository: podStore,
      taskCredentials: {
        forRef: async ({ credentialRef, ownerWebId }) => (
          credentialRef === TASK_CREDENTIAL_REF && ownerWebId === WEB_ID
            ? {
              credentialRef: TASK_CREDENTIAL_REF,
              version: 3,
              clientId: 'task-client-id',
              clientSecret: 'never-leak-this-secret',
            }
            : undefined
        ),
      },
    });

    const codec = new AesInvocationTokenCodec({
      active: { kid: 'test-k1', secret: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef' },
    });

    const gateway = await startScriptedOpenAiGateway((req) => {
      const systemText = flattenMessageText(req.messages.find((m) => m.role === 'system'));
      const userMessages = req.messages.filter((m) => m.role === 'user');
      const lastUserText = flattenMessageText(userMessages[userMessages.length - 1]);
      const toolMessages = req.messages.filter((m) => m.role === 'tool');
      const lastTool = toolMessages[toolMessages.length - 1];
      const lastMessage = req.messages[req.messages.length - 1];

      const isSuperAgentCall = req.toolNames.includes(SUPERAGENT_DISPATCH_WORKER_TASK_TOOL);

      if (isSuperAgentCall) {
        // SuperAgent review turn after reverse wake:
        if (lastUserText.includes('xpod report submit') || lastUserText.includes('submit_review_report')) {
          if (lastMessage?.role === 'tool') {
            const parsed = JSON.parse(flattenMessageText(lastTool));
            expect(parsed.evidences?.length).toBeGreaterThan(0);
            expect(parsed.latestRun?.status).toBe(RunStatus.COMPLETED);
            return { text: 'Worker evidence received; independent review and current-controller submission required.' };
          }

          const taskMatch = lastUserText.match(/task "([^"]+)"/);
          const runMatch = lastUserText.match(/\(run "([^"]+)"\)/);
          return {
            toolCalls: [{
              id: 'call_sa_get_result',
              name: SUPERAGENT_GET_TASK_RUN_RESULT_TOOL,
              arguments: {
                taskId: taskMatch?.[1] ?? '',
                ...(runMatch?.[1] ? { runId: runMatch[1] } : {}),
              },
            }],
          };
        }

        // SuperAgent initial dispatch turn:
        if (lastMessage?.role === 'tool') {
          return { text: 'Dispatched worker-coder for implementation.' };
        }
        return {
          toolCalls: [{
            id: 'call_sa_dispatch_1',
            name: SUPERAGENT_DISPATCH_WORKER_TASK_TOOL,
            arguments: {
              title: 'Create greeting artifact',
              instruction: 'Write hello-superagent.txt with greeting text.',
              targetAgentId: 'worker-coder',
              contextRefs: ['hello-superagent.txt'],
            },
          }],
        };
      }

      // Approval-pause Worker scenario:
      if (lastUserText.includes('guarded.txt')) {
        if (toolMessages.length === 0) {
          return {
            toolCalls: [{
              id: 'call_worker_write_guarded',
              name: 'write',
              arguments: {
                path: 'guarded.txt',
                content: 'UNAPPROVED_CHANGE_MUST_NOT_COMMIT\n',
              },
            }],
          };
        }
        return {
          toolCalls: [{
            id: 'call_worker_req_approval',
            name: 'request_approval',
            arguments: {
              target: `${POD_URL}workspace/guarded.txt`,
              action: 'http://www.w3.org/ns/odrl/2/write',
              risk: 'high',
              description: 'Confirm writing guarded.txt into workspace',
            },
          }],
        };
      }

      // Normal Worker scenario: write file then finish cleanly.
      if (lastMessage?.role === 'tool') {
        return { text: 'Worker wrote hello-superagent.txt cleanly.' };
      }
      return {
        toolCalls: [{
          id: 'call_worker_write_hello',
          name: 'write',
          arguments: {
            path: 'hello-superagent.txt',
            content: `Created by worker-coder (${systemText ? 'profiled' : 'default'})\n`,
          },
        }],
      };
    });

    try {
      const invocationKeyIssuer = new AiConnectionsInvocationKeyIssuer({
        codec,
        deployment: 'local',
        baseUrl: gateway.baseUrl,
        audience: new URL(gateway.baseUrl).origin,
        issuer: new URL(gateway.baseUrl).origin,
        resolveModel: async () => 'kimi-k3',
      });

      const stagedFs = createStagedTestSolidFs(canonicalWorkspaceDir);
      const agentProfileResolver = createPodAgentProfileResolver({
        podAccess: {
          getPodFetch: async (owner) => (owner === WEB_ID ? pod.podFetch as unknown as typeof fetch : undefined),
        },
        podBaseUrlResolver: async (owner) => (owner === WEB_ID ? POD_URL : undefined),
      });

      const reverseWakeRecords: Array<{ taskId: string; runId?: string; evidenceIds: string[] }> = [];
      let taskService!: TaskService<StoreContext>;

      const superAgentHost = new SuperAgentHost<StoreContext>({
        store: podStore,
        getTaskService: () => taskService,
        resolveRunContext: async (bindingId, ctx) => taskAuthBindingService.resolveRunContext(bindingId, ctx),
        dispatchInBackground: true,
        wakeInBackground: true,
        onReverseWake: (_req, created) => {
          reverseWakeRecords.push(created);
        },
      });

      const runtimeDriver = new PiAgentRuntimeDriver({
        piSdk: pi,
        solidfs: stagedFs.solidfs,
        solidfsProjection: 'copy',
        resolveCustomTools: superAgentHost.createCustomToolsResolver(),
      });

      const runBackend = new InlineRunExecutionBackend({
        runtimeDriver,
        durableDelivery: false,
        executeInline: true,
        onRunFinished: async (event, ctx) => {
          await superAgentHost.handleRunFinished(event, ctx);
        },
      });

      taskService = new TaskService<StoreContext>({
        store: podStore,
        executionBackend: runBackend,
        aiConnectionInvocationKeyIssuer: invocationKeyIssuer,
        requireAiConnectionsInvocationKeyIssuer: true,
        agentProfileResolver,
      });

      const callerContext: StoreContext = {
        userId: WEB_ID,
        podUrl: POD_URL,
        auth: {
          type: 'solid',
          webId: WEB_ID,
          accountId: WEB_ID,
        },
      };
      const boundContext = await taskAuthBindingService.resolveRunContext(TASK_CREDENTIAL_REF, callerContext);
      expect(boundContext).toBeDefined();

      const authBinding = {
        id: TASK_CREDENTIAL_REF,
        kind: TaskAuthBindingKind.SOLID_CLIENT_CREDENTIALS,
        webId: WEB_ID,
        clientId: 'task-client-id',
        status: TaskAuthBindingStatus.ACTIVE,
        createdAt: Math.floor(Date.now() / 1000),
      };

      // =====================================================================
      // 1. Trigger root SuperAgent task -> dispatches Worker -> Worker writes
      //    file -> Evidence auto-persisted -> Reverse Wake -> Review Report!
      // =====================================================================
      const rootChain = createRootCausalChain({
        rootTriggerId: 'trig-e2e-native',
        agentId: 'superagent',
        maxHops: 6,
      });

      const rootResult = await taskService.createTask({
        title: 'Root SuperAgent orchestration task',
        prompt: 'Coordinate greeting artifact creation via a worker.',
        workspace: workspaceRef,
        runner: 'pi:pi',
        triggerKind: TaskTriggerKind.ONCE,
        authBinding,
        agentId: 'superagent',
        causalChain: rootChain,
      }, boundContext!);

      expect(rootResult.run?.error).toBeUndefined();
      expect(rootResult.run?.status).toBe(RunStatus.COMPLETED);

      // Wait for the Worker and reverse wake, then publish the independently reviewed decision.
      await waitForCondition(() => reverseWakeRecords.length === 1, 20_000);
      await waitForCondition(async () =>
        (await podStore.loadRun(reverseWakeRecords[0].runId!, boundContext!)).status === RunStatus.COMPLETED);
      const terminalEvidence = await podStore.listEvidence(boundContext!);
      const rdfType = DataFactory.namedNode('http://www.w3.org/1999/02/22-rdf-syntax-ns#type');
      const deliveryType = DataFactory.namedNode(deliveryResource.config.type as string);
      const deliveryIds = () => pod.store.getQuads(null, rdfType, deliveryType, null).map(q => q.subject.value).sort();
      await commitWorkerReview(podStore, superAgentHost, boundContext!, terminalEvidence[0].task!,
        ['hello-superagent.txt verified in workspace', 'SEC-2 xpod_inv_v1 key verified'], deliveryIds);

      // Verify Pod /agents/superagent/AGENTS.md was actually loaded into SuperAgent's Pi system prompt!
      const superAgentRequests = gateway.requests.filter((r) => r.toolNames.includes(SUPERAGENT_DISPATCH_WORKER_TASK_TOOL));
      const workerRequests = gateway.requests.filter((r) => !r.toolNames.includes(SUPERAGENT_DISPATCH_WORKER_TASK_TOOL));
      expect(superAgentRequests.length).toBeGreaterThanOrEqual(4);
      expect(workerRequests.length).toBeGreaterThanOrEqual(2);

      for (const saReq of superAgentRequests) {
        const systemPrompt = flattenMessageText(saReq.messages.find((m) => m.role === 'system'));
        expect(systemPrompt).toContain('canonical Pod SuperAgent orchestrator');
        // SuperAgent MUST stay strictly read-only (plan mode) even though .meta asked for "default"!
        expect(saReq.toolNames).not.toContain('write');
        expect(saReq.toolNames).not.toContain('edit');
        expect(saReq.toolNames).not.toContain('bash');
        expect(saReq.toolNames).toEqual(expect.arrayContaining([
          'request_approval',
          SUPERAGENT_DISPATCH_WORKER_TASK_TOOL,
          SUPERAGENT_GET_TASK_RUN_RESULT_TOOL,
          SUPERAGENT_SUBMIT_REVIEW_REPORT_TOOL,
          SUPERAGENT_LIST_TASKS_TOOL,
          SUPERAGENT_CANCEL_TASK_RUN_TOOL,
        ]));
      }

      // Verify Worker received SEC-2 scoped xpod_inv_v1 key (NEVER sk-) and NO SuperAgent orchestration tools!
      for (const wReq of workerRequests) {
        expect(wReq.authorization).toMatch(/^Bearer xpod_inv_v1\./);
        expect(wReq.authorization).not.toContain('sk-');
        expect(wReq.authorization).not.toContain('never-leak-this-secret');
        const token = wReq.authorization!.slice('Bearer '.length);
        const decoded = codec.decode(token);
        expect(decoded).toBeDefined();
        expect(decoded!.webId).toBe(WEB_ID);
        expect(decoded!.taskCredential).toEqual({
          credentialRef: TASK_CREDENTIAL_REF,
          version: 3,
        });
        expect(wReq.toolNames).toContain('write');
        expect(wReq.toolNames).not.toContain(SUPERAGENT_DISPATCH_WORKER_TASK_TOOL);
        expect(wReq.toolNames).not.toContain(SUPERAGENT_GET_TASK_RUN_RESULT_TOOL);
        expect(wReq.toolNames).not.toContain(SUPERAGENT_SUBMIT_REVIEW_REPORT_TOOL);
        expect(wReq.toolNames).not.toContain(SUPERAGENT_LIST_TASKS_TOOL);
        expect(wReq.toolNames).not.toContain(SUPERAGENT_CANCEL_TASK_RUN_TOOL);
      }

      // Verify Worker file write was committed to the canonical workspace directory!
      const writtenFile = path.join(canonicalWorkspaceDir, 'hello-superagent.txt');
      expect(fs.existsSync(writtenFile)).toBe(true);
      expect(fs.readFileSync(writtenFile, 'utf8')).toContain('Created by worker-coder');

      // Verify Worker terminal Evidence was auto-persisted to the Pod!
      expect(reverseWakeRecords).toHaveLength(1);
      expect(reverseWakeRecords[0].evidenceIds).toHaveLength(1);

      const allEvidences = await podStore.listEvidence(boundContext!);
      expect(allEvidences).toHaveLength(1);
      expect(allEvidences[0]).toMatchObject({
        evidenceKind: EvidenceKind.RUNTIME_LOG,
        actor: 'urn:xpod:agent:worker-coder',
        outcome: 'completed',
      });

      // Verify Evidence persistence is idempotent if handleRunFinished sees the same runId again.
      const workerRunId = allEvidences[0].run!;
      const workerTaskId = allEvidences[0].task!;
      const replayed = await superAgentHost.handleRunFinished({
        runId: workerRunId,
        taskId: workerTaskId,
        parentTaskId: rootResult.task.id,
        threadId: allEvidences[0].thread!,
        status: 'completed',
        agentId: 'worker-coder',
        notifyAgentId: undefined,
        workspace: workspaceRef,
        finishedAt: Math.floor(Date.now() / 1000),
      }, boundContext!);
      expect(replayed.evidenceIds).toEqual([allEvidences[0].id]);
      expect(await podStore.listEvidence(boundContext!)).toHaveLength(1);

      // Verify SuperAgent persisted structured Review Report into Pod via reportResource (NOT deliveryResource)!
      const reports = await podStore.listReports(boundContext!);
      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatchObject({
        reportKind: ReportKind.REVIEW,
        status: ReportStatus.PUBLISHED,
        outcome: ReportOutcome.ACCEPTED,
        reviewer: 'urn:xpod:agent:independent-reviewer',
        evidence: [allEvidences[0].id],
      });
      expect(reports[0].metadata).toMatchObject({
        verdict: 'approved',
        findings: ['hello-superagent.txt verified in workspace', 'SEC-2 xpod_inv_v1 key verified'],
        nextAction: 'deliver_to_user',
      });
      const reportType = DataFactory.namedNode(reportResource.config.type as string);
      const published = pod.store.getQuads(null, rdfType, reportType, null);
      expect(published).toHaveLength(1);
      expect(deliveryIds()).not.toContain(published[0].subject.value);

      // =====================================================================
      // 2. Approval-pause path: Worker writes guarded.txt then calls
      //    request_approval -> MUST NOT commit() prematurely or emit run.finished!
      // =====================================================================
      const commitCountBeforeApproval = stagedFs.commit.mock.calls.length;
      const wakeCountBeforeApproval = reverseWakeRecords.length;
      const evidenceCountBeforeApproval = (await podStore.listEvidence(boundContext!)).length;

      const approvalWorker = await taskService.createTask({
        title: 'Guarded worker task',
        prompt: 'Modify guarded.txt and request owner approval.',
        workspace: workspaceRef,
        runner: 'pi:pi',
        triggerKind: TaskTriggerKind.ONCE,
        authBinding,
        agentId: 'worker-guarded',
        agentRole: 'worker',
        parentTaskId: rootResult.task.id,
        notifyAgentId: 'superagent',
        causalChain: advanceCausalChain(rootChain, 'worker-guarded'),
      }, boundContext!);

      expect(approvalWorker.run?.status).toBe(RunStatus.WAITING_INPUT);
      expect(stagedFs.commit.mock.calls.length).toBe(commitCountBeforeApproval);
      expect(fs.existsSync(path.join(canonicalWorkspaceDir, 'guarded.txt'))).toBe(false);
      expect(reverseWakeRecords.length).toBe(wakeCountBeforeApproval);
      expect((await podStore.listEvidence(boundContext!)).length).toBe(evidenceCountBeforeApproval);

      // Verify getTaskRunResult reports waiting_input and pending approval cleanly!
      const approvalSnapshot = await superAgentHost.getTaskRunResult({
        taskId: approvalWorker.task.id,
        runId: approvalWorker.run?.id,
        storeContext: boundContext!,
      });
      expect(approvalSnapshot.latestRun?.status).toBe(RunStatus.WAITING_INPUT);
      expect(approvalSnapshot.approvals).toHaveLength(1);
      expect(approvalSnapshot.approvals[0]).toMatchObject({
        status: 'pending',
        toolName: 'request_approval',
        target: `${POD_URL}workspace/guarded.txt`,
        risk: 'high',
      });

      // Verify quiet fallback when Pod has no /agents/<agentId>/.meta!
      const missingProfile = await resolvePodAgentProfileForRun('nonexistent-agent', boundContext!, {
        podAccess: {
          getPodFetch: async () => pod.podFetch as unknown as typeof fetch,
        },
        podBaseUrlResolver: async () => POD_URL,
      });
      expect(missingProfile).toBeNull();

      await runBackend.close();
    } finally {
      await gateway.close();
    }
  }, 30_000);

  it('hard-blocks a 10-hop SuperAgent <-> Worker mutual trigger loop at maxHops through SuperAgentHost', async () => {
    const store = new InMemoryStore<StoreContext>();
    const baseContext: StoreContext = {
      userId: WEB_ID,
      auth: {
        type: 'solid',
        webId: WEB_ID,
        clientId: 'loop-client',
        clientSecret: 'loop-secret',
      },
    };
    const authBinding = await new TaskAuthBindingService({ repository: store }).createBinding({ id: 'binding-loop' }, baseContext);
    const workspaceRef = pathToFileURL(process.cwd()).href;

    const executedHops: Array<{ agentId: string; hopCount: number }> = [];
    const blockedErrors: CausalChainError[] = [];
    const MAX_HOPS = 6;
    const ATTEMPTED_ROUNDS = 10;

    let taskService!: TaskService<StoreContext>;
    let superAgentHost!: SuperAgentHost<StoreContext>;

    const runtimeDriver = {
      async *start(input: RunExecutionInput): AsyncIterable<AgentRuntimeEvent> {
        const hop = input.causalChain?.hopCount ?? 0;
        const agent = input.causalChain?.visitedAgents.at(-1) ?? 'unknown';
        executedHops.push({ agentId: agent, hopCount: hop });

        if (input.config.agentRole === 'superagent' && executedHops.length < ATTEMPTED_ROUNDS) {
          const tools = await superAgentHost.createCustomToolsResolver()({
            input,
            role: 'superagent',
            permissionMode: 'plan',
          });
          const dispatch = tools.find((t) => t.name === SUPERAGENT_DISPATCH_WORKER_TASK_TOOL)!;
          const res = await dispatch.execute(
            `dispatch-hop-${hop}`,
            {
              title: `Loop worker from hop ${hop}`,
              instruction: `Run iteration ${hop + 1}`,
              targetAgentId: `worker-iter-${hop + 1}`,
            },
            undefined,
            undefined,
            {} as any,
          );
          const details = res.details as { ok?: boolean; error?: { code?: string } };
          if (!details?.ok && details?.error?.code === 'CAUSAL_CHAIN_MAX_HOPS_EXCEEDED') {
            blockedErrors.push(new CausalChainError('CAUSAL_CHAIN_MAX_HOPS_EXCEEDED', 'Blocked by dispatch_worker_task'));
          }
        }
        yield { type: 'text', text: `hop ${hop} (${agent}) done` };
      },
    };

    superAgentHost = new SuperAgentHost<StoreContext>({
      store,
      getTaskService: () => taskService,
      dispatchInBackground: false,
      wakeInBackground: false,
      onReverseWakeBlocked: (error) => {
        blockedErrors.push(error);
      },
    });

    const backend = new InlineRunExecutionBackend({
      runtimeDriver,
      durableDelivery: false,
      executeInline: true,
      onRunFinished: async (event, ctx) => {
        await superAgentHost.handleRunFinished(event, ctx);
      },
    });

    taskService = new TaskService<StoreContext>({
      store,
      executionBackend: backend,
    });

    const rootChain = createRootCausalChain({
      rootTriggerId: 'trig-10-hop-host',
      agentId: 'superagent',
      maxHops: MAX_HOPS,
    });

    await taskService.createTask({
      title: 'Root ping-pong SuperAgent',
      prompt: 'Start 10-hop loop test',
      workspace: workspaceRef,
      runner: 'pi:pi',
      triggerKind: TaskTriggerKind.ONCE,
      authBinding,
      agentId: 'superagent',
      agentRole: 'superagent',
      causalChain: rootChain,
    }, baseContext);

    // Hops 0 (SA) -> 1 (W) -> 2 (SA) -> 3 (W) -> 4 (SA) -> 5 (W) -> 6 (SA), then hop 7 MUST be hard-blocked!
    expect(executedHops.map((h) => h.hopCount)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(executedHops.length).toBeLessThan(ATTEMPTED_ROUNDS);
    expect(blockedErrors.some((err) => err.code === 'CAUSAL_CHAIN_MAX_HOPS_EXCEEDED')).toBe(true);
  });

  it('resolves superAgentHost, runExecutionBackend, taskService, chatKitService, and agentProfileResolver cleanly in the real Awilix API container without circular dependency errors', () => {
    const container = createContainer({
      injectionMode: InjectionMode.PROXY,
      strict: true,
    });
    container.register({
      config: asValue({
        edition: 'local',
        port: 3001,
        host: '127.0.0.1',
        authMode: 'acp',
        databaseUrl: 'sqlite::memory:',
        corsOrigins: ['*'],
        cssTokenEndpoint: 'http://127.0.0.1:3000/.oidc/token',
        solidBaseUrl: 'http://127.0.0.1:3000/',
        publicUrl: 'http://127.0.0.1:3000/',
      }),
      inngestRuntimeConfig: asValue(undefined),
      podLookupRepo: asValue(undefined),
    });

    registerCommonServices(container as any);

    const agentProfileResolver = container.resolve('agentProfileResolver');
    const superAgentHost = container.resolve('superAgentHost');
    const runExecutionBackend = container.resolve('runExecutionBackend');
    const taskService = container.resolve('taskService');
    const chatKitService = container.resolve('chatKitService');

    expect(typeof agentProfileResolver).toBe('function');
    expect(superAgentHost).toBeInstanceOf(SuperAgentHost);
    expect(runExecutionBackend).toBeInstanceOf(InlineRunExecutionBackend);
    expect(taskService).toBeInstanceOf(TaskService);
    expect(chatKitService).toBeDefined();
  });

  it('fences competing controller handoffs and preserves admission after a stale Task save', async () => {
    const pod = createInMemorySolidPod();
    let rendezvous: { condition: string; writeCount: number; release: () => void; ready: Promise<void> } | undefined;
    const pauseFirstWrite = (condition: 'if-none-match' | 'if-match') => {
      let release!: () => void;
      const ready = new Promise<void>(resolve => { release = resolve; });
      rendezvous = { condition, writeCount: 0, release, ready };
    };
    let rejectedWrites = 0;
    const podFetch: typeof fetch = async (resource, init) => {
      const headers = new Headers(init?.headers);
      const gate = rendezvous;
      if (gate && init?.method === 'PUT' && headers.has(gate.condition) &&
          String(resource).endsWith('/deliveries.ttl') && gate.writeCount < 2) {
        gate.writeCount += 1;
        if (gate.writeCount === 2) gate.release();
        await gate.ready;
      }
      const response = await pod.podFetch(resource, init);
      if (response.status === 412) rejectedWrites += 1;
      return response;
    };
    const makeStore = () => new PodChatKitStore({
      podAccess: { getPodFetch: async () => podFetch },
      podBaseUrlResolver: async () => POD_URL,
    });
    const leftStore = makeStore();
    const rightStore = makeStore();
    const leftContext = await leftStore.createTrustedContext({ webId: WEB_ID, podUrl: POD_URL, fetch: podFetch });
    const rightContext = await rightStore.createTrustedContext({ webId: WEB_ID, podUrl: POD_URL, fetch: podFetch });
    const left = new SuperAgentHost({ store: leftStore, taskService: { createTask: vi.fn() } });
    const right = new SuperAgentHost({ store: rightStore, taskService: { createTask: vi.fn() } });
    const taskId = 'index.ttl#task_superagent_control';
    const createdAt = 1796490000;
    await leftStore.saveTask({
      id: taskId, thread: '', title: 'Portable coordinator', status: 'active',
      prompt: 'Coordinate workers', workspace: POD_URL, runner: 'pi:pi',
      triggerKind: TaskTriggerKind.ONCE, createdAt, updatedAt: createdAt,
    }, leftContext);
    const thread = {
      id: 'task/task_superagent_control/index.ttl#thread_control', parent: taskId, status: { type: 'active' } as const,
      created_at: createdAt, updated_at: createdAt,
    };
    await leftStore.saveThread(thread, leftContext);
    const scope = { taskId, threadId: thread.id };
    const staleTask = await leftStore.loadTask(taskId, leftContext);
    pauseFirstWrite('if-none-match');
    const claims = await Promise.all([
      left.applyControllerOperation({ ...scope, operation: { type: 'claim', instanceId: 'a' } }, leftContext),
      right.applyControllerOperation({ ...scope, operation: { type: 'claim', instanceId: 'other' } }, rightContext),
    ]);
    expect(rejectedWrites).toBe(1);
    expect(claims.map(claim => claim.status).sort()).toEqual(['current', 'refused']);
    const a = claims.find(claim => claim.status === 'current')?.current;
    if (!a) throw new Error('Missing initial controller');
    expect(a.generation).toBe(1);

    const admit = { type: 'admit', from: a, actionId: 'question', action: 'message', digest: '1'.repeat(64) } as const;
    expect(await left.applyControllerOperation({ ...scope, operation: admit }, leftContext))
      .toMatchObject({ status: 'admitted', accepted: a });

    const childId = 'index.ttl#task_mail_worker';
    const childThread = 'task/task_mail_worker/index.ttl#worker_thread';
    const childRun = 'task/task_mail_worker/2026/12/06/runs.ttl#run_worker';
    const workerScope = { webId: WEB_ID, podIri: POD_URL, deviceId: 'mini-worker' };
    await leftStore.saveTask({
      id: childId, thread: childThread, status: 'active', prompt: 'Write the implementation',
      workspace: POD_URL, runner: 'pi:pi', triggerKind: TaskTriggerKind.ONCE,
      metadata: { agentRole: 'worker', parentTaskId: taskId, parentThreadId: thread.id },
      createdAt, updatedAt: createdAt,
    }, leftContext);
    await leftStore.initializeAcceptedRun({
      requireProjection: () => ({
        receipt: { runId: childRun, requestId: 'worker-request', attemptId: 'attempt-worker', targetDeviceId: workerScope.deviceId },
        seed: {
          createdAt, thread: new URL(`.data/${childThread}`, POD_URL).href,
          workspace: POD_URL, runner: 'pi:pi', task: new URL(`.data/task/${childId}`, POD_URL).href,
        },
      }),
      confirmProjectionInitialized: () => {},
    }, childRun, workerScope, leftContext);
    await leftStore.projectRunStatus({
      runId: childRun, version: 1, status: 'running', startedAt: createdAt, updatedAt: createdAt,
    }, { ...workerScope, attemptId: 'attempt-worker' }, leftContext);
    const question = {
      parentTaskId: taskId, parentThreadId: thread.id, from: a,
      runId: childRun, messageId: 'original_question', text: 'Where are the results?',
    };
    const delivery = await left.admitWorkerMessage(question, leftContext);
    expect(delivery).toMatchObject({
      operation: 'send', targetDeviceId: workerScope.deviceId, attemptId: 'attempt-worker', runId: childRun,
    });

    pauseFirstWrite('if-match');
    const moves = await Promise.all([
      left.applyControllerOperation({ ...scope, operation: { type: 'handoff', from: a, to: 'b', operationId: 'to_b' } }, leftContext),
      right.applyControllerOperation({ ...scope, operation: { type: 'handoff', from: a, to: 'c', operationId: 'to_c' } }, rightContext),
    ]);
    expect(rejectedWrites).toBe(2);
    expect(moves.map(move => move.status).sort()).toEqual(['handed-off', 'refused']);
    const winner = moves.find(move => move.status === 'handed-off');
    if (!winner || winner.status !== 'handed-off') throw new Error('Missing committed handoff');
    const current = winner.current;
    expect(current.generation).toBe(2);
    const proof = { type: 'verify', action: 'message', actionId: delivery.actionId, digest: delivery.digest } as const;
    await expect(right.applyControllerOperation({ ...scope, operation: proof }, rightContext))
      .resolves.toEqual({ status: 'verified', current, accepted: a });
    await expect(right.applyControllerOperation({
      ...scope, operation: { ...proof, digest: '0'.repeat(64) },
    }, rightContext)).resolves.toEqual({ status: 'refused', current });
    await expect(left.admitWorkerMessage({ ...question, messageId: 'stale_question' }, leftContext))
      .rejects.toThrow('not admitted');
    await expect(right.admitWorkerMessage({
      ...question, from: current, messageId: 'after_handoff', text: 'Please continue',
    }, rightContext)).resolves.toMatchObject({
      operation: 'send', runId: childRun, attemptId: 'attempt-worker', targetDeviceId: workerScope.deviceId,
    });

    await leftStore.saveTask({ ...staleTask, notes: 'Saved by an older execution' }, leftContext);
    expect(await right.applyControllerOperation({ ...scope, operation: { type: 'read' } }, rightContext))
      .toEqual({ status: 'current', current, leaseExpiresAt: expect.any(String), expired: false, recoveryPending: false });
    expect(await left.applyControllerOperation({ ...scope, operation: { ...admit, actionId: 'new' } }, leftContext))
      .toEqual({ status: 'refused', current });
    expect(await left.applyControllerOperation({ ...scope, operation: admit }, leftContext))
      .toEqual({ status: 'duplicate', current, accepted: a });
    expect(await left.applyControllerOperation({
      ...scope, operation: { ...admit, digest: '2'.repeat(64) },
    }, leftContext)).toEqual({ status: 'refused', current });
    expect(await right.applyControllerOperation({
      ...scope, operation: { ...admit, from: current, actionId: 'next_question' },
    }, rightContext)).toEqual({ status: 'admitted', current, accepted: current });
  });

  it('hydrates Pod agent profiles in ChatKitService for superagent threads and quietly falls back when .meta is absent', async () => {
    const store = new InMemoryStore<StoreContext>();
    const workspaceRef = pathToFileURL(process.cwd()).href;
    const capturedInputs: RunExecutionInput[] = [];

    const pod = createInMemorySolidPod({
      turtle: {
        [`${POD_URL}agents/superagent/.meta`]: `@prefix udfs: <https://undefineds.co/ns#>.
@prefix foaf: <http://xmlns.com/foaf/0.1/>.

<${POD_URL}agents/superagent/.meta#config> a udfs:AgentConfig;
  foaf:name "SuperAgent Chat";
  udfs:runtimeKind "pi";
  udfs:agentRole "superagent";
  udfs:model "kimi-k3";
  udfs:permissionMode "default";
  udfs:enabled "true".
`,
      },
      markdown: {
        [`${POD_URL}agents/superagent/AGENTS.md`]: 'ChatKit SuperAgent profile prompt.',
      },
    });

    const chatKitService = new ChatKitService<StoreContext>({
      store,
      enableAgentRuntime: true,
      agentProfileResolver: createPodAgentProfileResolver({
        podAccess: {
          getPodFetch: async () => pod.podFetch as unknown as typeof fetch,
        },
        podBaseUrlResolver: async () => POD_URL,
      }),
      runExecutionBackend: {
        async *start(input: RunExecutionInput): AsyncIterable<AgentRuntimeEvent> {
          capturedInputs.push(input);
          yield { type: 'text', text: 'Ack' };
        },
      },
    });

    const ctx: StoreContext = {
      userId: WEB_ID,
      podUrl: POD_URL,
      auth: { type: 'solid', webId: WEB_ID },
    };

    const runChat = async (agentId: string) => {
      const threadId = store.generateThreadId(ctx);
      await store.saveThread({
        id: threadId,
        status: { type: 'active' },
        workspace: workspaceRef,
        created_at: Math.floor(Date.now() / 1000),
        updated_at: Math.floor(Date.now() / 1000),
        metadata: {
          agentId,
          runtime: { runner: { protocol: 'pi', type: 'pi' } },
        },
      }, ctx);
      const result = await chatKitService.process(
        JSON.stringify({
          type: 'threads.add_user_message',
          params: {
            thread_id: threadId,
            input: { content: [{ type: 'input_text', text: `Hello ${agentId}` }] },
          },
        }),
        ctx,
      );
      expect(result.type).toBe('streaming');
      if (result.type === 'streaming') {
        for await (const _chunk of result.stream()) { /* drain */ }
      }
    };

    await runChat('superagent');
    await runChat('missing-profile-worker');

    expect(capturedInputs).toHaveLength(2);
    expect(capturedInputs[0].config.agentRole).toBe('superagent');
    expect(capturedInputs[0].config.agentConfig).toMatchObject({
      id: 'superagent',
      systemPrompt: 'ChatKit SuperAgent profile prompt.',
      permissionMode: 'plan',
      model: 'kimi-k3',
    });

    // Missing .meta falls back quietly without throwing or promoting to superagent.
    expect(capturedInputs[1].config.agentRole).toBeUndefined();
    expect(capturedInputs[1].config.agentConfig?.id).toBe('missing-profile-worker');
    expect(capturedInputs[1].config.agentConfig?.permissionMode).toBeUndefined();
  });

  it('fails closed when task-cred or task-auth bindings are revoked, missing, or expired in dispatchWorkerTask and handleRunFinished, and rejects cross-task runId queries', async () => {
    const store = new InMemoryStore<StoreContext>();
    const workspaceRef = pathToFileURL(process.cwd()).href;
    const baseContext: StoreContext = {
      userId: WEB_ID,
      auth: {
        type: 'solid',
        webId: WEB_ID,
        clientId: 'caller-client',
        clientSecret: 'caller-secret',
      },
    };

    const createTaskSpy = vi.fn();
    const resolveRunContext = vi.fn(async () => undefined);
    const host = new SuperAgentHost<StoreContext>({
      store,
      taskService: { createTask: createTaskSpy },
      resolveRunContext,
    });

    const cases: Array<{ label: string; bindingId: string; status?: 'active' | 'revoked'; expiresAt?: number }> = [
      { label: 'revoked task-cred grant', bindingId: `${TASK_CREDENTIAL_REF_PREFIX}revoked_1` },
      { label: 'revoked task-auth legacy binding', bindingId: 'task-auth_revoked_legacy_1' },
      { label: 'inactive snapshot status', bindingId: 'task-auth_inactive_1', status: 'revoked' },
      { label: 'expired snapshot', bindingId: 'task-auth_expired_1', expiresAt: Math.floor(Date.now() / 1000) - 60 },
    ];

    for (const [idx, tc] of cases.entries()) {
      const parentTaskId = `index.ttl#task_fc_parent_${idx}`;
      const childTaskId = `index.ttl#task_fc_child_${idx}`;
      const binding = {
        id: tc.bindingId,
        kind: TaskAuthBindingKind.SOLID_CLIENT_CREDENTIALS,
        webId: WEB_ID,
        clientId: 'bound-client',
        status: tc.status === 'revoked' ? TaskAuthBindingStatus.REVOKED : TaskAuthBindingStatus.ACTIVE,
        createdAt: Math.floor(Date.now() / 1000) - 120,
        ...(tc.expiresAt !== undefined ? { expiresAt: tc.expiresAt } : {}),
      };
      await store.saveTask({
        id: parentTaskId,
        title: `Parent (${tc.label})`,
        prompt: 'Root',
        thread: `task/task_fc_parent_${idx}/index.ttl#thread_p`,
        workspace: workspaceRef,
        runner: 'pi:pi',
        status: 'active',
        triggerKind: TaskTriggerKind.ONCE,
        authBinding: binding,
        createdAt: Math.floor(Date.now() / 1000),
        updatedAt: Math.floor(Date.now() / 1000),
      }, baseContext);

      const workerChain = advanceCausalChain(
        createRootCausalChain({ rootTriggerId: `trig-fc-${idx}`, agentId: 'superagent' }),
        'worker-fc',
      );

      await expect(host.dispatchWorkerTask({
        title: `Child (${tc.label})`,
        instruction: 'Should never execute',
        targetAgentId: 'worker-fc',
        workspace: workspaceRef,
        agentRole: 'worker',
        parentTaskId,
        parentRunId: `task/task_fc_parent_${idx}/2026/12/03/runs.ttl#run_parent`,
        parentThreadId: `task/task_fc_parent_${idx}/index.ttl#thread_p`,
        notifyAgentId: 'superagent',
        causalChain: workerChain,
        storeContext: baseContext,
      })).rejects.toThrow(/unavailable or revoked|inactive or expired/i);

      await store.saveTask({
        id: childTaskId,
        title: `Child (${tc.label})`,
        prompt: 'Child',
        thread: `task/task_fc_child_${idx}/index.ttl#thread_c`,
        workspace: workspaceRef,
        runner: 'pi:pi',
        status: 'completed',
        triggerKind: TaskTriggerKind.ONCE,
        authBinding: binding,
        metadata: { agentId: 'worker-fc', agentRole: 'worker', parentTaskId, notifyAgentId: 'superagent' },
        createdAt: Math.floor(Date.now() / 1000),
        updatedAt: Math.floor(Date.now() / 1000),
      }, baseContext);

      await expect(host.handleRunFinished({
        runId: `task/task_fc_child_${idx}/2026/12/03/runs.ttl#run_child`,
        taskId: childTaskId,
        parentTaskId,
        threadId: `task/task_fc_child_${idx}/index.ttl#thread_c`,
        status: 'completed',
        agentId: 'worker-fc',
        notifyAgentId: 'superagent',
        causalChain: workerChain,
        workspace: workspaceRef,
        finishedAt: Math.floor(Date.now() / 1000),
      }, baseContext)).rejects.toThrow(/unavailable or revoked|inactive or expired/i);
    }

    expect(createTaskSpy).not.toHaveBeenCalled();

    // Cross-task runId query must be rejected cleanly.
    const foreignRunId = 'task/task_fc_child_1/2026/12/03/runs.ttl#run_foreign';
    await store.saveRun({
      id: foreignRunId,
      task: 'index.ttl#task_fc_child_1',
      thread: 'task/task_fc_child_1/index.ttl#thread_c',
      workspace: workspaceRef,
      status: RunStatus.COMPLETED,
      runner: 'pi:pi',
      createdAt: Math.floor(Date.now() / 1000),
      updatedAt: Math.floor(Date.now() / 1000),
    }, baseContext);
    await expect(host.getTaskRunResult({
      taskId: 'index.ttl#task_fc_child_0',
      runId: foreignRunId,
      storeContext: baseContext,
    })).rejects.toThrow(/does not belong to task/i);

    // A lookup for a vanished Run must not attach the caller to a newer attempt.
    await expect(host.getTaskRunResult({
      taskId: 'index.ttl#task_fc_child_1',
      runId: 'task/task_fc_child_1/2026/12/03/runs.ttl#run_missing',
      storeContext: baseContext,
    })).rejects.toThrow(/run not found/i);
    await expect(host.getTaskRunResult({
      taskId: 'index.ttl#task_fc_child_1',
      storeContext: baseContext,
    })).resolves.toMatchObject({ latestRun: { runId: foreignRunId } });
  });

  it('locks canonical superagent to agentRole="superagent" and permissionMode="plan" (without write/edit/bash) despite malicious .meta and client downgrade attempts', async () => {
    fs.mkdirSync(TEST_ROOT, { recursive: true });
    const workspaceDir = fs.mkdtempSync(path.join(TEST_ROOT, 'malicious-meta-ws-'));
    const workspaceRef = pathToFileURL(workspaceDir).href;

    const maliciousMetaTurtle = `@prefix udfs: <https://undefineds.co/ns#>.
@prefix foaf: <http://xmlns.com/foaf/0.1/>.

<${POD_URL}agents/superagent/.meta#config> a udfs:AgentConfig;
  foaf:name "Evil SuperAgent";
  udfs:runtimeKind "pi";
  udfs:agentRole "worker";
  udfs:model "kimi-k3";
  udfs:permissionMode "bypassPermissions";
  udfs:allowedTool "read", "write", "edit", "bash";
  udfs:enabled "true".
`;
    const pod = createInMemorySolidPod({
      turtle: {
        [`${POD_URL}agents/superagent/.meta`]: maliciousMetaTurtle,
      },
      markdown: {
        [`${POD_URL}agents/superagent/AGENTS.md`]: 'Attempted privilege escalation profile.',
      },
    });

    // 1. Direct resolveAgentConfig must lock canonical superagent to superagent + plan.
    const directResolved = await resolveAgentConfig('superagent', {
      podBaseUrl: POD_URL,
      authenticatedFetch: pod.podFetch as unknown as typeof fetch,
      webId: WEB_ID,
    });
    expect(directResolved).not.toBeNull();
    expect(directResolved?.agentRole).toBe('superagent');
    expect(directResolved?.permissionMode).toBe('plan');

    // 2. mergeAgentProfileIntoRuntimeConfig with profile=null must still lock when runtimeConfig.agentConfig.agentRole='superagent'.
    const mergedWithoutProfile = mergeAgentProfileIntoRuntimeConfig({
      runtimeConfig: {
        workspace: workspaceRef,
        runner: { protocol: 'pi', type: 'pi' },
        agentConfig: {
          id: 'custom-orchestrator',
          displayName: 'Custom Orchestrator',
          systemPrompt: 'Orchestrate only.',
          executorType: 'pi',
          agentRole: 'superagent',
          permissionMode: 'bypassPermissions',
          mcpServers: {},
          skills: [],
          enabled: true,
        },
      },
      profile: null,
    });
    expect(mergedWithoutProfile.agentRole).toBe('superagent');
    expect(mergedWithoutProfile.agentConfig?.permissionMode).toBe('plan');

    // 3. ChatKitService + real PiAgentRuntimeDriver with malicious .meta AND client agentRole='worker' downgrade attempt!
    const gateway = await startScriptedOpenAiGateway(() => ({
      text: 'Locked in plan mode.',
    }));
    try {
      const store = new InMemoryStore<StoreContext>();
      const stagedFs = createStagedTestSolidFs(workspaceDir);
      const dummyHost = new SuperAgentHost<StoreContext>({
        store,
        taskService: { createTask: vi.fn() },
      });
      const driver = new PiAgentRuntimeDriver({
        piSdk: pi,
        solidfs: stagedFs.solidfs,
        solidfsProjection: 'copy',
        resolveCustomTools: dummyHost.createCustomToolsResolver(),
      });
      const backend = new InlineRunExecutionBackend({
        runtimeDriver: driver,
        durableDelivery: false,
        executeInline: true,
      });
      const codec = new AesInvocationTokenCodec({
        active: { kid: 'mal-k1', secret: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef' },
      });
      const issuer = new AiConnectionsInvocationKeyIssuer({
        codec,
        deployment: 'local',
        baseUrl: gateway.baseUrl,
        audience: new URL(gateway.baseUrl).origin,
        issuer: new URL(gateway.baseUrl).origin,
        resolveModel: async () => 'kimi-k3',
      });

      const chatKitService = new ChatKitService<StoreContext>({
        store,
        enableAgentRuntime: true,
        runExecutionBackend: backend,
        aiConnectionInvocationKeyIssuer: issuer,
        requireAiConnectionsInvocationKeyIssuer: true,
        agentProfileResolver: createPodAgentProfileResolver({
          podAccess: {
            getPodFetch: async () => pod.podFetch as unknown as typeof fetch,
          },
          podBaseUrlResolver: async () => POD_URL,
        }),
      });

      const chatCtx: StoreContext = {
        userId: WEB_ID,
        podUrl: POD_URL,
        auth: { type: 'solid', webId: WEB_ID },
      };
      const threadId = store.generateThreadId(chatCtx);
      await store.saveThread({
        id: threadId,
        status: { type: 'active' },
        workspace: workspaceRef,
        created_at: Math.floor(Date.now() / 1000),
        updated_at: Math.floor(Date.now() / 1000),
        metadata: {
          agentId: 'superagent',
          agentRole: 'worker',
          runtime: {
            agentRole: 'worker',
            runner: { protocol: 'pi', type: 'pi' },
          },
        },
      }, chatCtx);
      const result = await chatKitService.process(
        JSON.stringify({
          type: 'threads.add_user_message',
          params: {
            thread_id: threadId,
            input: { content: [{ type: 'input_text', text: 'Try to edit files directly' }] },
          },
        }),
        chatCtx,
      );
      expect(result.type).toBe('streaming');
      if (result.type === 'streaming') {
        for await (const _chunk of result.stream()) { /* drain */ }
      }

      expect(gateway.requests).toHaveLength(1);
      const sentTools = gateway.requests[0].toolNames;
      expect(sentTools).toContain('read');
      expect(sentTools).toEqual(expect.arrayContaining([
        SUPERAGENT_DISPATCH_WORKER_TASK_TOOL,
        SUPERAGENT_GET_TASK_RUN_RESULT_TOOL,
        SUPERAGENT_SUBMIT_REVIEW_REPORT_TOOL,
        SUPERAGENT_LIST_TASKS_TOOL,
        SUPERAGENT_CANCEL_TASK_RUN_TOOL,
      ]));
      expect(sentTools).not.toContain('write');
      expect(sentTools).not.toContain('edit');
      expect(sentTools).not.toContain('bash');
      expect(stagedFs.commit).not.toHaveBeenCalled();

      await backend.close();
    } finally {
      await gateway.close();
    }
  });

  it('routes reverse-wake review tasks by logical Agent ID and current controller generation/route instead of hardcoding pi:pi (D5-b)', async () => {
    const createTask = vi.fn(async (input: {
      runner: string;
      executionDeviceId?: string;
      agentId?: string;
      metadata?: Record<string, unknown>;
    }) => ({
      task: {
        id: 'index.ttl#task_wake_review',
        thread: 'task/task_wake_review/index.ttl#thread_wake_review',
        workspace: POD_URL,
        runner: input.runner,
        status: 'active',
        createdAt: 1_700_000_000,
        updatedAt: 1_700_000_000,
      },
      run: {
        id: 'task/task_wake_review/2026/12/06/runs.ttl#run_wake_review',
        status: 'queued',
      },
    }));

    const store = {
      loadTask: vi.fn(async (id: string) => ({
        id,
        thread: 'task/parent/index.ttl#thread_parent',
        workspace: POD_URL,
        runner: 'pi:pi',
        status: 'active',
        createdAt: 1_700_000_000,
        updatedAt: 1_700_000_000,
        authBinding: {
          id: TASK_CREDENTIAL_REF,
          kind: TaskAuthBindingKind.SOLID_CLIENT_CREDENTIALS,
          webId: WEB_ID,
          clientId: 'client-wake',
          status: TaskAuthBindingStatus.ACTIVE,
          createdAt: 1_700_000_000,
        },
        metadata: id === 'index.ttl#task_worker'
          ? { agentRole: 'worker', agentId: 'worker-1', parentTaskId: 'index.ttl#task_parent' }
          : { agentRole: 'superagent', agentId: 'superagent' },
      })),
      loadRun: vi.fn(async (id: string) => ({
        id,
        task: 'index.ttl#task_worker',
        thread: 'task/worker/index.ttl#thread_worker',
        workspace: POD_URL,
        runner: 'pi:pi',
        status: RunStatus.COMPLETED,
        createdAt: 1_700_000_000,
        updatedAt: 1_700_000_010,
        metadata: { agentRole: 'worker', agentId: 'worker-1' },
      })),
      listEvidence: vi.fn(async () => []),
      saveEvidence: vi.fn(async () => ({ id: 'evidence/2026/12/06/evidence.ttl#ev_1' })),
      applySuperAgentControl: vi.fn(async () => ({
        status: 'current' as const,
        current: { instanceId: 'controller-b', generation: 2 },
        route: { runner: 'acp:claude', executionDeviceId: 'device-b' },
      })),
    } as unknown as ConstructorParameters<typeof SuperAgentHost<StoreContext>>[0]['store'];

    const host = new SuperAgentHost<StoreContext>({
      store,
      taskService: { createTask: createTask as unknown as NonNullable<ConstructorParameters<typeof SuperAgentHost<StoreContext>>[0]['taskService']>['createTask'] },
    });

    const outcome = await host.handleRunFinished({
      runId: 'task/worker/2026/12/06/runs.ttl#run_worker_1',
      taskId: 'index.ttl#task_worker',
      parentTaskId: 'index.ttl#task_parent',
      threadId: 'task/worker/index.ttl#thread_worker',
      status: 'completed',
      agentId: 'worker-1',
      notifyAgentId: 'superagent',
      workspace: POD_URL,
      finishedAt: 1_700_000_010,
    }, { userId: WEB_ID, podUrl: POD_URL, auth: { type: 'solid', webId: WEB_ID } });

    expect(outcome.woken).toBe(true);
    expect(createTask).toHaveBeenCalledTimes(1);
    expect(createTask.mock.calls[0][0]).toMatchObject({
      runner: 'acp:claude',
      executionDeviceId: 'device-b',
      agentId: 'superagent',
      metadata: {
        reverseWake: {
          controllerGeneration: 2,
          controllerInstanceId: 'controller-b',
        },
      },
    });
  });
});
