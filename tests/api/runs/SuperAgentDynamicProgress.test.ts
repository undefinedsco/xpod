import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { DataFactory, Parser, Store, Writer, type Quad } from 'n3';
import { QueryEngine } from '@comunica/query-sparql-solid';
import * as pi from '@earendil-works/pi-coding-agent';
import {
  EvidenceKind,
  ReportKind,
  ReportOutcome,
  ReportStatus,
} from '@undefineds.co/models';
import { AesInvocationTokenCodec } from '../../../src/api/ai-gateway/auth/InvocationTokenCodec';
import { AiConnectionsInvocationKeyIssuer } from '../../../src/api/ai-gateway/auth/AiConnectionsInvocationKeyIssuer';
import { PodChatKitStore } from '../../../src/api/chatkit/pod-store';
import type { StoreContext } from '../../../src/api/chatkit/store';
import { createPodAgentProfileResolver } from '../../../src/api/runs/AgentProfileResolver';
import { createRootCausalChain } from '../../../src/api/runs/CausalChain';
import { InlineRunExecutionBackend } from '../../../src/api/runs/InlineRunExecutionBackend';
import { PiAgentRuntimeDriver } from '../../../src/api/runs/PiAgentRuntimeDriver';
import { RunStatus } from '../../../src/api/runs/schema';
import { supervisorInstance } from '../../../src/api/runs/SuperAgentControl';
import { SuperAgentHost, type SuperAgentRunFinishedOutcome } from '../../../src/api/runs/SuperAgentHost';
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
import { TaskStatus, TaskTriggerKind } from '../../../src/api/tasks/schema';
import { TaskService } from '../../../src/api/tasks/TaskService';
import type { SolidFS } from '../../../src/solidfs';

async function commitWorkerReview(
  store: PodChatKitStore, host: SuperAgentHost<StoreContext>, context: StoreContext, taskId: string,
  findings: string[],
) {
  const target = await host.getTaskRunResult({ taskId, storeContext: context });
  expect(target.latestRun?.status).toBe(RunStatus.COMPLETED);
  const runId = target.latestRun!.runId;
  const evidence = await host.readReviewEvidence(taskId, runId, context);
  expect(evidence.snapshot.evidenceIds.length).toBeGreaterThan(0);
  const parentId = evidence.task.metadata!.parentTaskId as string;
  const parent = await store.loadTask(parentId, context);
  const parentRuns = await store.listRuns({ task: parentId }, context);
  const original = parentRuns.find(run => run.task === parentId)!;
  expect(original).toBeDefined();
  // Committed controller/reviewer fixtures exercise the real conditional review protocol.
  // The target remains the real, completed Pi Worker execution.
  const controllerId = original.id.replace(/#[^#]+$/, '#review_controller');
  await store.saveRun({ ...original, id: controllerId, status: RunStatus.RUNNING,
    completedAt: undefined, metadata: { agentRole: 'superagent', agentId: 'superagent' },
  }, context);
  const reviewerTaskId = taskId + '_independent_reviewer';
  await store.saveTask({ ...evidence.task, id: reviewerTaskId,
    metadata: { parentTaskId: parent.id, parentThreadId: parent.thread,
      agentId: 'independent-reviewer', agentRole: 'worker' },
  }, context);
  const reviewerId = runId.replace(/#[^#]+$/, '#independent_reviewer');
  await store.saveRun({ ...evidence.run, id: reviewerId, task: reviewerTaskId,
    metadata: { agentRole: 'worker', agentId: 'independent-reviewer' },
  }, context);
  expect(new Set([runId, reviewerId, controllerId]).size).toBe(3);
  const ownerScope = { taskId: parent.id, threadId: parent.thread! };
  const claimed = await store.applySuperAgentControl({
    ...ownerScope, operation: { type: 'claim', instanceId: supervisorInstance(controllerId) },
  }, context);
  expect(claimed.status).toBe('current');
  const from = claimed.current!;
  const scope = {
    target: crypto.createHash('sha256').update(runId).digest('hex'),
    reviewer: crypto.createHash('sha256').update(reviewerId).digest('hex'),
  };
  const evidenceDigest = evidence.snapshot.digest;
  expect(await store.applySuperAgentControl({ ...ownerScope,
    operation: { type: 'grant-reviewer', from, scope, evidenceDigest },
  }, context)).toMatchObject({ status: 'current', review: { evidenceDigest } });
  const inspected = await host.readReviewEvidence(taskId, runId, context);
  expect(inspected.snapshot).toEqual(evidence.snapshot);
  expect(await store.applySuperAgentControl({ ...ownerScope,
    operation: { type: 'inspect-review', from, scope, evidenceDigest: inspected.snapshot.digest },
  }, context)).toMatchObject({ status: 'current' });
  expect(await store.applySuperAgentControl({ ...ownerScope,
    operation: { type: 'record-opinion', from, scope, evidenceDigest,
      opinion: 'approved', summary: 'Independent reviewer verified complete terminal Worker evidence.' },
  }, context)).toMatchObject({ status: 'current', review: { opinion: 'approved' } });
  const decision = {
    taskId, runId, reviewerRunId: reviewerId, callerRunId: controllerId,
    reviewerAgentId: 'superagent', verdict: 'approved' as const, reportOutcome: ReportOutcome.ACCEPTED,
    summary: 'Worker output and Pod Evidence independently verified.',
    causalChain: createRootCausalChain({ rootTriggerId: 'review', agentId: 'superagent' }),
    evidenceIds: evidence.snapshot.evidenceIds, findings, nextAction: 'deliver_to_user', storeContext: context,
  };
  const report = await host.submitReviewReport(decision);
  expect(await host.submitReviewReport(decision)).toEqual(report);
  expect(await host.currentReview(report.reportId, context)).toMatchObject({
    reviewerRun: reviewerId, evidenceDigest, actor: 'urn:xpod:agent:superagent',
    reviewer: 'urn:xpod:agent:independent-reviewer', metadata: { opinion: 'approved' },
  });
}

const TEST_ROOT = path.join(process.cwd(), '.test-data', 'superagent-dynamic-progress');
const IDP_ORIGIN = 'https://id.example/';
const WEB_ID = `${IDP_ORIGIN}alice/profile/card#me`;
const POD_URL = 'https://storage.example/alice/';
const TASK_CREDENTIAL_REF = `${TASK_CREDENTIAL_REF_PREFIX}superagent_dynamic_grant_1`;

interface CapturedChatCompletionRequest {
  authorization?: string;
  model?: string;
  messages: Array<Record<string, any>>;
  toolNames: string[];
  signal: AbortSignal;
}

interface MockGatewayScriptResponse {
  text?: string;
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
}

/**
 * Hermetic in-memory Solid Pod supporting RDF Turtle, SPARQL SELECT, and
 * SPARQL UPDATE (including multi-triple DELETE WHERE / DELETE DATA / INSERT DATA).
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
      for (const tripleMatch of clause.matchAll(/<([^>]+)>\s+<([^>]+)>\s+\?\w+/g)) {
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

async function startAsyncScriptedOpenAiGateway(
  responder: (req: CapturedChatCompletionRequest) => Promise<MockGatewayScriptResponse> | MockGatewayScriptResponse,
) {
  const requests: CapturedChatCompletionRequest[] = [];
  let seq = 0;

  const server = http.createServer((req, res) => {
    const abortController = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    });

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
        signal: abortController.signal,
      };
      requests.push(captured);

      void Promise.resolve(responder(captured)).then((reply) => {
        if (abortController.signal.aborted || res.destroyed || res.writableEnded) {
          return;
        }
        seq += 1;
        const completionId = `chatcmpl-dyn-${seq}`;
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
      }).catch((err) => {
        if (!res.destroyed && !res.writableEnded) {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: String(err) }));
        }
      });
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
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    },
  };
}

function listFilesRecursive(rootDir: string, baseDir = rootDir): Map<string, Buffer> {
  const result = new Map<string, Buffer>();
  if (!fs.existsSync(rootDir)) {
    return result;
  }
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      for (const [rel, buf] of listFilesRecursive(full, baseDir)) {
        result.set(rel, buf);
      }
    } else if (entry.isFile()) {
      result.set(path.relative(baseDir, full), fs.readFileSync(full));
    }
  }
  return result;
}

/**
 * Copy-on-write test SolidFS supporting subdirectories and diff-only commit
 * so concurrent workers with disjoint `ownedPaths` merge cleanly into canonicalDir
 * while aborted workers roll back with zero canonical writes.
 */
function createDiffStagedTestSolidFs(canonicalDir: string) {
  const stagingRoot = fs.mkdtempSync(path.join(TEST_ROOT, 'staging-'));
  const committedFiles: string[] = [];

  const solidfs: SolidFS = {
    prepare: async (input) => {
      const stagingDir = fs.mkdtempSync(path.join(stagingRoot, 'run-'));
      const baseline = listFilesRecursive(canonicalDir);
      for (const [rel, content] of baseline) {
        const dest = path.join(stagingDir, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, content);
      }
      const manifest = { workspace: input.workspace, cwd: stagingDir, projection: 'copy' as const, entries: [] };
      return {
        cwd: stagingDir,
        manifest,
        commit: async () => {
          const finalSnapshot = listFilesRecursive(stagingDir);
          for (const [rel, content] of finalSnapshot) {
            const before = baseline.get(rel);
            if (!before || !before.equals(content)) {
              const target = path.join(canonicalDir, rel);
              fs.mkdirSync(path.dirname(target), { recursive: true });
              fs.writeFileSync(target, content);
              committedFiles.push(rel);
            }
          }
          fs.rmSync(stagingDir, { recursive: true, force: true });
          return manifest;
        },
        rollback: async () => {
          fs.rmSync(stagingDir, { recursive: true, force: true });
        },
      };
    },
  };

  return { solidfs, committedFiles };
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

async function waitForCondition(predicate: () => Promise<boolean> | boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

function createDeferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => { resolve = res; });
  return { promise, resolve };
}

describe('SuperAgent 4-Beat Dynamic R&D Progress Control Plane (PodChatKitStore + TaskService + SuperAgentHost + PiAgentRuntimeDriver)', () => {
  afterAll(() => {
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  });

  it('orchestrates T0 parallel A+B, T1 mid-flight append C, T2 mid-flight supersede A-v1 -> A-v2 without hurting B/C, and T3 clean Pod Report/Evidence acceptance', async () => {
    fs.mkdirSync(TEST_ROOT, { recursive: true });
    const canonicalWorkspaceDir = fs.mkdtempSync(path.join(TEST_ROOT, 'workspace-'));
    const workspaceRef = pathToFileURL(canonicalWorkspaceDir).href;

    const superAgentMetaTurtle = `@prefix udfs: <https://undefineds.co/ns#>.
@prefix foaf: <http://xmlns.com/foaf/0.1/>.

<${POD_URL}agents/superagent/.meta#config> a udfs:AgentConfig;
  foaf:name "SuperAgent";
  udfs:runtimeKind "pi";
  udfs:agentRole "superagent";
  udfs:model "kimi-k3";
  udfs:permissionMode "default";
  udfs:enabled "true".
`;
    const pod = createInMemorySolidPod({
      turtle: {
        [`${POD_URL}agents/superagent/.meta`]: superAgentMetaTurtle,
      },
      markdown: {
        [`${POD_URL}agents/superagent/AGENTS.md`]: 'You are SuperAgent managing dynamic parallel workers.',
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
              version: 4,
              clientId: 'task-client-dyn',
              clientSecret: 'super-secret-never-leak',
            }
            : undefined
        ),
      },
    });

    const codec = new AesInvocationTokenCodec({
      active: { kid: 'dyn-k1', secret: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef' },
    });

    // Latches to synchronize mid-flight states deterministically across T0 -> T1 -> T2 -> T3.
    const a1EnteredInFlight = createDeferred();
    const a1AbortedBySignal = createDeferred();
    const bEnteredInFlight = createDeferred();
    const releaseB = createDeferred();
    const cEnteredInFlight = createDeferred();
    const releaseC = createDeferred();

    let dispatchedTaskA1Id: string | undefined;
    let dispatchedTaskA2Id: string | undefined;
    let dispatchedTaskBId: string | undefined;
    let dispatchedTaskCId: string | undefined;
    let observedConflictErrorCode: string | undefined;
    const finishedOutcomes: Array<{ taskId?: string; status: string; outcome: SuperAgentRunFinishedOutcome }> = [];

    const gateway = await startAsyncScriptedOpenAiGateway(async (req) => {
      const userMessages = req.messages.filter((m) => m.role === 'user');
      const lastUserText = flattenMessageText(userMessages[userMessages.length - 1]);
      const toolMessages = req.messages.filter((m) => m.role === 'tool');
      const lastTool = toolMessages[toolMessages.length - 1];
      const lastMessage = req.messages[req.messages.length - 1];
      const isSuperAgentCall = req.toolNames.includes(SUPERAGENT_DISPATCH_WORKER_TASK_TOOL);

      if (isSuperAgentCall) {
        // --- T3: Reverse-wake review turn for finished workers ---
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
              id: `call_review_get_${taskMatch?.[1] ?? 'x'}`,
              name: SUPERAGENT_GET_TASK_RUN_RESULT_TOOL,
              arguments: {
                taskId: taskMatch?.[1] ?? '',
                ...(runMatch?.[1] ? { runId: runMatch[1] } : {}),
              },
            }],
          };
        }

        // --- T0: Initial requirements A + B -> split into 2 disjoint ownedPaths workers ---
        if (lastUserText.includes('BEAT_T0_INITIAL')) {
          if (toolMessages.length === 0) {
            return {
              toolCalls: [
                {
                  id: 'call_t0_dispatch_a1',
                  name: SUPERAGENT_DISPATCH_WORKER_TASK_TOOL,
                  arguments: {
                    title: 'Module A v1',
                    instruction: 'WORKER_A_V1: Write initial draft to modules/a.md',
                    targetAgentId: 'worker-a',
                    ownedPaths: ['modules/a.md'],
                  },
                },
                {
                  id: 'call_t0_dispatch_b',
                  name: SUPERAGENT_DISPATCH_WORKER_TASK_TOOL,
                  arguments: {
                    title: 'Module B',
                    instruction: 'WORKER_B: Write final spec to modules/b.md',
                    targetAgentId: 'worker-b',
                    ownedPaths: ['modules/b.md'],
                  },
                },
              ],
            };
          }
          for (const tm of toolMessages) {
            const parsed = JSON.parse(flattenMessageText(tm));
            if (parsed.targetAgentId === 'worker-a') dispatchedTaskA1Id = parsed.taskId;
            if (parsed.targetAgentId === 'worker-b') dispatchedTaskBId = parsed.taskId;
          }
          return { text: 'T0 dispatched A-v1 and B in parallel with disjoint ownedPaths.' };
        }

        // --- T1: Mid-flight append requirement C -> list_tasks first, probe conflict, then add C ---
        if (lastUserText.includes('BEAT_T1_APPEND_C')) {
          if (toolMessages.length === 0) {
            return {
              toolCalls: [{
                id: 'call_t1_list',
                name: SUPERAGENT_LIST_TASKS_TOOL,
                arguments: { status: 'active' },
              }],
            };
          }
          if (toolMessages.length === 1) {
            // Also verify concurrency guard fails closed if an overlapping path is attempted without supersedesTaskId!
            return {
              toolCalls: [{
                id: 'call_t1_conflict_probe',
                name: SUPERAGENT_DISPATCH_WORKER_TASK_TOOL,
                arguments: {
                  title: 'Accidental overlap on A',
                  instruction: 'Should be rejected due to ownedPaths overlap with A-v1',
                  targetAgentId: 'worker-overlap',
                  ownedPaths: ['modules/a.md'],
                },
              }],
            };
          }
          if (toolMessages.length === 2) {
            const probeResult = JSON.parse(flattenMessageText(toolMessages[1]));
            observedConflictErrorCode = probeResult?.error?.code;
            return {
              toolCalls: [{
                id: 'call_t1_dispatch_c',
                name: SUPERAGENT_DISPATCH_WORKER_TASK_TOOL,
                arguments: {
                  title: 'Module C',
                  instruction: 'WORKER_C: Write appended module C to modules/c.md',
                  targetAgentId: 'worker-c',
                  ownedPaths: ['modules/c.md'],
                },
              }],
            };
          }
          const cRes = JSON.parse(flattenMessageText(toolMessages[2]));
          dispatchedTaskCId = cRes.taskId;
          return { text: 'T1 inspected progress and dispatched worker C without touching A or B.' };
        }

        // --- T2: Mid-flight correction of A -> list_tasks, then supersede A-v1 with A-v2 ---
        if (lastUserText.includes('BEAT_T2_CORRECT_A')) {
          if (toolMessages.length === 0) {
            return {
              toolCalls: [{
                id: 'call_t2_list',
                name: SUPERAGENT_LIST_TASKS_TOOL,
                arguments: { status: 'all' },
              }],
            };
          }
          if (toolMessages.length === 1) {
            const ledger = JSON.parse(flattenMessageText(toolMessages[0])) as {
              tasks: Array<{ taskId: string; title?: string }>;
            };
            const targetA1 = ledger.tasks.find((t) => t.title === 'Module A v1');
            return {
              toolCalls: [{
                id: 'call_t2_dispatch_a2',
                name: SUPERAGENT_DISPATCH_WORKER_TASK_TOOL,
                arguments: {
                  title: 'Module A v2',
                  instruction: 'WORKER_A_V2: Write corrected v2 spec to modules/a.md',
                  targetAgentId: 'worker-a2',
                  ownedPaths: ['modules/a.md'],
                  supersedesTaskId: targetA1?.taskId ?? dispatchedTaskA1Id,
                },
              }],
            };
          }
          const a2Res = JSON.parse(flattenMessageText(toolMessages[1]));
          dispatchedTaskA2Id = a2Res.taskId;
          return { text: 'T2 superseded A-v1 with A-v2 without disturbing B or C.' };
        }

        return { text: 'SuperAgent ack.' };
      }

      // === WORKER TURNS ===
      if (lastUserText.includes('WORKER_A_V1')) {
        if (toolMessages.length === 0) {
          return {
            toolCalls: [{
              id: 'call_w_a1_write',
              name: 'write',
              arguments: {
                path: 'modules/a.md',
                content: '# Module A v1\nOBSOLETE_V1_CONTENT_MUST_NOT_COMMIT\n',
              },
            }],
          };
        }
        // Hold A-v1 in flight until real AbortSignal fires via cancel_task_run / supersedesTaskId!
        a1EnteredInFlight.resolve();
        await new Promise<void>((resolve) => {
          if (req.signal.aborted) {
            a1AbortedBySignal.resolve();
            resolve();
            return;
          }
          req.signal.addEventListener('abort', () => {
            a1AbortedBySignal.resolve();
            resolve();
          }, { once: true });
        });
        return { text: 'A-v1 aborted' };
      }

      if (lastUserText.includes('WORKER_A_V2')) {
        if (toolMessages.length === 0) {
          return {
            toolCalls: [{
              id: 'call_w_a2_write',
              name: 'write',
              arguments: {
                path: 'modules/a.md',
                content: '# Module A v2\nCORRECTED_V2_FINAL_SPEC\n',
              },
            }],
          };
        }
        return { text: 'Worker A-v2 wrote corrected modules/a.md.' };
      }

      if (lastUserText.includes('WORKER_B')) {
        if (toolMessages.length === 0) {
          return {
            toolCalls: [{
              id: 'call_w_b_write',
              name: 'write',
              arguments: {
                path: 'modules/b.md',
                content: '# Module B\nMODULE_B_FINAL_SPEC\n',
              },
            }],
          };
        }
        bEnteredInFlight.resolve();
        await releaseB.promise;
        return { text: 'Worker B wrote modules/b.md cleanly.' };
      }

      if (lastUserText.includes('WORKER_C')) {
        if (toolMessages.length === 0) {
          return {
            toolCalls: [{
              id: 'call_w_c_write',
              name: 'write',
              arguments: {
                path: 'modules/c.md',
                content: '# Module C\nMODULE_C_FINAL_SPEC\n',
              },
            }],
          };
        }
        cEnteredInFlight.resolve();
        await releaseC.promise;
        return { text: 'Worker C wrote modules/c.md cleanly.' };
      }

      return { text: 'Worker ack.' };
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

      const stagedFs = createDiffStagedTestSolidFs(canonicalWorkspaceDir);
      const agentProfileResolver = createPodAgentProfileResolver({
        podAccess: {
          getPodFetch: async (owner) => (owner === WEB_ID ? pod.podFetch as unknown as typeof fetch : undefined),
        },
        podBaseUrlResolver: async (owner) => (owner === WEB_ID ? POD_URL : undefined),
      });

      let taskService!: TaskService<StoreContext>;

      const superAgentHost = new SuperAgentHost<StoreContext>({
        store: podStore,
        getTaskService: () => taskService,
        resolveRunContext: async (bindingId, ctx) => taskAuthBindingService.resolveRunContext(bindingId, ctx),
        dispatchInBackground: true,
        wakeInBackground: true,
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
          const outcome = await superAgentHost.handleRunFinished(event, ctx);
          finishedOutcomes.push({ taskId: event.taskId, status: event.status, outcome });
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
        clientId: 'task-client-dyn',
        status: TaskAuthBindingStatus.ACTIVE,
        createdAt: Math.floor(Date.now() / 1000),
      };

      // =====================================================================
      // BEAT T0: Initial requirements A + B -> 2 parallel workers with disjoint ownedPaths
      // =====================================================================
      const t0Res = await taskService.createTask({
        title: 'T0 Initial Coordination',
        prompt: 'BEAT_T0_INITIAL: Implement module A and module B in parallel.',
        workspace: workspaceRef,
        runner: 'pi:pi',
        triggerKind: TaskTriggerKind.ONCE,
        authBinding,
        agentId: 'superagent',
        causalChain: createRootCausalChain({ rootTriggerId: 'trig-t0', agentId: 'superagent', maxHops: 8 }),
      }, boundContext!);
      expect(t0Res.run?.status).toBe(RunStatus.COMPLETED);
      expect(dispatchedTaskA1Id).toBeTruthy();
      expect(dispatchedTaskBId).toBeTruthy();

      // Wait until both A-v1 and B are actively running in flight!
      await Promise.all([a1EnteredInFlight.promise, bEnteredInFlight.promise]);

      // =====================================================================
      // BEAT T1: Mid-flight append requirement C -> list_tasks, conflict guard, add C
      // =====================================================================
      const t1Res = await taskService.createTask({
        title: 'T1 Append Requirement C',
        prompt: 'BEAT_T1_APPEND_C: Inspect active tasks and add module C without disturbing A or B.',
        workspace: workspaceRef,
        runner: 'pi:pi',
        triggerKind: TaskTriggerKind.ONCE,
        authBinding,
        agentId: 'superagent',
        causalChain: createRootCausalChain({ rootTriggerId: 'trig-t1', agentId: 'superagent', maxHops: 8 }),
      }, boundContext!);
      expect(t1Res.run?.status).toBe(RunStatus.COMPLETED);
      expect(observedConflictErrorCode).toBe('WORKSPACE_PATH_CONFLICT');
      expect(dispatchedTaskCId).toBeTruthy();

      // Wait until C is also actively running in flight alongside A-v1 and B!
      await cEnteredInFlight.promise;

      // =====================================================================
      // BEAT T2: Mid-flight requirement correction on A -> supersede A-v1 with A-v2!
      // =====================================================================
      const t2Res = await taskService.createTask({
        title: 'T2 Correct Requirement A',
        prompt: 'BEAT_T2_CORRECT_A: Cancel/supersede A-v1 and dispatch A-v2 without disturbing B or C.',
        workspace: workspaceRef,
        runner: 'pi:pi',
        triggerKind: TaskTriggerKind.ONCE,
        authBinding,
        agentId: 'superagent',
        causalChain: createRootCausalChain({ rootTriggerId: 'trig-t2', agentId: 'superagent', maxHops: 8 }),
      }, boundContext!);
      expect(t2Res.run?.status).toBe(RunStatus.COMPLETED);
      expect(dispatchedTaskA2Id).toBeTruthy();

      // Wait for real AbortSignal cancellation to abort in-flight A-v1 and record suppressed callback!
      await a1AbortedBySignal.promise;
      await waitForCondition(
        () => finishedOutcomes.some((entry) => entry.taskId === dispatchedTaskA1Id),
        15_000,
      );

      const a1Finished = finishedOutcomes.find((entry) => entry.taskId === dispatchedTaskA1Id)!;
      expect(a1Finished.outcome).toEqual({
        evidenceIds: [],
        woken: false,
        blocked: true,
        errorCode: 'SUPERSEDED_OR_CANCELLED_TASK',
      });

      // Release B and C so A-v2, B, and C all finish and trigger SuperAgent reverse-wake reviews.
      releaseB.resolve();
      releaseC.resolve();

      // =====================================================================
      // BEAT T3: Acceptance — wait for all 3 valid Review Reports (A-v2, B, C)
      // =====================================================================
      await waitForCondition(() => [dispatchedTaskA2Id, dispatchedTaskBId, dispatchedTaskCId]
        .every(taskId => finishedOutcomes.some(entry => entry.taskId === taskId && entry.outcome.woken)), 20_000);
      for (const taskId of [dispatchedTaskA2Id!, dispatchedTaskBId!, dispatchedTaskCId!]) {
        const wake = finishedOutcomes.find(entry => entry.taskId === taskId)!.outcome;
        expect(wake.wakeRunId).toBeTruthy();
        await waitForCondition(async () =>
          (await podStore.loadRun(wake.wakeRunId!, boundContext!)).status === RunStatus.COMPLETED);
        await commitWorkerReview(podStore, superAgentHost, boundContext!, taskId,
          [`Verified output for ${taskId}`]);
      }

      // Give any async task status syncs a brief moment to settle.
      await waitForCondition(async () => {
        const ledger = await superAgentHost.listTasks({ storeContext: boundContext!, limit: 50 });
        const byId = new Map(ledger.tasks.map((t) => [t.taskId, t]));
        return byId.get(dispatchedTaskA2Id!)?.status === TaskStatus.COMPLETED
          && byId.get(dispatchedTaskBId!)?.status === TaskStatus.COMPLETED
          && byId.get(dispatchedTaskCId!)?.status === TaskStatus.COMPLETED
          && byId.get(dispatchedTaskA1Id!)?.status === TaskStatus.CANCELLED;
      }, 45_000);

      // 1. Canonical workspace MUST contain 100% A-v2 + B + C and ZERO obsolete A-v1!
      const contentA = fs.readFileSync(path.join(canonicalWorkspaceDir, 'modules/a.md'), 'utf8');
      const contentB = fs.readFileSync(path.join(canonicalWorkspaceDir, 'modules/b.md'), 'utf8');
      const contentC = fs.readFileSync(path.join(canonicalWorkspaceDir, 'modules/c.md'), 'utf8');
      expect(contentA).toContain('CORRECTED_V2_FINAL_SPEC');
      expect(contentA).not.toContain('OBSOLETE_V1_CONTENT_MUST_NOT_COMMIT');
      expect(contentB).toContain('MODULE_B_FINAL_SPEC');
      expect(contentC).toContain('MODULE_C_FINAL_SPEC');

      // 2. Pod Evidence MUST be 100% A-v2 + B + C (ZERO for cancelled/superseded A-v1)!
      const evidences = await podStore.listEvidence(boundContext!);
      expect(evidences).toHaveLength(3);
      const evidenceTaskIds = new Set(evidences.map((ev) => ev.task));
      expect(evidenceTaskIds).toEqual(new Set([dispatchedTaskA2Id, dispatchedTaskBId, dispatchedTaskCId]));
      expect(evidenceTaskIds.has(dispatchedTaskA1Id)).toBe(false);
      for (const ev of evidences) {
        expect(ev.evidenceKind).toBe(EvidenceKind.RUNTIME_LOG);
        expect(ev.outcome).toBe('completed');
      }

      // 3. Pod Reports MUST be 100% A-v2 + B + C, all published & accepted (ZERO for A-v1)!
      const reports = await podStore.listReports(boundContext!);
      expect(reports).toHaveLength(3);
      const reportTaskIds = new Set(reports.map((rep) => rep.task));
      expect(reportTaskIds).toEqual(new Set([dispatchedTaskA2Id, dispatchedTaskBId, dispatchedTaskCId]));
      expect(reportTaskIds.has(dispatchedTaskA1Id)).toBe(false);
      for (const rep of reports) {
        expect(rep.reportKind).toBe(ReportKind.REVIEW);
        expect(rep.status).toBe(ReportStatus.PUBLISHED);
        expect(rep.outcome).toBe(ReportOutcome.ACCEPTED);
      }

      // 4. list_tasks progress ledger MUST cleanly show A-v1 (cancelled + supersededByTaskId: A-v2)
      //    and A-v2 / B / C (completed with evidenceCount=1, reportCount=1)!
      const ledger = await superAgentHost.listTasks({ storeContext: boundContext!, limit: 50 });
      const byId = new Map(ledger.tasks.map((t) => [t.taskId, t]));

      expect(byId.get(dispatchedTaskA1Id!)).toMatchObject({
        taskId: dispatchedTaskA1Id,
        status: TaskStatus.CANCELLED,
        ownedPaths: ['modules/a.md'],
        supersededByTaskId: dispatchedTaskA2Id,
        evidenceCount: 0,
        reportCount: 0,
      });
      expect(byId.get(dispatchedTaskA2Id!)).toMatchObject({
        taskId: dispatchedTaskA2Id,
        status: TaskStatus.COMPLETED,
        ownedPaths: ['modules/a.md'],
        supersedesTaskId: dispatchedTaskA1Id,
        evidenceCount: 1,
        reportCount: 1,
      });
      expect(byId.get(dispatchedTaskBId!)).toMatchObject({
        taskId: dispatchedTaskBId,
        status: TaskStatus.COMPLETED,
        ownedPaths: ['modules/b.md'],
        evidenceCount: 1,
        reportCount: 1,
      });
      expect(byId.get(dispatchedTaskCId!)).toMatchObject({
        taskId: dispatchedTaskCId,
        status: TaskStatus.COMPLETED,
        ownedPaths: ['modules/c.md'],
        evidenceCount: 1,
        reportCount: 1,
      });

      // 5. Security invariants across ALL gateway requests (SEC-2 zero sk- + strict role tool boundaries)
      // The token's nonce, ciphertext and tag are random base64url, so a substring check for
      // `sk-` fails at random; matching the whole invocation shape already rules out a raw key.
      const INVOCATION_BEARER = /^Bearer xpod_inv_v1\.[^.]+\.[\w-]+\.[\w-]+\.[\w-]+$/;
      const saRequests = gateway.requests.filter((r) => r.toolNames.includes(SUPERAGENT_DISPATCH_WORKER_TASK_TOOL));
      const workerRequests = gateway.requests.filter((r) => !r.toolNames.includes(SUPERAGENT_DISPATCH_WORKER_TASK_TOOL));
      expect(saRequests.length).toBeGreaterThanOrEqual(6);
      expect(workerRequests.length).toBeGreaterThanOrEqual(7);

      for (const saReq of saRequests) {
        expect(saReq.authorization).toMatch(INVOCATION_BEARER);
        expect(saReq.authorization).not.toContain('super-secret-never-leak');
        expect(saReq.toolNames).toEqual(expect.arrayContaining([
          SUPERAGENT_DISPATCH_WORKER_TASK_TOOL,
          SUPERAGENT_GET_TASK_RUN_RESULT_TOOL,
          SUPERAGENT_SUBMIT_REVIEW_REPORT_TOOL,
          SUPERAGENT_LIST_TASKS_TOOL,
          SUPERAGENT_CANCEL_TASK_RUN_TOOL,
        ]));
        expect(saReq.toolNames).not.toContain('write');
        expect(saReq.toolNames).not.toContain('edit');
        expect(saReq.toolNames).not.toContain('bash');
      }

      for (const wReq of workerRequests) {
        expect(wReq.authorization).toMatch(INVOCATION_BEARER);
        expect(wReq.authorization).not.toContain('super-secret-never-leak');
        expect(wReq.toolNames).not.toContain(SUPERAGENT_DISPATCH_WORKER_TASK_TOOL);
        expect(wReq.toolNames).not.toContain(SUPERAGENT_GET_TASK_RUN_RESULT_TOOL);
        expect(wReq.toolNames).not.toContain(SUPERAGENT_SUBMIT_REVIEW_REPORT_TOOL);
        expect(wReq.toolNames).not.toContain(SUPERAGENT_LIST_TASKS_TOOL);
        expect(wReq.toolNames).not.toContain(SUPERAGENT_CANCEL_TASK_RUN_TOOL);
      }

      await runBackend.close();
    } finally {
      releaseB.resolve();
      releaseC.resolve();
      await gateway.close();
    }
  }, 90_000);
});
