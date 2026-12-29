import { recordIndependentOpinion } from './recordIndependentOpinion';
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
  ReportKind,
  ReportOutcome,
  ReportStatus,
} from '@undefineds.co/models';
import { ApiServer } from '../../../src/api/ApiServer';
import { AuthMiddleware } from '../../../src/api/middleware/AuthMiddleware';
import { AiConnectionsInvocationKeyIssuer } from '../../../src/api/ai-gateway/auth/AiConnectionsInvocationKeyIssuer';
import { GatewayApiKeyAuthenticator } from '../../../src/api/ai-gateway/auth/GatewayApiKeyAuthenticator';
import { AesInvocationTokenCodec } from '../../../src/api/ai-gateway/auth/InvocationTokenCodec';
import { OwnerPodAccess, type TaskPodCredential } from '../../../src/api/ai-gateway/pod/OwnerPodAccess';
import type { SolidSessionFactory } from '../../../src/api/auth/SolidSessionFactory';
import { MultiAuthenticator } from '../../../src/api/auth/MultiAuthenticator';
import type { Authenticator } from '../../../src/api/auth/Authenticator';
import { PodChatKitStore } from '../../../src/api/chatkit/pod-store';
import { InMemoryStore, type StoreContext } from '../../../src/api/chatkit/store';
import { registerPodInvocationProxyRoutes } from '../../../src/api/handlers/PodInvocationProxyHandler';
import { registerTaskRoutes } from '../../../src/api/handlers/TaskHandler';
import { registerLocalRunDeliveryRoute } from '../../../src/api/handlers/LocalRunDeliveryHandler';

import { createRootCausalChain } from '../../../src/api/runs/CausalChain';
import {
  InlineRunExecutionBackend,
  XPOD_RUN_CANCEL_REQUESTED_EVENT,
} from '../../../src/api/runs/InlineRunExecutionBackend';
import { GatewayProxy } from '../../../src/runtime/Proxy';
import type { Supervisor } from '../../../src/supervisor/Supervisor';
import { PiAgentRuntimeDriver } from '../../../src/api/runs/PiAgentRuntimeDriver';
import { acceptScheduledLocalRun } from '../../../src/api/runs/ScheduledLocalRun';
import { RunStatus } from '../../../src/api/runs/schema';
import { SuperAgentHost } from '../../../src/api/runs/SuperAgentHost';
import { SUPERAGENT_ORCHESTRATION_TOOL_NAMES } from '../../../src/api/runs/SuperAgentTools';
import {
  TaskAuthBindingKind,
  TaskAuthBindingService,
  TaskAuthBindingStatus,
} from '../../../src/api/tasks/TaskAuthBinding';
import { TASK_CREDENTIAL_REF_PREFIX } from '../../../src/api/tasks/TaskCredentialStore';
import { TaskTriggerKind } from '../../../src/api/tasks/schema';
import { TaskService } from '../../../src/api/tasks/TaskService';
import {
  executeRdfSparqlCommand,
  type PodSparqlLiveSchemaSummary,
} from '../../../src/cli/commands/rdf';
import { askWorker, executeSuperAgentControlCommand } from '../../../src/cli/commands/superagent-control';
import { executeTaskCancelCommand, executeTaskDispatchCommand } from '../../../src/cli/commands/task';
import { executeReportSubmitCommand } from '../../../src/cli/commands/report';
import type { SolidFS } from '../../../src/solidfs';
import { MacOSSandbox } from '../../../src/terminal/sandbox';

const TEST_ROOT = path.join(process.cwd(), '.test-data', 'superagent-http-orchestration');
const IDP_ORIGIN = 'https://id.example/';
const WEB_ID = `${IDP_ORIGIN}alice/profile/card#me`;
const POD_URL = 'https://storage.example/alice/';
const TASK_CREDENTIAL_REF = `${TASK_CREDENTIAL_REF_PREFIX}http_orch_grant_1`;
const DIST_WORKER_PATH = path.join(process.cwd(), 'dist', 'api', 'runs', 'PiAgentRuntimeWorker.js');

interface CapturedInferenceRequest {
  authorization?: string;
  model?: string;
  messages: Array<Record<string, any>>;
  toolNames: string[];
}

interface ScriptedInferenceReply {
  text?: string;
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
}

function createInMemorySolidPod(seedDocuments: Record<string, string> = {}) {
  const store = new Store();
  const engine = new QueryEngine();

  for (const [docUrl, ttl] of Object.entries(seedDocuments)) {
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

  const scopedView = (sparqlEndpointUrl: string): Store => {
    const scopePrefix = sparqlEndpointUrl.replace(/-\/sparql(?:\?.*)?$/u, '');
    const quads = store
      .getQuads(null, null, null, null)
      .filter((q) => q.graph.value.startsWith(scopePrefix))
      .map((q) => DataFactory.quad(q.subject, q.predicate, q.object));
    return new Store(quads);
  };

  const podFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();

    if (url.includes('/-/sparql')) {
      const parsedUrl = new URL(url);
      const query = method === 'GET'
        ? (parsedUrl.searchParams.get('query') ?? '')
        : String(init?.body ?? '');
      const view = scopedView(url);
      if (/^\s*(?:PREFIX\s+\S+\s+<[^>]+>\s*)*ASK\b/iu.test(query)) {
        const result = await engine.queryBoolean(query, { sources: [view] });
        return new Response(JSON.stringify({ head: {}, boolean: result }), {
          status: 200,
          headers: { 'content-type': 'application/sparql-results+json' },
        });
      }
      const stream = await engine.queryBindings(query, { sources: [view] });
      const rows = await stream.toArray();
      const vars = new Set<string>();
      const bindings: Array<Record<string, unknown>> = [];
      for (const row of rows) {
        const entry: Record<string, unknown> = {};
        for (const [key, term] of row) {
          vars.add(key.value);
          if (term.termType === 'NamedNode') {
            entry[key.value] = { type: 'uri', value: term.value };
          } else if (term.termType === 'Literal') {
            entry[key.value] = { type: 'literal', value: term.value };
          } else {
            entry[key.value] = { type: 'bnode', value: term.value };
          }
        }
        bindings.push(entry);
      }
      return new Response(JSON.stringify({ head: { vars: [...vars] }, results: { bindings } }), {
        status: 200,
        headers: { 'content-type': 'application/sparql-results+json' },
      });
    }

    if (method === 'PATCH') {
      applySparqlUpdate(url, String(init?.body ?? ''));
      return new Response(null, { status: 204, headers: { etag: strongEtag(serializeDocument(url)) } });
    }
    if (method === 'PUT') {
      const headers = new Headers(init?.headers);
      const existing = serializeDocument(url);
      const ifMatch = headers.get('if-match');
      if ((ifMatch && (!existing.trim() || ifMatch !== strongEtag(existing))) ||
          (headers.get('if-none-match') === '*' && existing.trim())) {
        return new Response(null, { status: 412 });
      }
      const graphNode = DataFactory.namedNode(url);
      store.removeQuads(store.getQuads(null, null, null, graphNode));
      const body = String(init?.body ?? '');
      if (body.trim()) {
        for (const quad of new Parser({ baseIRI: url }).parse(body)) {
          store.addQuad(DataFactory.quad(quad.subject, quad.predicate, quad.object, graphNode));
        }
      }
      return new Response(null, { status: 201, headers: { etag: strongEtag(serializeDocument(url)) } });
    }
    if (method === 'HEAD') {
      const ttl = serializeDocument(url);
      return ttl.trim()
        ? new Response(null, { status: 200, headers: { 'content-type': 'text/turtle', etag: strongEtag(ttl) } })
        : new Response(null, { status: 404 });
    }
    if (method === 'GET') {
      const ttl = serializeDocument(url);
      return ttl.trim()
        ? new Response(ttl, { status: 200, headers: { 'content-type': 'text/turtle', etag: strongEtag(ttl) } })
        : new Response('Not Found', { status: 404 });
    }
    return new Response(null, { status: 405 });
  });

  return { store, podFetch };
}

function createDiffStagedTestSolidFs(canonicalDir: string) {
  const stagingRoot = fs.mkdtempSync(path.join(TEST_ROOT, 'staging-'));

  const listRecursive = (dir: string, base = dir): Map<string, Buffer> => {
    const out = new Map<string, Buffer>();
    if (!fs.existsSync(dir)) return out;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        for (const [rel, buf] of listRecursive(full, base)) out.set(rel, buf);
      } else if (entry.isFile()) {
        out.set(path.relative(base, full), fs.readFileSync(full));
      }
    }
    return out;
  };

  const solidfs: SolidFS = {
    prepare: async (input) => {
      const stagingDir = fs.mkdtempSync(path.join(stagingRoot, 'run-'));
      const baseline = listRecursive(canonicalDir);
      for (const [rel, buf] of baseline) {
        const dest = path.join(stagingDir, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, buf);
      }
      const manifest = { workspace: input.workspace, cwd: stagingDir, projection: 'copy' as const, entries: [] };
      return {
        cwd: stagingDir,
        manifest,
        commit: async () => {
          for (const [rel, buf] of listRecursive(stagingDir)) {
            const before = baseline.get(rel);
            if (!before || !before.equals(buf)) {
              const target = path.join(canonicalDir, rel);
              fs.mkdirSync(path.dirname(target), { recursive: true });
              fs.writeFileSync(target, buf);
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
  return solidfs;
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

async function waitForCondition(predicate: () => Promise<boolean> | boolean, timeoutMs = 25_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

function runProcessCapture(
  proc: ReturnType<MacOSSandbox['launch']>['process'],
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    proc.stdout?.on('data', (chunk) => out.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    proc.stderr?.on('data', (chunk) => err.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    proc.on('error', reject);
    proc.on('close', (code) => resolve({
      code,
      stdout: Buffer.concat(out).toString('utf8'),
      stderr: Buffer.concat(err).toString('utf8'),
    }));
  });
}

describe('SuperAgent Read-Only OS Sandbox & Standard HTTP Control Plane', () => {
  afterAll(() => {
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  });

  it('enforces readOnlyWorkdir and denyReadPaths at the OS kernel level in MacOSSandbox while allowing workdir reads and localhost curl', async () => {
    const sandbox = new MacOSSandbox();
    if (process.platform !== 'darwin' || !sandbox.isAvailable()) {
      return;
    }

    fs.mkdirSync(TEST_ROOT, { recursive: true });
    const workdir = fs.mkdtempSync(path.join(TEST_ROOT, 'ro-workdir-'));
    const secretDir = fs.mkdtempSync(path.join(TEST_ROOT, 'denied-secret-'));
    fs.writeFileSync(path.join(workdir, 'readme.txt'), 'WORK_READ_OK\n', 'utf8');
    fs.writeFileSync(path.join(secretDir, 'id_rsa'), 'SUPER_SECRET_KEY\n', 'utf8');

    const localServer = http.createServer((_req, res) => {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true, ping: 'pong' }));
    });
    await new Promise<void>((resolve) => localServer.listen(0, '127.0.0.1', () => resolve()));
    const address = localServer.address();
    if (!address || typeof address === 'string') {
      throw new Error('Failed to bind local test HTTP server');
    }
    const localUrl = `http://127.0.0.1:${address.port}/ping`;

    try {
      const env = { PATH: process.env.PATH ?? '/usr/bin:/bin' };

      // 1. Writing to workdir is physically denied by macOS Seatbelt kernel policy.
      const writeAttempt = await runProcessCapture(sandbox.launch({
        workdir,
        command: '/bin/sh',
        args: ['-c', `echo hacked > "${path.join(workdir, 'hacked.txt')}"`],
        env,
        readOnlyWorkdir: true,
        denyReadPaths: [secretDir],
      }).process);
      expect(writeAttempt.code).not.toBe(0);
      expect(writeAttempt.stderr).toMatch(/Operation not permitted/i);
      expect(fs.existsSync(path.join(workdir, 'hacked.txt'))).toBe(false);

      // 2. Reading a denied sensitive host directory is physically denied by macOS Seatbelt.
      const secretReadAttempt = await runProcessCapture(sandbox.launch({
        workdir,
        command: '/bin/sh',
        args: ['-c', `cat "${path.join(secretDir, 'id_rsa')}"`],
        env,
        readOnlyWorkdir: true,
        denyReadPaths: [secretDir],
      }).process);
      expect(secretReadAttempt.code).not.toBe(0);
      expect(secretReadAttempt.stdout).not.toContain('SUPER_SECRET_KEY');
      expect(secretReadAttempt.stderr).toMatch(/Operation not permitted/i);

      // 3. Reading workdir and curling the local HTTP gateway both succeed cleanly.
      const allowedAttempt = await runProcessCapture(sandbox.launch({
        workdir,
        command: '/bin/sh',
        args: ['-c', `cat "${path.join(workdir, 'readme.txt')}" && curl -sf "${localUrl}"`],
        env,
        readOnlyWorkdir: true,
        denyReadPaths: [secretDir],
      }).process);
      expect(allowedAttempt.code).toBe(0);
      expect(allowedAttempt.stdout).toContain('WORK_READ_OK');
      expect(allowedAttempt.stdout).toContain('"ping":"pong"');
    } finally {
      await new Promise<void>((resolve, reject) => localServer.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it('routes Authorization: Bearer xpod_inv_v1.* on Solid Pod URLs to API server without admin proxy attestation headers while keeping human DPoP/Bearer/anonymous traffic on CSS', async () => {
    const apiHits: Array<{ method?: string; url?: string; auth?: string; headers: http.IncomingHttpHeaders }> = [];
    const cssHits: Array<{ method?: string; url?: string; auth?: string }> = [];

    const apiServer = http.createServer((req, res) => {
      apiHits.push({ method: req.method, url: req.url, auth: req.headers.authorization, headers: { ...req.headers } });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ target: 'api', url: req.url }));
    });
    const cssServer = http.createServer((req, res) => {
      cssHits.push({ method: req.method, url: req.url, auth: req.headers.authorization });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ target: 'css', url: req.url }));
    });

    await new Promise<void>((resolve) => apiServer.listen(0, '127.0.0.1', resolve));
    await new Promise<void>((resolve) => cssServer.listen(0, '127.0.0.1', resolve));
    const apiPort = (apiServer.address() as { port: number }).port;
    const cssPort = (cssServer.address() as { port: number }).port;

    const fakeSupervisor = {
      getAllStatus: () => ({}),
      isReady: () => true,
      getLogs: () => [],
      restart: async () => false,
    } as unknown as Supervisor;

    const proxy = new GatewayProxy(0, fakeSupervisor, '127.0.0.1', {
      baseUrl: 'http://127.0.0.1',
      internalAdminAuthSecret: 'test-internal-admin-secret-never-attach-to-agents',
    });
    proxy.setTargets({
      api: `http://127.0.0.1:${apiPort}`,
      css: `http://127.0.0.1:${cssPort}`,
    });
    await proxy.start();
    const proxyPort = ((proxy as any).server.address() as { port: number }).port;
    const proxyUrl = `http://127.0.0.1:${proxyPort}`;

    try {
      // Agent invocation token on Solid Pod URLs -> routed to API Server with ZERO admin proxy attestation headers!
      const invSparql = await fetch(`${proxyUrl}/alice/.data/-/sparql`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer   xpod_inv_v1.test.payload',
          'content-type': 'application/sparql-query',
          'x-xpod-admin-proxy-loopback': '1',
        },
        body: 'SELECT ?s WHERE { ?s ?p ?o } LIMIT 1',
      });
      expect(invSparql.status).toBe(200);
      expect(await invSparql.json()).toMatchObject({ target: 'api', url: '/alice/.data/-/sparql' });

      const invPatch = await fetch(`${proxyUrl}/alice/.data/task/index.ttl`, {
        method: 'PATCH',
        headers: {
          authorization: 'Bearer xpod_inv_v1.test.payload',
          'content-type': 'application/sparql-update',
        },
        body: 'INSERT DATA { <#t> a <https://undefineds.co/ns#Task> . }',
      });
      expect(invPatch.status).toBe(200);
      expect(await invPatch.json()).toMatchObject({ target: 'api', url: '/alice/.data/task/index.ttl' });

      // B4: Untrusted agent invocation requests must NEVER carry x-xpod-admin-proxy-* headers!
      expect(apiHits).toHaveLength(2);
      for (const hit of apiHits) {
        const adminHeaderKeys = Object.keys(hit.headers).filter((key) => key.toLowerCase().startsWith('x-xpod-admin-proxy'));
        expect(adminHeaderKeys, `admin proxy headers on ${hit.url}`).toEqual([]);
      }

      // Human Solid DPoP, normal OIDC Bearer, and anonymous -> routed to CSS!
      for (const [label, authHeader] of [
        ['DPoP', 'DPoP eyJhbGciOiJFUzI1NiJ9.human'],
        ['OIDC Bearer', 'Bearer eyJhbGciOiJSUzI1NiJ9.human-oidc'],
        ['Anonymous', undefined],
      ] as const) {
        const res = await fetch(`${proxyUrl}/alice/notes/item.ttl`, {
          method: 'GET',
          headers: authHeader ? { authorization: authHeader } : {},
        });
        expect(res.status, label).toBe(200);
        expect(await res.json(), label).toMatchObject({ target: 'css', url: '/alice/notes/item.ttl' });
      }

      expect(cssHits).toHaveLength(3);
    } finally {
      await proxy.stop();
      await new Promise<void>((resolve) => apiServer.close(() => resolve()));
      await new Promise<void>((resolve) => cssServer.close(() => resolve()));
    }
  });

  it('blocks upstream 3xx redirects (redirect: manual) and enforces bounded streaming limits on LDP and SPARQL reads (B1)', async () => {
    const observedRedirects: Array<RequestRedirect | undefined> = [];
    let streamChunksRead = 0;

    const fakePodFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      observedRedirects.push(init?.redirect);
      const url = String(input);
      if (url.includes('redirect-target')) {
        return new Response('', {
          status: 302,
          headers: { location: `${POD_URL}settings/credentials.ttl` },
        });
      }
      if (url.includes('redirect-scope/-/sparql')) {
        return new Response('', {
          status: 302,
          headers: { location: `${POD_URL}settings/-/sparql` },
        });
      }
      if (url.includes('huge-ldp.bin')) {
        // Streaming >4 MiB payload with no Content-Length to prove incremental abort stops reading early!
        const chunkSize = 256 * 1024;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            streamChunksRead += 1;
            if (streamChunksRead > 64) {
              controller.close();
              return;
            }
            controller.enqueue(new Uint8Array(chunkSize));
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'application/octet-stream' },
        });
      }
      if (url.includes('huge-sparql/-/sparql')) {
        return new Response('x', {
          status: 200,
          headers: {
            'content-type': 'application/sparql-results+json',
            'content-length': String(9 * 1024 * 1024),
          },
        });
      }
      return new Response('ok', { status: 200 });
    });

    const codec = new AesInvocationTokenCodec({
      active: { kid: 'b1', secret: '1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef' },
    });
    const server = new ApiServer({
      port: 0,
      host: '127.0.0.1',
      authMiddleware: new AuthMiddleware({
        authenticator: new GatewayApiKeyAuthenticator({
          deployment: 'local',
          invocationTokenCodec: codec,
        }),
      }),
    });
    registerPodInvocationProxyRoutes(server, {
      superAgentHost: {} as any,
      store: {} as any,
      podAccess: { getPodFetch: async () => fakePodFetch as unknown as typeof fetch } as any,
      podBaseUrlResolver: async (owner) => (owner === WEB_ID ? POD_URL : undefined),
    });

    await server.start();
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to start B1 test server');
    }
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const now = new Date();
      const token = codec.encode({
        deployment: 'local',
        audience: baseUrl,
        issuer: baseUrl,
        webId: WEB_ID,
        scopes: ['models:read', 'inference:write', 'sparql:read'],
        issuedAt: now,
        expiresAt: new Date(now.getTime() + 60_000),
        taskCredential: { credentialRef: TASK_CREDENTIAL_REF, version: 1 },
        actor: {
          agentRole: 'worker',
          agentId: 'worker-reader',
          runId: 'task/t1/2026/12/03/runs.ttl#run_b1',
          threadId: 'task/t1/index.ttl#th1',
          taskId: 'index.ttl#t1',
        },
      });

      const ldpRedirectRes = await fetch(`${baseUrl}/alice/notes/redirect-target.ttl`, {
        method: 'GET',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(ldpRedirectRes.status).toBe(502);
      expect(await ldpRedirectRes.json()).toMatchObject({ error: { code: 'UPSTREAM_REDIRECT_BLOCKED' } });

      const sparqlRedirectRes = await fetch(`${baseUrl}/alice/redirect-scope/-/sparql`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/sparql-query',
        },
        body: 'SELECT ?s WHERE { ?s ?p ?o } LIMIT 1',
      });
      expect(sparqlRedirectRes.status).toBe(502);
      expect(await sparqlRedirectRes.json()).toMatchObject({ error: { code: 'UPSTREAM_REDIRECT_BLOCKED' } });

      const hugeLdpRes = await fetch(`${baseUrl}/alice/notes/huge-ldp.bin`, {
        method: 'GET',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(hugeLdpRes.status).toBe(413);
      expect(await hugeLdpRes.json()).toMatchObject({ error: { code: 'PAYLOAD_TOO_LARGE' } });
      // Must have aborted shortly after crossing 4 MiB (17 chunks of 256 KiB) rather than draining all 64 chunks!
      expect(streamChunksRead).toBeLessThan(24);

      const hugeSparqlRes = await fetch(`${baseUrl}/alice/huge-sparql/-/sparql`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/sparql-query',
        },
        body: 'SELECT ?s WHERE { ?s ?p ?o } LIMIT 1',
      });
      expect(hugeSparqlRes.status).toBe(502);
      expect(await hugeSparqlRes.json()).toMatchObject({ error: { code: 'UPSTREAM_RESPONSE_TOO_LARGE' } });

      expect(observedRedirects).toEqual(['manual', 'manual', 'manual', 'manual']);
    } finally {
      await server.stop();
    }
  });

  it('configures runFinishedFunction idempotency and emits xpod/run.cancel_requested via emitRunCancel', async () => {
    const sentEvents: Array<Record<string, unknown>> = [];
    const fakeClient = {
      id: 'xpod-managed-agents',
      createFunction: vi.fn((opts: Record<string, unknown>, handler: unknown) => ({ opts, handler })),
      send: vi.fn(async (event: Record<string, unknown>) => {
        sentEvents.push(event);
        return { ids: ['evt-1'] };
      }),
    };

    const backend = new InlineRunExecutionBackend({
      client: fakeClient as any,
      durableDelivery: true,
      executeInline: false,
    });

    expect(backend.getCancelRequestedEventName()).toBe(XPOD_RUN_CANCEL_REQUESTED_EVENT);
    const finishedFnOpts = (backend.runFinishedFunction as unknown as { opts: Record<string, unknown> }).opts;
    expect(finishedFnOpts.idempotency).toBe('event.data.executionKey');

    await backend.emitRunCancel('task/t1/2026/12/03/runs.ttl#run-99');
    expect(sentEvents).toEqual([
      {
        name: XPOD_RUN_CANCEL_REQUESTED_EVENT,
        data: {
          source: 'production',
          runId: 'task/t1/2026/12/03/runs.ttl#run-99',
        },
      },
    ]);
  });

  it('eliminates legacy Agent REST wrappers, enforces PodInvocationProxyHandler security & RDF control plane invariants, supports custom user containers & CLI, and invalidates rotated/revoked TaskCredentials', async () => {
    fs.mkdirSync(TEST_ROOT, { recursive: true });
    const workspaceDir = fs.mkdtempSync(path.join(TEST_ROOT, 'auth-ws-'));
    const workspaceRef = pathToFileURL(workspaceDir).href;

    const pod = createInMemorySolidPod({
      [`${POD_URL}settings/credentials.ttl`]: `@prefix udfs: <https://undefineds.co/ns#>.
<${POD_URL}settings/credentials.ttl#cred1> udfs:apiKey "SECRET_PROVIDER_KEY" .`,
      [`${POD_URL}.internal/secret.ttl`]: `@prefix ex: <https://example.org/ns#>.
<${POD_URL}.internal/secret.ttl#s1> ex:secret "INTERNAL_ONLY" .`,
      [`${POD_URL}.data/custom-crm/items.ttl`]: `@prefix ex: <https://example.org/ns#>.
@prefix udfs: <https://undefineds.co/ns#>.
<${POD_URL}.data/custom-crm/items.ttl#rel1> a ex:ReleaseItem ;
  ex:milestone "v2.0" ;
  ex:owner "alice" .
<${POD_URL}.data/custom-crm/items.ttl#task_ext> a udfs:Task ;
  ex:priorityTier "P0" .`,
      [`${POD_URL}notes/items.ttl`]: `@prefix ex: <https://example.org/ns#>.
<${POD_URL}notes/items.ttl#note1> a ex:FieldNote ;
  ex:tag "architecture" .`,
      [`${POD_URL}projects/roadmap.ttl`]: `@prefix ex: <https://example.org/ns#>.
<${POD_URL}projects/roadmap.ttl#p1> a ex:ProjectItem ;
  ex:phase "solid-native" .`,
    });

    let activeCredential: TaskPodCredential | undefined = {
      credentialRef: TASK_CREDENTIAL_REF,
      version: 2,
      clientId: 'task-client-v2',
      clientSecret: 'never-leak-client-secret',
    };

    const taskCredentials = {
      activeFor: async (ownerWebId: string) => (ownerWebId === WEB_ID ? activeCredential : undefined),
      forRef: async (input: { credentialRef: string; ownerWebId: string; version?: number }) => {
        if (!activeCredential || input.ownerWebId !== WEB_ID || input.credentialRef !== activeCredential.credentialRef) {
          return undefined;
        }
        if (input.version !== undefined && input.version !== activeCredential.version) {
          return undefined;
        }
        return activeCredential;
      },
    };

    const sessions = {
      session: vi.fn(async () => ({
        webId: WEB_ID,
        accessToken: 'solid-access-token',
        expiresAt: Date.now() + 60_000,
      })),
      invalidate: vi.fn(),
    } as unknown as SolidSessionFactory;

    const ownerPodAccess = new OwnerPodAccess({
      sessions,
      taskCredentials,
      fetch: pod.podFetch as unknown as typeof fetch,
    });

    const podStore = new PodChatKitStore({
      podAccess: ownerPodAccess,
      podBaseUrlResolver: async (owner) => (owner === WEB_ID ? POD_URL : undefined),
    });

    const taskAuthBindingService = new TaskAuthBindingService<StoreContext>({
      repository: podStore,
      taskCredentials,
    });

    const codec = new AesInvocationTokenCodec({
      active: { kid: 'k1', secret: 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789' },
    });

    const emittedCancelRunIds: string[] = [];
    let taskService!: TaskService<StoreContext>;
    const superAgentHost = new SuperAgentHost<StoreContext>({
      store: podStore,
      getTaskService: () => taskService,
      resolveRunContext: async (bindingId, ctx) => taskAuthBindingService.resolveRunContext(bindingId, ctx),
      emitRunCancel: async (runId) => {
        emittedCancelRunIds.push(runId);
      },
      dispatchInBackground: false,
      wakeInBackground: false,
    });

    taskService = new TaskService<StoreContext>({
      store: podStore,
      executeRuns: false,
    });

    const humanAuthenticator: Authenticator = {
      canAuthenticate: (req) => req.headers.authorization === 'Bearer human-solid-session',
      authenticate: async () => ({
        success: true,
        context: {
          type: 'solid',
          webId: WEB_ID,
          accountId: WEB_ID,
          viaApiKey: true,
          clientId: 'human-client',
          clientSecret: 'human-secret',
          tokenType: 'Bearer',
        },
      }),
    };

    const gatewayAuthenticator = new GatewayApiKeyAuthenticator({
      deployment: 'local',
      invocationTokenCodec: codec,
    });

    const server = new ApiServer({
      port: 0,
      host: '127.0.0.1',
      authMiddleware: new AuthMiddleware({
        authenticator: new MultiAuthenticator({
          authenticators: [humanAuthenticator, gatewayAuthenticator],
        }),
      }),
    });

    registerTaskRoutes(server, {
      taskService,
      runStore: podStore,
    });

    // Sensitive sibling endpoints that MUST reject xpod_inv_v1 with 401.
    for (const [method, routePath] of [
      ['POST', '/v1/chatkit'],
      ['POST', '/api/ai/task-credentials'],
      ['GET', '/api/ai/gateway/keys'],
    ] as const) {
      server.route(method, routePath, async (_req, res) => {
        res.statusCode = 200;
        res.end(JSON.stringify({ leaked: true }));
      });
    }

    const workerDeviceId = 'mini-fixture';
    const workerAttemptId = 'accepted-attempt';
    let workerOrigin: string;
    const delivered = new Set<string>();
    registerLocalRunDeliveryRoute(server, {
      podBaseUrlResolver: async (owner) => (owner === WEB_ID ? POD_URL : undefined),
      resolveDevice: vi.fn(async () => undefined),
      async receiveWorkerMessage(message, scope, capabilityDigest) {
        if (!capabilityDigest || scope.webId !== WEB_ID || scope.podIri !== POD_URL ||
            scope.deviceId !== workerDeviceId || message.attemptId !== workerAttemptId) return undefined;
        const authorization = await podStore.applySuperAgentControl({
          taskId: message.parentTaskId, threadId: message.parentThreadId,
          operation: { type: 'verify', action: 'message', actionId: message.actionId, digest: message.digest, capabilityDigest },
        }, { userId: WEB_ID, podUrl: POD_URL, auth: { type: 'solid', webId: WEB_ID },
          taskCredential: { credentialRef: TASK_CREDENTIAL_REF, version: 2 } });
        if (authorization.status !== 'verified') return undefined;
        if (message.operation === 'send') {
          delivered.add(message.actionId);
          return { status: 'queued' };
        }
        return delivered.has(message.actionId) ? { status: 'replied', reply: 'Output is verification.txt' } : { status: 'missing' };
      },
    });
    registerPodInvocationProxyRoutes(server, {
      superAgentHost,
      store: podStore,
      podAccess: ownerPodAccess,
      podBaseUrlResolver: async (owner) => (owner === WEB_ID ? POD_URL : undefined),
      workerMessageOrigin: async (scope) => scope.webId === WEB_ID && scope.podIri === POD_URL &&
        scope.deviceId === workerDeviceId ? workerOrigin : undefined,
    });

    await server.start();
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to start ApiServer');
    }
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    workerOrigin = baseUrl;

    try {
      const boundContext = await taskAuthBindingService.resolveRunContext(TASK_CREDENTIAL_REF, {
        userId: WEB_ID,
        podUrl: POD_URL,
        auth: { type: 'solid', webId: WEB_ID },
      });
      expect(boundContext).toBeDefined();

      const authBinding = {
        id: TASK_CREDENTIAL_REF,
        kind: TaskAuthBindingKind.SOLID_CLIENT_CREDENTIALS,
        webId: WEB_ID,
        clientId: 'task-client-v2',
        status: TaskAuthBindingStatus.ACTIVE,
        createdAt: Math.floor(Date.now() / 1000),
      };

      const rootChain = createRootCausalChain({
        rootTriggerId: 'trig-http-auth',
        agentId: 'superagent',
        maxHops: 6,
      });

      const parentCreated = await taskService.createTask({
        title: 'Root SuperAgent Solid-Native task',
        prompt: 'Orchestrate over pure Solid Pod URLs',
        workspace: workspaceRef,
        runner: 'pi:pi',
        triggerKind: TaskTriggerKind.ONCE,
        authBinding,
        agentId: 'superagent',
        agentRole: 'superagent',
        causalChain: rootChain,
      }, boundContext!);

      const issuer = new AiConnectionsInvocationKeyIssuer({
        codec,
        deployment: 'local',
        baseUrl: `${baseUrl}/v1`,
        audience: baseUrl,
        issuer: baseUrl,
      });

      const workerToken = (await issuer.issue({
        ...boundContext!,
        actor: {
          agentRole: 'worker',
          agentId: 'worker-coder',
          runId: 'task/worker/2026/12/03/runs.ttl#run_w_1',
          threadId: 'task/worker/index.ttl#thread_w',
          taskId: 'index.ttl#task_w',
        },
      })).apiKey;

      // Worker token with explicit sparql:read scope (for read-only Pod access testing)
      const now = new Date();
      const workerReadOnlyToken = codec.encode({
        deployment: 'local',
        audience: baseUrl,
        issuer: baseUrl,
        webId: WEB_ID,
        scopes: ['models:read', 'inference:write', 'sparql:read'],
        issuedAt: now,
        expiresAt: new Date(now.getTime() + 600_000),
        taskCredential: { credentialRef: TASK_CREDENTIAL_REF, version: 2 },
        actor: {
          agentRole: 'worker',
          agentId: 'worker-reader',
          runId: 'task/worker/2026/12/03/runs.ttl#run_w_ro',
          threadId: 'task/worker/index.ttl#thread_w',
          taskId: 'index.ttl#task_w',
        },
      });

      const superAgentToken = (await issuer.issue({
        ...boundContext!,
        actor: {
          agentRole: 'superagent',
          agentId: 'superagent',
          runId: parentCreated.run!.id,
          threadId: parentCreated.task.thread,
          taskId: parentCreated.task.id,
        },
      })).apiKey;

      // 1. ALL legacy Agent REST wrapper endpoints return 404 across superagent, worker, and human sessions!
      for (const token of [superAgentToken, workerToken, 'human-solid-session']) {
        for (const [method, routePath] of [
          ['POST', '/v1/pod/sparql'],
          ['GET', '/v1/pod/sparql/schema'],
          ['POST', '/api/reports'],
          ['POST', `/api/tasks/${encodeURIComponent(parentCreated.task.id)}/cancel`],
          ['POST', '/v1/superagent/tasks/dispatch'],
        ] as const) {
          const res = await fetch(`${baseUrl}${routePath}`, {
            method,
            headers: { authorization: `Bearer ${token}` },
          });
          expect(res.status, `removed ${method} ${routePath}`).toBe(404);
        }
      }

      // POST /api/tasks with xpod_inv_v1 returns 401 (TaskHandler is purely human UI now!),
      // while human interactive POST /api/tasks (todo) continues returning 200!
      for (const invToken of [superAgentToken, workerToken]) {
        const res = await fetch(`${baseUrl}/api/tasks`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${invToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ kind: 'todo', prompt: 'hijack', workspace: workspaceRef }),
        });
        expect(res.status).toBe(401);
      }

      const humanTodoRes = await fetch(`${baseUrl}/api/tasks`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer human-solid-session',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          kind: 'todo',
          prompt: 'Human checklist item',
          workspace: workspaceRef,
        }),
      });
      expect(humanTodoRes.status).toBe(200);
      const humanTodo = await humanTodoRes.json() as { task: { instruction: string } };
      expect(humanTodo.task.instruction).toBe('Human checklist item');

      // Non-invocation caller (human or anonymous) hitting catch-all Pod path on API server gets 404 (Guard 0).
      expect((await fetch(`${baseUrl}/alice/notes/items.ttl`)).status).toBe(404);
      expect((await fetch(`${baseUrl}/alice/notes/items.ttl`, {
        headers: { authorization: 'Bearer human-solid-session' },
      })).status).toBe(404);

      // B3: Percent-encoded reserved API prefixes MUST be rejected (401 or 404)!
      for (const [method, encodedReservedPath] of [
        ['POST', '/%61pi/tasks'],
        ['GET', '/%761/admin'],
        ['GET', '/%73ervice/logs'],
      ] as const) {
        const res = await fetch(`${baseUrl}${encodedReservedPath}`, {
          method,
          headers: { authorization: `Bearer ${superAgentToken}` },
        });
        expect([401, 404], `encoded reserved ${method} ${encodedReservedPath}`).toContain(res.status);
      }

      // 2. Cross-tenant & sensitive path hard blocks (403)!
      for (const [method, badPath, contentType, body] of [
        ['POST', '/bob/.data/-/sparql', 'application/sparql-query', 'SELECT ?s WHERE { ?s ?p ?o } LIMIT 5'],
        ['GET', '/bob/notes/items.ttl', undefined, undefined],
        ['GET', '/alice/settings/credentials.ttl', undefined, undefined],
        ['POST', '/alice/settings/-/sparql', 'application/sparql-query', 'SELECT ?s WHERE { ?s ?p ?o } LIMIT 5'],
        ['GET', '/alice/.internal/secret.ttl', undefined, undefined],
        ['GET', '/alice/notes/items.ttl.acl', undefined, undefined],
        ['GET', '/alice/notes/items.ttl.acp', undefined, undefined],
        ['GET', '/alice/notes/items.ttl.meta', undefined, undefined],
        ['POST', '/alice/-/sparql', 'application/sparql-query', 'SELECT ?s WHERE { ?s ?p ?o } LIMIT 5'],
        ['GET', '/alice/', undefined, undefined],
      ] as const) {
        const res = await fetch(`${baseUrl}${badPath}`, {
          method,
          headers: {
            authorization: `Bearer ${superAgentToken}`,
            ...(contentType ? { 'content-type': contentType } : {}),
          },
          ...(body ? { body } : {}),
        });
        expect(res.status, `blocked ${method} ${badPath}`).toBe(403);
      }

      // 3. Worker read-only vs write isolation!
      // Worker with sparql:read IS allowed read-only POST <pod>/<scope>/-/sparql and GET <pod>/notes/items.ttl!
      const workerSparqlRes = await fetch(`${baseUrl}/alice/notes/-/sparql`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${workerReadOnlyToken}`,
          'content-type': 'application/sparql-query',
          accept: 'application/sparql-results+json',
        },
        body: 'SELECT ?note ?tag WHERE { ?note a <https://example.org/ns#FieldNote> ; <https://example.org/ns#tag> ?tag . } LIMIT 5',
      });
      expect(workerSparqlRes.status).toBe(200);
      const workerSparqlJson = await workerSparqlRes.json() as { results: { bindings: Array<Record<string, { value: string }>> } };
      expect(workerSparqlJson.results.bindings).toHaveLength(1);
      expect(workerSparqlJson.results.bindings[0].tag.value).toBe('architecture');

      const workerGetRes = await fetch(`${baseUrl}/alice/notes/items.ttl`, {
        method: 'GET',
        headers: { authorization: `Bearer ${workerReadOnlyToken}`, accept: 'text/turtle' },
      });
      expect(workerGetRes.status).toBe(200);
      expect(await workerGetRes.text()).toContain('FieldNote');

      // Worker (BOTH default and read-only) is REJECTED on PATCH/PUT task & report mutations!
      for (const wToken of [workerToken, workerReadOnlyToken]) {
        for (const [method, targetPath] of [
          ['PATCH', '/alice/.data/task/index.ttl'],
          ['PUT', '/alice/.data/task/index.ttl'],
          ['PATCH', '/alice/.data/reports/2026/12/03/reports.ttl'],
          ['PUT', '/alice/.data/reports/2026/12/03/reports.ttl'],
        ] as const) {
          const res = await fetch(`${baseUrl}${targetPath}`, {
            method,
            headers: {
              authorization: `Bearer ${wToken}`,
              'content-type': 'application/sparql-update',
            },
            body: 'PREFIX udfs: <https://undefineds.co/ns#> INSERT DATA { <#t> a udfs:Task ; udfs:instruction "hijack" . }',
          });
          expect(res.status, `worker denied ${method} ${targetPath}`).toBe(401);
        }
      }

      // 4. Thin CLI wrappers work cleanly with XPOD_POD_URL + XPOD_GATEWAY_URL + XPOD_INVOCATION_TOKEN against PURE Solid Pod URLs!
      const cliEnv = {
        XPOD_POD_URL: POD_URL,
        XPOD_GATEWAY_URL: baseUrl,
        XPOD_INVOCATION_TOKEN: superAgentToken,
      };

      const schemaText = String(await executeRdfSparqlCommand({ schema: true, asText: true }, { env: cliEnv }));
      expect(schemaText).toContain('Xpod Read-Only Pod SPARQL Schema');
      expect(schemaText).toContain('udfs:Task');
      expect(schemaText).toContain('Discovered User/Custom Tables');
      expect(schemaText).toContain('ReleaseItem');
      expect(schemaText).toContain('https://example.org/ns#milestone');
      expect(schemaText).toContain('https://example.org/ns#owner');
      expect(schemaText).toContain('https://example.org/ns#priorityTier');

      // Custom non-sensitive user containers (notes/, projects/, .data/custom-crm/) work for BOTH --schema AND SPARQL SELECT!
      const notesSchema = await executeRdfSparqlCommand({ schema: true, scope: 'notes/' }, { env: cliEnv }) as PodSparqlLiveSchemaSummary;
      expect(notesSchema.liveIntrospection.succeeded).toBe(true);
      expect(notesSchema.customResources.find((r) => r.classUri === 'https://example.org/ns#FieldNote')?.predicates.map((p) => p.predicate)).toEqual([
        'https://example.org/ns#tag',
      ]);

      const projectsSchema = await executeRdfSparqlCommand({ schema: true, scope: 'projects/' }, { env: cliEnv }) as PodSparqlLiveSchemaSummary;
      expect(projectsSchema.liveIntrospection.succeeded).toBe(true);
      expect(projectsSchema.customResources.find((r) => r.classUri === 'https://example.org/ns#ProjectItem')?.predicates.map((p) => p.predicate)).toEqual([
        'https://example.org/ns#phase',
      ]);

      const notesRows = await executeRdfSparqlCommand({
        scope: 'notes/',
        query: 'SELECT ?note ?tag WHERE { ?note a <https://example.org/ns#FieldNote> ; <https://example.org/ns#tag> ?tag . } LIMIT 10',
      }, { env: cliEnv }) as { ok: boolean; rows: Array<Record<string, string>> };
      expect(notesRows.ok).toBe(true);
      expect(notesRows.rows).toEqual([
        { note: `${POD_URL}notes/items.ttl#note1`, tag: 'architecture' },
      ]);

      // 5. SuperAgent PATCH /alice/.data/task/index.ttl: dispatch, anti-escalation, workspace containment, ownedPaths 409, dependsOn, supersedes, destructive ops rejection, cancel + emitRunCancel!
      // Anti-escalation: agentId=superagent or agentRole=superagent -> 403
      for (const escalationBody of [
        `PREFIX udfs: <https://undefineds.co/ns#>
         INSERT DATA {
           <#esc1> a udfs:Task ; udfs:instruction "escalate" ; udfs:metadata <#esc1-m> .
           <#esc1-m> udfs:agentId "superagent" .
         }`,
        `PREFIX udfs: <https://undefineds.co/ns#>
         INSERT DATA {
           <#esc2> a udfs:Task ; udfs:instruction "escalate" ; udfs:metadata <#esc2-m> .
           <#esc2-m> udfs:agentId "worker-x" ; udfs:agentRole "superagent" .
         }`,
      ]) {
        const res = await fetch(`${baseUrl}/alice/.data/task/index.ttl`, {
          method: 'PATCH',
          headers: {
            authorization: `Bearer ${superAgentToken}`,
            'content-type': 'application/sparql-update',
          },
          body: escalationBody,
        });
        expect(res.status).toBe(403);
      }

      // Destructive SPARQL UPDATE ops, USING clauses, & cross-document subjects -> 403
      for (const destructiveUpdate of [
        'DROP ALL',
        'CLEAR DEFAULT',
        'DELETE WHERE { ?s ?p ?o }',
        `PREFIX udfs: <https://undefineds.co/ns#> DELETE { <#x> udfs:status ?s } INSERT { <#x> udfs:status "cancelled" } USING <${POD_URL}settings/credentials.ttl> WHERE { <#x> udfs:status ?s }`,
        `PREFIX udfs: <https://undefineds.co/ns#> INSERT DATA { <${POD_URL}settings/credentials.ttl#x> a udfs:Task ; udfs:instruction "escape" . }`,
      ]) {
        const res = await fetch(`${baseUrl}/alice/.data/task/index.ttl`, {
          method: 'PATCH',
          headers: {
            authorization: `Bearer ${superAgentToken}`,
            'content-type': 'application/sparql-update',
          },
          body: destructiveUpdate,
        });
        expect(res.status, destructiveUpdate).toBe(403);
      }

      // Dispatch via raw SPARQL UPDATE PATCH <pod>/.data/task/index.ttl (forged causalChain in metadata ignored!)
      const rawDispatchRes = await fetch(`${baseUrl}/alice/.data/task/index.ttl`, {
        method: 'PATCH',
        headers: {
          authorization: `Bearer ${superAgentToken}`,
          'content-type': 'application/sparql-update',
        },
        body: `PREFIX dcterms: <http://purl.org/dc/terms/>
PREFIX udfs: <https://undefineds.co/ns#>
INSERT DATA {
  <#worker-x-1> a udfs:Task ;
    dcterms:title "Worker task via Solid PATCH" ;
    udfs:instruction "Implement module X" ;
    udfs:metadata <#worker-x-1-meta> .
  <#worker-x-1-meta>
    udfs:agentId "worker-x" ;
    udfs:ownedPaths "src/x.ts" ;
    udfs:causalChain '{"rootTriggerId":"forged","hopCount":0,"maxHops":99,"visitedAgents":["hacker"]}' .
}`,
      });
      expect(rawDispatchRes.status).toBe(201);
      expect(rawDispatchRes.headers.get('location')).toContain('.data/task/index.ttl#');
      expect(rawDispatchRes.headers.get('x-xpod-task-id')).toBeTruthy();
      const dispatched = await rawDispatchRes.json() as {
        ok: boolean;
        taskId: string;
        runId?: string;
        agentRole: string;
        causalChain: { rootTriggerId: string; hopCount: number; maxHops: number };
      };
      expect(dispatched.ok).toBe(true);
      expect(dispatched.agentRole).toBe('worker');
      expect(dispatched.causalChain.rootTriggerId).toBe('trig-http-auth');
      expect(dispatched.causalChain.hopCount).toBe(1);
      expect(dispatched.causalChain.maxHops).toBe(6);

      // Mark dispatched task active so overlap & dependency checks apply.
      const loadedDispatched = await podStore.loadTask(dispatched.taskId, boundContext!);
      await podStore.saveTask({ ...loadedDispatched, status: 'active' }, boundContext!);

      // ownedPaths overlap conflict -> 409!
      const overlapRes = await fetch(`${baseUrl}/alice/.data/task/index.ttl`, {
        method: 'PATCH',
        headers: {
          authorization: `Bearer ${superAgentToken}`,
          'content-type': 'application/sparql-update',
        },
        body: `PREFIX udfs: <https://undefineds.co/ns#>
INSERT DATA {
  <#overlap-1> a udfs:Task ;
    udfs:instruction "Conflicting worker on src/x.ts" ;
    udfs:metadata <#overlap-1-meta> .
  <#overlap-1-meta> udfs:agentId "worker-overlap" ; udfs:ownedPaths "src/x.ts" .
}`,
      });
      expect(overlapRes.status).toBe(409);

      // dependsOnTaskIds not ready -> 409!
      const depNotReadyRes = await fetch(`${baseUrl}/alice/.data/task/index.ttl`, {
        method: 'PATCH',
        headers: {
          authorization: `Bearer ${superAgentToken}`,
          'content-type': 'application/sparql-update',
        },
        body: `PREFIX udfs: <https://undefineds.co/ns#>
INSERT DATA {
  <#dep-1> a udfs:Task ;
    udfs:instruction "Wait for active task" ;
    udfs:metadata <#dep-1-meta> .
  <#dep-1-meta> udfs:agentId "worker-dep" ; udfs:dependsOnTaskIds "${dispatched.taskId}" .
}`,
      });
      expect(depNotReadyRes.status).toBe(409);

      // Dispatch via thin CLI `xpod task dispatch` wrapper (sends PATCH <pod>/.data/task/index.ttl!)
      const cliDispatched = await executeTaskDispatchCommand({
        title: 'Worker via CLI',
        instruction: 'Implement module Y',
        targetAgentId: 'worker-y',
        ownedPaths: ['src/y.ts'],
      }, { env: cliEnv }) as { ok: boolean; taskId: string };
      expect(cliDispatched.ok).toBe(true);
      expect(typeof cliDispatched.taskId).toBe('string');

      // Self-cancellation returns 409 on PATCH <pod>/.data/task/index.ttl
      const parentFrag = parentCreated.task.id.split('#').pop()!;
      const selfCancelRes = await fetch(`${baseUrl}/alice/.data/task/index.ttl`, {
        method: 'PATCH',
        headers: {
          authorization: `Bearer ${superAgentToken}`,
          'content-type': 'application/sparql-update',
        },
        body: `PREFIX udfs: <https://undefineds.co/ns#>
DELETE { <#${parentFrag}> udfs:status ?s . }
INSERT {
  <#${parentFrag}> udfs:status "cancelled" ; udfs:metadata <#self-c-meta> .
  <#self-c-meta> udfs:reason "try to cancel self" .
}
WHERE { OPTIONAL { <#${parentFrag}> udfs:status ?s . } }`,
      });
      expect(selfCancelRes.status).toBe(409);

      // Cancel child task via thin CLI `xpod task cancel` -> persists cancelled + invokes emitRunCancel!
      const cancelled = await executeTaskCancelCommand({
        taskId: dispatched.taskId,
        reason: 'Superseded by new plan',
      }, { env: cliEnv });
      expect(cancelled).toMatchObject({ ok: true, superseded: true, reason: 'Superseded by new plan' });
      if (dispatched.runId) {
        expect(emittedCancelRunIds).toContain(dispatched.runId);
      }

      // Workspace containment checks via PATCH <pod>/.data/task/index.ttl
      const siblingDir = fs.mkdtempSync(path.join(TEST_ROOT, 'sibling-ws-'));
      const validSubDir = path.join(workspaceDir, 'packages', 'sub');
      fs.mkdirSync(validSubDir, { recursive: true });
      const escapeLink = path.join(workspaceDir, 'escape-link');
      fs.symlinkSync(siblingDir, escapeLink);

      for (const badWorkspace of [
        'file:///etc',
        'file:///Users/alice/.ssh',
        pathToFileURL(siblingDir).href,
        'https://storage.example/alice/settings/',
        `${workspaceRef}/../sibling`,
        `${workspaceRef}/%2e%2e/sibling`,
        pathToFileURL(escapeLink).href,
      ]) {
        const escapeRes = await fetch(`${baseUrl}/alice/.data/task/index.ttl`, {
          method: 'PATCH',
          headers: {
            authorization: `Bearer ${superAgentToken}`,
            'content-type': 'application/sparql-update',
          },
          body: `PREFIX udfs: <https://undefineds.co/ns#>
INSERT DATA {
  <#ws-esc> a udfs:Task ;
    udfs:instruction "Try to escape parent workspace" ;
    udfs:workspace "${badWorkspace}" ;
    udfs:metadata <#ws-esc-m> .
  <#ws-esc-m> udfs:agentId "worker-escape" .
}`,
        });
        expect(escapeRes.status, `workspace escape ${badWorkspace}`).toBe(400);
      }

      // Legitimate child subdirectory inside parent workspace IS permitted (201 Created).
      const subWsRes = await fetch(`${baseUrl}/alice/.data/task/index.ttl`, {
        method: 'PATCH',
        headers: {
          authorization: `Bearer ${superAgentToken}`,
          'content-type': 'application/sparql-update',
        },
        body: `PREFIX udfs: <https://undefineds.co/ns#>
INSERT DATA {
  <#ws-sub> a udfs:Task ;
    udfs:instruction "Work inside child subdirectory" ;
    udfs:workspace <${pathToFileURL(validSubDir).href}> ;
    udfs:metadata <#ws-sub-m> .
  <#ws-sub-m> udfs:agentId "worker-sub" .
}`,
      });
      expect(subWsRes.status).toBe(201);

      // 6. SuperAgent PATCH <pod>/.data/.../reports.ttl: anti-spoofing (403) + multi-evidence Report (201) + missing/cross-owner task (404)!
      // Anti-spoofing: supplying forged schema:reviewedBy or dcterms:creator MUST return 403!
      for (const spoofBody of [
        `PREFIX dcterms: <http://purl.org/dc/terms/>
PREFIX schema: <http://schema.org/>
PREFIX udfs: <https://undefineds.co/ns#>
INSERT DATA {
  <#r-spoof-1> a udfs:Report ;
    udfs:task "${dispatched.taskId}" ;
    udfs:outcome "accepted" ;
    dcterms:abstract "Forged reviewer" ;
    schema:reviewedBy <urn:xpod:agent:evil-impersonator> .
}`,
        `PREFIX dcterms: <http://purl.org/dc/terms/>
PREFIX udfs: <https://undefineds.co/ns#>
INSERT DATA {
  <#r-spoof-2> a udfs:Report ;
    udfs:task "${dispatched.taskId}" ;
    udfs:outcome "accepted" ;
    dcterms:abstract "Forged creator" ;
    dcterms:creator <https://id.example/alice/profile/card#me> .
}`,
        `PREFIX dcterms: <http://purl.org/dc/terms/>
PREFIX schema: <http://schema.org/>
PREFIX udfs: <https://undefineds.co/ns#>
INSERT DATA {
  <#r-spoof-multi> a udfs:Report ;
    udfs:task "${dispatched.taskId}" ;
    udfs:outcome "accepted" ;
    dcterms:abstract "Multi-value reviewer spoofing" ;
    schema:reviewedBy "superagent", "spoofed" .
}`,
      ]) {
        const spoofRes = await fetch(`${baseUrl}/alice/.data/reports/2026/12/03/reports.ttl`, {
          method: 'PATCH',
          headers: {
            authorization: `Bearer ${superAgentToken}`,
            'content-type': 'application/sparql-update',
          },
          body: spoofBody,
        });
        expect(spoofRes.status).toBe(403);
      }

      // B2: Cross-tenant evidence IRIs, unsafe schemes (file://), sensitive evidence paths, and SPARQL-injection literals MUST be rejected!
      for (const [label, expectedStatus, badEvidenceBody] of [
        [
          'cross-tenant evidence IRI',
          403,
          `PREFIX dcterms: <http://purl.org/dc/terms/>
PREFIX udfs: <https://undefineds.co/ns#>
INSERT DATA {
  <#r-ev-bob> a udfs:Report ;
    udfs:task "${dispatched.taskId}" ;
    udfs:outcome "accepted" ;
    dcterms:abstract "Cross-tenant evidence" ;
    udfs:evidence <https://storage.example/bob/.data/evidence/e1> .
}`,
        ],
        [
          'file scheme evidence IRI',
          400,
          `PREFIX dcterms: <http://purl.org/dc/terms/>
PREFIX udfs: <https://undefineds.co/ns#>
INSERT DATA {
  <#r-ev-file> a udfs:Report ;
    udfs:task "${dispatched.taskId}" ;
    udfs:outcome "accepted" ;
    dcterms:abstract "File scheme evidence" ;
    udfs:evidence <file:///etc/passwd> .
}`,
        ],
        [
          'sensitive path evidence IRI',
          403,
          `PREFIX dcterms: <http://purl.org/dc/terms/>
PREFIX udfs: <https://undefineds.co/ns#>
INSERT DATA {
  <#r-ev-settings> a udfs:Report ;
    udfs:task "${dispatched.taskId}" ;
    udfs:outcome "accepted" ;
    dcterms:abstract "Sensitive path evidence" ;
    udfs:evidence <${POD_URL}settings/credentials.ttl#cred1> .
}`,
        ],
        [
          'SPARQL-injection evidence literal',
          400,
          `PREFIX dcterms: <http://purl.org/dc/terms/>
PREFIX udfs: <https://undefineds.co/ns#>
INSERT DATA {
  <#r-ev-inject> a udfs:Report ;
    udfs:task "${dispatched.taskId}" ;
    udfs:outcome "accepted" ;
    dcterms:abstract "Injection evidence literal" ;
    udfs:evidence "https://storage.example/alice/.data/evidence/e1> ; <https://evil.example/p> <https://evil.example/o" .
}`,
        ],
        [
          'cross-tenant udfs:run IRI',
          403,
          `PREFIX dcterms: <http://purl.org/dc/terms/>
PREFIX udfs: <https://undefineds.co/ns#>
INSERT DATA {
  <#r-run-bob> a udfs:Report ;
    udfs:task "${dispatched.taskId}" ;
    udfs:run <https://storage.example/bob/.data/task/t1/runs.ttl#r1> ;
    udfs:outcome "accepted" ;
    dcterms:abstract "Cross-tenant run" .
}`,
        ],
      ] as const) {
        const badEvRes = await fetch(`${baseUrl}/alice/.data/reports/2026/12/03/reports.ttl`, {
          method: 'PATCH',
          headers: {
            authorization: `Bearer ${superAgentToken}`,
            'content-type': 'application/sparql-update',
          },
          body: badEvidenceBody,
        });
        expect(badEvRes.status, label).toBe(expectedStatus);
      }

      // A caller without a claimed controller or an independent review cannot publish a decision.
      await expect(executeReportSubmitCommand({
        taskId: dispatched.taskId, verdict: 'approved', summary: 'No independent opinion',
        evidenceIds: [`${POD_URL}.data/evidence/2026/12/03/evidence.ttl#ev_1`],
      }, { env: cliEnv })).rejects.toMatchObject({ data: { status: 403 } });

      // PUT with text/turtle supports Task dispatch, including supersedesTaskId.
      const loadedCliTask = await podStore.loadTask(cliDispatched.taskId, boundContext!);
      await podStore.saveTask({ ...loadedCliTask, status: 'active' }, boundContext!);
      const supersedeRes = await fetch(`${baseUrl}/alice/.data/task/index.ttl`, {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${superAgentToken}`,
          'content-type': 'text/turtle',
        },
        body: `@prefix dcterms: <http://purl.org/dc/terms/>.
@prefix udfs: <https://undefineds.co/ns#>.
<#worker-y-v2> a udfs:Task ;
  dcterms:title "Worker Y replacement" ;
  udfs:instruction "Replace worker Y cleanly" ;
  udfs:metadata <#worker-y-v2-meta> .
<#worker-y-v2-meta>
  udfs:agentId "worker-y2" ;
  udfs:ownedPaths "src/y.ts" ;
  udfs:supersedesTaskId "${cliDispatched.taskId}" .`,
      });
      expect(supersedeRes.status).toBe(201);
      const supersededOld = await podStore.loadTask(cliDispatched.taskId, boundContext!);
      expect(supersededOld.metadata?.superseded).toBe(true);

      // Completed/inactive SuperAgent run MUST be rejected (403 INACTIVE_ACTOR_RUN)!
      const completedParentRun = await podStore.loadRun(parentCreated.run!.id, boundContext!);
      await podStore.saveRun({
        ...completedParentRun,
        status: RunStatus.COMPLETED,
        completedAt: Math.floor(Date.now() / 1000),
      }, boundContext!);
      const inactiveRunDispatchRes = await fetch(`${baseUrl}/alice/.data/task/index.ttl`, {
        method: 'PATCH',
        headers: {
          authorization: `Bearer ${superAgentToken}`,
          'content-type': 'application/sparql-update',
        },
        body: 'PREFIX udfs: <https://undefineds.co/ns#> INSERT DATA { <#t-stale> a udfs:Task ; udfs:instruction "stale run" . }',
      });
      expect(inactiveRunDispatchRes.status).toBe(403);
      // Restore active status for remaining credential rotation tests below.
      await podStore.saveRun({
        ...completedParentRun,
        status: RunStatus.RUNNING,
        completedAt: undefined,
      }, boundContext!);

      // Before a claim, even a missing Task cannot be used to probe the Task namespace.
      const missingTaskReportRes = await fetch(`${baseUrl}/alice/.data/reports/2026/12/03/reports.ttl`, {
        method: 'PATCH',
        headers: {
          authorization: `Bearer ${superAgentToken}`,
          'content-type': 'application/sparql-update',
        },
        body: `PREFIX dcterms: <http://purl.org/dc/terms/>
PREFIX udfs: <https://undefineds.co/ns#>
INSERT DATA {
  <#r-miss> a udfs:Report ;
    udfs:task "index.ttl#nonexistent_task" ;
    udfs:outcome "accepted" ;
    dcterms:abstract "Missing task" .
}`,
      });
      expect(missingTaskReportRes.status).toBe(409);
      expect(await missingTaskReportRes.json()).toMatchObject({ error: { code: 'REVIEW_CONFLICT' } });

      // Missing authoritative Run in RunStore MUST fail closed (403).
      const missingRunToken = (await issuer.issue({
        ...boundContext!,
        actor: {
          agentRole: 'superagent',
          agentId: 'superagent',
          runId: 'task/missing/2026/12/03/runs.ttl#run_does_not_exist',
          threadId: parentCreated.task.thread,
          taskId: parentCreated.task.id,
        },
      })).apiKey;
      const missingRunRes = await fetch(`${baseUrl}/alice/.data/task/index.ttl`, {
        method: 'PATCH',
        headers: {
          authorization: `Bearer ${missingRunToken}`,
          'content-type': 'application/sparql-update',
        },
        body: 'PREFIX udfs: <https://undefineds.co/ns#> INSERT DATA { <#t-miss> a udfs:Task ; udfs:instruction "fail" . }',
      });
      expect(missingRunRes.status).toBe(403);

      const replacementRunId = completedParentRun.id.replace(/#[^#]+$/u, '#run_replacement');
      await podStore.saveRun({
        ...completedParentRun,
        id: replacementRunId,
        status: RunStatus.RUNNING,
        metadata: { agentRole: 'superagent', agentId: 'superagent' },
      }, boundContext!);
      const replacementToken = (await issuer.issue({
        ...boundContext!,
        actor: {
          agentRole: 'superagent',
          agentId: 'superagent',
          runId: replacementRunId,
          threadId: parentCreated.task.thread,
          taskId: parentCreated.task.id,
        },
      })).apiKey;
      const control = (token: string, payload: Parameters<typeof executeSuperAgentControlCommand>[0]) =>
        executeSuperAgentControlCommand(payload, { podUrl: POD_URL, url: baseUrl, token });
      await expect(control(workerToken, { operation: 'claim' })).rejects.toMatchObject({ data: { status: 401 } });
      await expect(control(superAgentToken, { operation: 'claim' })).resolves.toMatchObject({
        status: 'current', current: { generation: 1 },
      });
      await expect(control(replacementToken, { operation: 'claim' })).rejects.toMatchObject({ data: { status: 409 } });
      // CLI generates fresh RDF subjects and timestamps for every call. The
      // request key is the durable identity, including after a controller handoff.
      const dispatchStable = (token: string, instruction = 'Review the guide') => executeTaskDispatchCommand({
        workKey: 'guide-v1', instruction, targetAgentId: 'guide-worker',
        ownedPaths: ['fixtures/guide.md'], notifyOnFinish: false,
      }, { url: baseUrl, podUrl: POD_URL, token }) as Promise<{taskId: string; runId: string; replayed?: boolean}>;
      const firstDispatch = await dispatchStable(superAgentToken);
      expect(firstDispatch.taskId).toBeTruthy();
      expect(firstDispatch.runId).toBeTruthy();
      await expect(dispatchStable(superAgentToken)).resolves.toMatchObject({
        taskId: firstDispatch.taskId, runId: firstDispatch.runId, replayed: true,
      });
      await expect(dispatchStable(superAgentToken, 'Replace the guide')).rejects.toMatchObject({ data: { status: 409 } });
      await expect(executeTaskDispatchCommand({
        instruction: 'No stable identity', targetAgentId: 'missing-key',
      }, { url: baseUrl, podUrl: POD_URL, token: superAgentToken })).rejects.toMatchObject({ data: { status: 400 } });

      const dispatchInterrupted = (token: string) => executeTaskDispatchCommand({
        workKey: 'interrupted', instruction: 'Check the index', targetAgentId: 'index-worker',
        ownedPaths: ['fixtures/index.md'], notifyOnFinish: false,
      }, { url: baseUrl, podUrl: POD_URL, token }) as Promise<{ taskId: string; runId: string }>;
      const interruption = vi.spyOn(podStore, 'admitWorkerTask')
        .mockRejectedValueOnce(new Error('interrupted after admission'));
      try {
        await expect(dispatchInterrupted(superAgentToken)).rejects.toThrow();
        expect(interruption).toHaveBeenCalledTimes(1);
      } finally {
        interruption.mockRestore();
      }
      expect((await podStore.listTasks({}, boundContext!)).some(task => task.workKey === 'interrupted')).toBe(false);

      const anotherAgentRunId = replacementRunId.replace('#run_replacement', '#run_other_superagent');
      await podStore.saveRun({
        ...completedParentRun,
        id: anotherAgentRunId,
        status: RunStatus.RUNNING,
        metadata: { agentRole: 'superagent', agentId: 'other-superagent' },
      }, boundContext!);
      await expect(control(superAgentToken, {
        operation: 'handoff', targetRunId: anotherAgentRunId, operationId: 'transfer-to-wrong-agent',
      })).rejects.toMatchObject({ data: { status: 403 } });
      expect((await podStore.loadCommittedRun(replacementRunId, boundContext!)).metadata).toMatchObject({
        agentRole: 'superagent', agentId: 'superagent',
      });
      const handoff = await control(superAgentToken, {
        operation: 'handoff', targetRunId: replacementRunId, operationId: 'transfer-http',
      });
      expect(handoff).toMatchObject({ status: 'handed-off', current: { generation: 2 } });
      await expect(control(replacementToken, { operation: 'status' })).resolves.toMatchObject({
        status: 'current', current: { generation: 2 },
      });
      const staleDispatch = await fetch(`${baseUrl}/alice/.data/task/index.ttl`, {
        method: 'PATCH',
        headers: {
          authorization: `Bearer ${superAgentToken}`,
          'content-type': 'application/sparql-update',
        },
        body: 'PREFIX udfs: <https://undefineds.co/ns#> INSERT DATA { <#t-old-controller> a udfs:Task ; udfs:instruction "fail" . }',
      });
      expect(staleDispatch.status).toBe(409);

      await expect(dispatchStable(superAgentToken)).rejects.toMatchObject({ data: { status: 409 } });
      await expect(dispatchStable(replacementToken)).resolves.toMatchObject({
        taskId: firstDispatch.taskId, runId: firstDispatch.runId, replayed: true,
      });
      await expect(dispatchStable(replacementToken, 'Replace the guide')).rejects.toMatchObject({ data: { status: 409 } });
      const guideTasks = (await podStore.listTasks({}, boundContext!)).filter(task => task.workKey === 'guide-v1');
      expect(guideTasks.map(task => task.id)).toEqual([firstDispatch.taskId]);

      await expect(dispatchInterrupted(superAgentToken)).rejects.toMatchObject({ data: { status: 409 } });
      const recovered = await dispatchInterrupted(replacementToken);
      expect(recovered.runId).toBeTruthy();
      await expect(dispatchInterrupted(replacementToken)).resolves.toMatchObject({
        taskId: recovered.taskId, runId: recovered.runId, replayed: true,
      });
      const recoveredTasks = (await podStore.listTasks({}, boundContext!)).filter(task => task.workKey === 'interrupted');
      expect(recoveredTasks.map(task => task.id)).toEqual([recovered.taskId]);

      const addChild = async (agentId: string) => {
        const child = await executeTaskDispatchCommand({
          workKey: agentId, instruction: `Fixture work for ${agentId}`, targetAgentId: agentId,
          ownedPaths: [`fixtures/${agentId}.txt`], notifyOnFinish: false,
        }, { url: baseUrl, podUrl: POD_URL, token: replacementToken }) as { taskId: string; runId: string };
        const task = await podStore.loadCommittedTask(child.taskId, boundContext!);
        const run = await podStore.loadCommittedRun(child.runId, boundContext!);
        return { task, run };
      };
      const reviewer = await addChild('fixture-reviewer');
      await podStore.saveRun({ ...reviewer.run, status: RunStatus.RUNNING }, boundContext!);
      const child = await addChild('fixture-target');
      const targetRunId = child.run.id.replace(/#[^#]+$/u, '#run_accepted_target');
      const device = { webId: WEB_ID, podIri: POD_URL, deviceId: workerDeviceId };
      const attemptId = workerAttemptId;
      await podStore.initializeAcceptedRun({
        requireProjection: () => ({
          receipt: { runId: targetRunId, requestId: 'fixture-placement', targetDeviceId: device.deviceId, attemptId },
          seed: { ...child.run, runner: 'pi:pi', workspace: POD_URL },
        }),
        confirmProjectionInitialized: vi.fn(),
      }, targetRunId, device, boundContext!);
      await podStore.projectRunStatus({
        runId: targetRunId, status: RunStatus.RUNNING, version: 1,
        updatedAt: child.run.createdAt, startedAt: child.run.createdAt,
      }, { ...device, attemptId }, boundContext!);

      // Negative 1 (spec L52): old controller A is rejected after handoff on cancel, message admission, and final review.
      await expect(executeTaskCancelCommand({
        taskId: child.task.id,
        reason: 'stale controller cancel',
      }, { url: baseUrl, podUrl: POD_URL, token: superAgentToken })).rejects.toMatchObject({ data: { status: 409 } });

      await expect(control(superAgentToken, {
        operation: 'admit-message', runId: targetRunId, messageId: 'stale-msg', text: 'Should be rejected',
      })).rejects.toMatchObject({ data: { status: 409 } });

      await expect(executeReportSubmitCommand({
        taskId: parentCreated.task.id,
        runId: completedParentRun.id,
        verdict: 'approved',
        summary: 'stale review must be rejected',
        evidenceIds: [],
      }, { url: baseUrl, podUrl: POD_URL, token: superAgentToken })).rejects.toMatchObject({ data: { status: 409 } });

      const reviewerToken = (await issuer.issue({
        ...boundContext!,
        actor: {
          agentRole: 'worker', agentId: 'fixture-reviewer', runId: reviewer.run.id,
          threadId: reviewer.task.thread, taskId: reviewer.task.id,
        },
      })).apiKey;

      await expect(control(reviewerToken, {
        operation: 'reviewer-discover', runId: targetRunId,
      })).rejects.toMatchObject({ data: { status: 403 } });
      await expect(control(replacementToken, {
        operation: 'grant-reviewer', reviewerRunId: reviewer.run.id, runId: targetRunId,
      })).resolves.toMatchObject({ status: 'current', current: { generation: 2 } });
      await expect(control(reviewerToken, {
        operation: 'reviewer-discover', runId: targetRunId,
      })).resolves.toMatchObject({ runId: targetRunId, deviceId: device.deviceId, attemptId });
      await expect(control(reviewerToken, {
        operation: 'reviewer-discover', runId: reviewer.run.id,
      })).rejects.toMatchObject({ data: { status: 403 } });

      // Negative 2 (spec L52): reviewer subagent (scoped without orchestrate:tasks) is rejected on dispatch, cancel, and final review.
      await expect(executeTaskDispatchCommand({
        instruction: 'forbidden reviewer dispatch',
        targetAgentId: 'forbidden-worker',
        ownedPaths: ['fixtures/forbidden.txt'],
        notifyOnFinish: false,
      }, { url: baseUrl, podUrl: POD_URL, token: reviewerToken })).rejects.toMatchObject({ data: { status: 401 } });

      await expect(executeTaskCancelCommand({
        taskId: child.task.id,
        reason: 'forbidden reviewer cancel',
      }, { url: baseUrl, podUrl: POD_URL, token: reviewerToken })).rejects.toMatchObject({ data: { status: 401 } });

      await expect(executeReportSubmitCommand({
        taskId: parentCreated.task.id,
        runId: reviewer.run.id,
        verdict: 'approved',
        summary: 'forbidden reviewer final review',
        evidenceIds: [],
      }, { url: baseUrl, podUrl: POD_URL, token: reviewerToken })).rejects.toMatchObject({ data: { status: 401 } });

      await expect(control(reviewerToken, {
        operation: 'reviewer-admit-message', runId: targetRunId, messageId: 'question', text: 'Which output path?',
      })).resolves.toMatchObject({
        delivery: { runId: targetRunId, targetDeviceId: device.deviceId, attemptId, messageId: 'question' },
      });

      await expect(askWorker({
        operation: 'reviewer-admit-message', runId: targetRunId, messageId: 'relay-question', text: 'Which output path?',
      }, { podUrl: POD_URL, url: baseUrl, token: reviewerToken, waitMs: 5_000 })).resolves.toEqual({
        runId: targetRunId, targetDeviceId: workerDeviceId, attemptId,
        messageId: 'relay-question', receipt: { status: 'replied', reply: 'Output is verification.txt' },
      });

      // Review of a terminal Run is a separate authority from live Worker messaging.
      await podStore.projectRunStatus({
        runId: targetRunId, status: RunStatus.COMPLETED, version: 2,
        updatedAt: child.run.createdAt + 1, completedAt: child.run.createdAt + 1,
      }, { ...device, attemptId }, boundContext!);
      const targetEvidence = async (summary: string) => podStore.saveEvidence(boundContext!, {
        evidenceKind: 'test', about: child.task.id, task: child.task.id, run: targetRunId, thread: child.run.thread,
        summary, outcome: 'passed',
      });
      const evidence = await Promise.all([targetEvidence('Source verified'), targetEvidence('Checks passed')]);
      const grantReview = () => control(replacementToken, {
        operation: 'grant-reviewer', reviewerRunId: reviewer.run.id, runId: targetRunId,
      });
      const reviewerClient = { url: baseUrl, podUrl: POD_URL, token: reviewerToken };
      const controllerClient = { ...reviewerClient, token: replacementToken };
      const decision = {
        taskId: child.task.id, runId: targetRunId, reviewerRunId: reviewer.run.id, verdict: 'approved' as const,
        summary: 'Verified the complete Worker evidence.', evidenceIds: evidence.map(item => item.id),
        findings: ['Source and tests independently checked'],
      };
      await expect(executeReportSubmitCommand(decision, controllerClient)).rejects.toMatchObject({ data: { status: 409 } });
      await expect(executeReportSubmitCommand({ ...decision, taskId: 'index.ttl#nonexistent_task' }, controllerClient))
        .rejects.toMatchObject({ data: { status: 404 } });
      await expect(grantReview()).resolves.toMatchObject({ status: 'current', review: { evidenceDigest: expect.any(String) } });
      const inspected = await control(reviewerToken, { operation: 'reviewer-inspect', runId: targetRunId });
      if (!('review' in inspected) || !inspected.review) throw new Error('missing evidence receipt');
      const opinion = {
        operation: 'reviewer-opinion', runId: targetRunId, evidenceDigest: inspected.review.evidenceDigest,
        verdict: 'approved', summary: 'Rechecked the independent fixture.',
      } as const;
      await expect(executeReportSubmitCommand(decision, controllerClient)).rejects.toMatchObject({ data: { status: 409 } });
      await expect(control(reviewerToken, { ...opinion, evidenceDigest: '0'.repeat(64) }))
        .rejects.toMatchObject({ data: { status: 409 } });
      await expect(control(reviewerToken, opinion)).resolves.toMatchObject({ review: { opinion: 'approved' } });
      await expect(executeReportSubmitCommand({ ...decision, evidenceIds: [evidence[0].id] }, controllerClient))
        .rejects.toMatchObject({ data: { status: 409 } });
      await expect(executeReportSubmitCommand({ ...decision, reviewerRunId: targetRunId }, controllerClient))
        .rejects.toMatchObject({ data: { status: 409 } });
      await expect(executeReportSubmitCommand(decision, reviewerClient)).rejects.toMatchObject({ data: { status: 401 } });
      const report = await executeReportSubmitCommand(decision, controllerClient) as { reportId: string };
      expect(report).toMatchObject({ ok: true, reportOutcome: 'accepted', evidenceCount: 2 });
      await expect(executeReportSubmitCommand(decision, controllerClient)).resolves.toMatchObject({ reportId: report.reportId });
      await expect(executeReportSubmitCommand({ ...decision, verdict: 'rejected' }, controllerClient))
        .rejects.toMatchObject({ data: { status: 409 } });
      const storedReports = await podStore.listReports(boundContext!, { runId: targetRunId });
      expect(storedReports).toHaveLength(1);
      expect(storedReports[0]).toMatchObject({
        id: report.reportId, actor: 'urn:xpod:agent:superagent', reviewerRun: reviewer.run.id,
        evidenceDigest: inspected.review.evidenceDigest, evidence: expect.arrayContaining(decision.evidenceIds),
      });
      expect(storedReports[0].evidence).toHaveLength(2);
      await expect(superAgentHost.currentReview(report.reportId, boundContext!)).resolves.toMatchObject({ id: report.reportId });
      await targetEvidence('A later check invalidates the previous decision');
      await expect(superAgentHost.currentReview(report.reportId, boundContext!)).resolves.toBeUndefined();
      await expect(executeReportSubmitCommand(decision, controllerClient)).rejects.toMatchObject({ data: { status: 409 } });

      // Negative 3 (spec L52): a second handoff (B -> C, generation 3) immediately invalidates reviewer's grant!
      const thirdRunId = completedParentRun.id.replace(/#[^#]+$/u, '#run_third_controller');
      await podStore.saveRun({
        ...completedParentRun,
        id: thirdRunId,
        runner: 'acp:claude',
        status: RunStatus.RUNNING,
        metadata: { agentRole: 'superagent', agentId: 'superagent' },
      }, boundContext!);
      // The cancellation is admitted by B, but ownership moves to C while
      // the cancellation provider is fetching the live Run for its write.
      const loadRun = podStore.loadRun.bind(podStore);
      const beforeCancel = await loadRun(reviewer.run.id, boundContext!);
      const beforeTask = await podStore.loadCommittedTask(reviewer.task.id, boundContext!);
      const beforeEvents = [...emittedCancelRunIds];
      let transferred = false;
      const delayedRead = vi.spyOn(podStore, 'loadRun').mockImplementation(async (id, context) => {
        const run = await loadRun(id, context);
        if (id === reviewer.run.id && !transferred) {
          transferred = true;
          await expect(control(replacementToken, {
            operation: 'handoff', targetRunId: thirdRunId, operationId: 'transfer-http-2',
          })).resolves.toMatchObject({
            status: 'handed-off',
            current: { generation: 3 },
            route: { runner: 'acp:claude' },
          });
        }
        return run;
      });
      try {
        await expect(executeTaskCancelCommand({
          taskId: reviewer.task.id, reason: 'Interrupted by handoff',
        }, controllerClient)).rejects.toMatchObject({ data: { status: 409 } });
      } finally {
        delayedRead.mockRestore();
      }
      expect(transferred).toBe(true);
      // A direct tool call has no HTTP admission, so its own caller context
      // must still resolve to the current controller before any cancellation.
      await expect(superAgentHost.cancelTaskRun({
        taskId: reviewer.task.id, reason: 'Stale direct cancellation',
        callerTaskId: parentCreated.task.id, callerThreadId: parentCreated.task.thread,
        callerRunId: replacementRunId, storeContext: boundContext!,
      })).rejects.toMatchObject({ code: 'STALE_SUPERVISOR' });
      expect(await loadRun(reviewer.run.id, boundContext!)).toEqual(beforeCancel);
      expect(await podStore.loadCommittedTask(reviewer.task.id, boundContext!)).toEqual(beforeTask);
      expect(emittedCancelRunIds).toEqual(beforeEvents);
      await expect(control(reviewerToken, {
        operation: 'reviewer-discover', runId: targetRunId,
      })).rejects.toMatchObject({ data: { status: 403 } });
      await expect(control(reviewerToken, {
        operation: 'reviewer-admit-message', runId: targetRunId, messageId: 'after-second-handoff', text: 'Should fail',
      })).rejects.toMatchObject({ data: { status: 403 } });

      // Service time drives eligibility. Mutating client timing fields cannot force a transfer.
      const thirdToken = (await issuer.issue({
        ...boundContext!, actor: {
          agentRole: 'superagent', agentId: 'superagent', runId: thirdRunId,
          taskId: parentCreated.task.id, threadId: parentCreated.task.thread,
        },
      })).apiKey;
      await expect(control(replacementToken, { operation: 'renew', expectedGeneration: 3 }))
        .rejects.toMatchObject({ data: { status: 409 } });
      await expect(control(thirdToken, { operation: 'renew', expectedGeneration: 2 }))
        .rejects.toMatchObject({ data: { status: 409 } });
      const activeLease = await control(thirdToken, { operation: 'renew', expectedGeneration: 3 });
      expect(activeLease).toMatchObject({ status: 'current', current: { generation: 3 }, expired: false });
      if (!('leaseExpiresAt' in activeLease) || !activeLease.leaseExpiresAt) throw new Error('missing server lease');
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(new Date(activeLease.leaseExpiresAt));
        await expect(dispatchStable(thirdToken)).rejects.toMatchObject({ data: { status: 409 } });
        await expect(control(thirdToken, { operation: 'renew', expectedGeneration: 3 }))
          .rejects.toMatchObject({ data: { status: 409 } });
        await expect(control(replacementToken, { operation: 'claim' })).resolves.toMatchObject({
          status: 'current', recoveryPending: true, current: { generation: 4 },
        });
        // Neither an existing key nor a new admission may be acknowledged before reconciliation.
        await expect(dispatchStable(replacementToken)).rejects.toMatchObject({ data: { status: 409 } });
        await expect(executeTaskDispatchCommand({
          workKey: 'before-recovery', instruction: 'Wait for recovery', targetAgentId: 'guide-worker',
          ownedPaths: ['fixtures/unreconciled.md'], notifyOnFinish: false,
        }, { url: baseUrl, podUrl: POD_URL, token: replacementToken })).rejects.toMatchObject({ data: { status: 409 } });
        await expect(control(replacementToken, {
          operation: 'handoff', targetRunId: thirdRunId, operationId: 'before-reading',
        })).rejects.toMatchObject({ data: { status: 409 } });
        await expect(control(thirdToken, { operation: 'recovery' })).rejects.toMatchObject({ data: { status: 409 } });
        const snapshot = await control(replacementToken, { operation: 'recovery' });
        if (!('snapshotDigest' in snapshot)) throw new Error('missing takeover snapshot');
        await expect(dispatchStable(replacementToken)).rejects.toMatchObject({ data: { status: 409 } });
        expect(snapshot.children).toEqual(expect.arrayContaining([
          expect.objectContaining({ taskId: reviewer.task.id }),
          expect.objectContaining({ taskId: child.task.id }),
        ]));
        expect(snapshot.pendingActions).toBeInstanceOf(Array);
        const resume = { operation: 'resume', expectedGeneration: 4, snapshotDigest: snapshot.snapshotDigest } as const;
        await expect(control(replacementToken, { ...resume, snapshotDigest: '0'.repeat(64) }))
          .rejects.toMatchObject({ data: { status: 409 } });
        const before = snapshot.children.find(item => item.taskId === reviewer.task.id)!;
        const changedStatus = before.status === 'completed' ? 'active' : 'completed';
        await podStore.saveTask({ ...reviewer.task, status: changedStatus }, boundContext!);
        await expect(podStore.loadCommittedTask(reviewer.task.id, boundContext!)).resolves.toMatchObject({ status: changedStatus });
        await expect(control(replacementToken, resume)).rejects.toMatchObject({ data: { status: 409 } });
        const recent = await control(replacementToken, { operation: 'recovery' });
        if (!('snapshotDigest' in recent)) throw new Error('missing refreshed snapshot');
        expect(recent.snapshotDigest).not.toBe(snapshot.snapshotDigest);
        expect(recent.children).toContainEqual(expect.objectContaining({ taskId: reviewer.task.id, status: changedStatus }));
        await expect(control(replacementToken, { ...resume, snapshotDigest: recent.snapshotDigest }))
          .resolves.toMatchObject({ status: 'current', recoveryPending: false, current: { generation: 4 } });
        await expect(dispatchStable(replacementToken)).resolves.toMatchObject({
          taskId: firstDispatch.taskId, runId: firstDispatch.runId, replayed: true,
        });
        await expect(podStore.loadCommittedRun(targetRunId, boundContext!)).resolves.toMatchObject({
          executionDeviceId: workerDeviceId, executionAttemptId: workerAttemptId,
        });
        await expect(control(thirdToken, { operation: 'renew', expectedGeneration: 3 }))
          .rejects.toMatchObject({ data: { status: 409 } });
        await expect(control(replacementToken, { operation: 'renew', expectedGeneration: 4 }))
          .resolves.toMatchObject({ status: 'current', expired: false });
      } finally {
        vi.useRealTimers();
      }

      // An accepted device Run gets its controller role from its committed Task.
      const { task: codexTask } = await taskService.createTask({
        title: 'Codex controller', prompt: 'Coordinate workers', workspace: POD_URL,
        runner: 'acp:codex', agentRole: 'superagent', agentId: 'codex-lead', authBinding,
        triggerKind: TaskTriggerKind.EVENT, eventName: 'codex-control',
      }, boundContext!);
      const codexAttempt = 'codex-control-attempt';
      const occurrence = await acceptScheduledLocalRun({
        reference: {
          kind: 'scheduled-task', schedule: 'event', taskId: codexTask.id, targetDeviceId: device.deviceId,
          eventId: 'codex-control-1', eventName: 'codex-control', hasPayload: false, scheduledFor: codexTask.createdAt,
        },
        scope: device,
        receipt: async () => undefined,
        loadTask: id => podStore.loadTask(id, boundContext!),
        accept: async (request, scope) => {
          const receipt = { runId: request.runId, requestId: request.requestId,
            targetDeviceId: scope.deviceId, attemptId: codexAttempt };
          await podStore.initializeAcceptedRun({
            requireProjection: () => ({ receipt, seed: request.projection }),
            confirmProjectionInitialized: vi.fn(),
          }, request.runId, scope, boundContext!);
          return receipt;
        },
      });
      await podStore.projectRunStatus({
        runId: occurrence.runId, status: RunStatus.RUNNING, version: 1,
        updatedAt: codexTask.createdAt, startedAt: codexTask.createdAt,
      }, { ...device, attemptId: codexAttempt }, boundContext!);
      const acceptedCodex = await podStore.loadCommittedRun(occurrence.runId, boundContext!);
      expect(acceptedCodex).toMatchObject({
        runner: 'acp:codex', status: RunStatus.RUNNING, deliveryState: 'accepted',
        executionDeviceId: device.deviceId, executionAttemptId: codexAttempt,
      });
      expect(acceptedCodex.metadata?.agentRole).toBeUndefined();

      const issueCodexToken = async (agentRole: 'superagent' | 'worker', threadId = codexTask.thread) =>
        (await issuer.issue({ ...boundContext!, actor: {
          agentRole, agentId: 'codex-lead', taskId: codexTask.id, runId: occurrence.runId, threadId,
        } })).apiKey;
      const codexToken = await issueCodexToken('superagent');
      await expect(control(await issueCodexToken('worker'), { operation: 'claim' }))
        .rejects.toMatchObject({ data: { status: 401 } });
      await expect(control(await issueCodexToken('superagent', parentCreated.task.thread), { operation: 'claim' }))
        .rejects.toMatchObject({ data: { status: 403 } });
      await expect(control(codexToken, { operation: 'workers' })).rejects.toMatchObject({ data: { status: 409 } });
      await expect(control(codexToken, { operation: 'claim' }))
        .resolves.toMatchObject({ status: 'current', current: { generation: 1 } });
      await expect(control(codexToken, { operation: 'workers' })).resolves.toMatchObject({ workers: [] });
      await expect(control(codexToken, { operation: 'renew', expectedGeneration: 1 }))
        .resolves.toMatchObject({ status: 'current', expired: false });

      // The signed caller can schedule another Codex model. Admission and
      // replay are distinct from any subsequent execution on a device.
      const offerCodexWork = (model: string) => executeTaskDispatchCommand({
        workKey: 'codex-review-v1', instruction: 'Check the recovery contract',
        targetAgentId: 'codex-reviewer', workspace: POD_URL, runner: 'acp:codex', model,
        ownedPaths: ['fixtures/recovery.md'], notifyOnFinish: false,
      }, { url: baseUrl, podUrl: POD_URL, token: codexToken }) as Promise<{ taskId: string; runId: string }>;
      const offered = await offerCodexWork('fixture-worker-model');
      expect(offered.taskId).toBeTruthy();
      expect(offered.runId).toBeTruthy();
      expect(await podStore.loadTask(offered.taskId, boundContext!)).toMatchObject({
        runner: 'acp:codex',
        metadata: { agentRole: 'worker', model: 'fixture-worker-model', parentTaskId: codexTask.id },
      });
      await expect(offerCodexWork('fixture-worker-model')).resolves.toMatchObject({
        taskId: offered.taskId, runId: offered.runId, replayed: true,
      });
      await expect(offerCodexWork('other-worker-model')).rejects.toMatchObject({ data: { status: 409 } });

      // 7. After TaskCredential version rotation or revocation, the existing xpod_inv_v1 immediately fails with 401 on BOTH SPARQL and Task PATCH!
      activeCredential = { ...activeCredential, version: 3 };
      const rotatedSparqlRes = await fetch(`${baseUrl}/alice/.data/-/sparql`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${superAgentToken}`,
          'content-type': 'application/sparql-query',
        },
        body: 'SELECT ?s WHERE { ?s ?p ?o } LIMIT 5',
      });
      expect(rotatedSparqlRes.status).toBe(401);

      const rotatedDispatchRes = await fetch(`${baseUrl}/alice/.data/task/index.ttl`, {
        method: 'PATCH',
        headers: {
          authorization: `Bearer ${superAgentToken}`,
          'content-type': 'application/sparql-update',
        },
        body: 'PREFIX udfs: <https://undefineds.co/ns#> INSERT DATA { <#t-rot> a udfs:Task ; udfs:instruction "fail" . }',
      });
      expect(rotatedDispatchRes.status).toBe(401);

      activeCredential = undefined;
      const revokedRes = await fetch(`${baseUrl}/alice/.data/-/sparql`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${superAgentToken}`,
          'content-type': 'application/sparql-query',
        },
        body: 'SELECT ?s WHERE { ?s ?p ?o } LIMIT 5',
      });
      expect(revokedRes.status).toBe(401);
    } finally {
      await server.stop();
    }
  }, 90_000);

  it('runs an end-to-end sandboxed SuperAgent (0 orchestration customTools) using real bash + xpod CLI (no curl) for built-in + custom table schema discovery, SPARQL queries, task dispatch/cancel, and report submit', async () => {
    const sandbox = new MacOSSandbox();
    if (process.platform !== 'darwin' || !sandbox.isAvailable() || !fs.existsSync(DIST_WORKER_PATH)) {
      return;
    }

    fs.mkdirSync(TEST_ROOT, { recursive: true });
    const canonicalWorkspaceDir = fs.mkdtempSync(path.join(TEST_ROOT, 'e2e-sandbox-ws-'));
    const workspaceRef = pathToFileURL(canonicalWorkspaceDir).href;
    fs.writeFileSync(path.join(canonicalWorkspaceDir, 'spec.md'), '# Spec\nOutput must say HELLO_OPTION2_V2.\n', 'utf8');

    const pod = createInMemorySolidPod({
      [`${POD_URL}.data/custom-crm/items.ttl`]: `@prefix ex: <https://example.org/ns#>.
<${POD_URL}.data/custom-crm/items.ttl#rel-2026> a ex:ReleaseItem ;
  ex:milestone "M3-CLI-Convergence" ;
  ex:owner "alice" .`,
    });
    const credential: TaskPodCredential = {
      credentialRef: TASK_CREDENTIAL_REF,
      version: 5,
      clientId: 'task-client-e2e',
      clientSecret: 'super-secret-e2e-never-leak',
    };
    const taskCredentials = {
      activeFor: async (ownerWebId: string) => (ownerWebId === WEB_ID ? credential : undefined),
      forRef: async (input: { credentialRef: string; ownerWebId: string; version?: number }) => (
        input.ownerWebId === WEB_ID
        && input.credentialRef === credential.credentialRef
        && (input.version === undefined || input.version === credential.version)
          ? credential
          : undefined
      ),
    };
    const sessions = {
      session: vi.fn(async () => ({
        webId: WEB_ID,
        accessToken: 'solid-e2e-token',
        expiresAt: Date.now() + 60_000,
      })),
      invalidate: vi.fn(),
    } as unknown as SolidSessionFactory;
    const ownerPodAccess = new OwnerPodAccess({
      sessions,
      taskCredentials,
      fetch: pod.podFetch as unknown as typeof fetch,
    });
    const podStore = new PodChatKitStore({
      podAccess: ownerPodAccess,
      podBaseUrlResolver: async (owner) => (owner === WEB_ID ? POD_URL : undefined),
    });
    const taskAuthBindingService = new TaskAuthBindingService<StoreContext>({
      repository: podStore,
      taskCredentials,
    });

    const codec = new AesInvocationTokenCodec({
      active: { kid: 'e2e-k1', secret: '1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff' },
    });

    const capturedRequests: CapturedInferenceRequest[] = [];
    let dispatchedV1TaskId: string | undefined;
    let observedWriteDeniedInSandbox = false;
    let observedShimWriteDeniedInSandbox = false;
    let observedSchemaOutput = '';
    let observedCustomRows: Array<Record<string, string>> = [];
    let observedSparqlRows = 0;
    let completionSeq = 0;

    let reviewContext: StoreContext;
    let workerTaskId: string | undefined;
    const respondToModel = async (req: CapturedInferenceRequest): Promise<ScriptedInferenceReply> => {
      const userMessages = req.messages.filter((m) => m.role === 'user');
      const lastUserText = flattenMessageText(userMessages[userMessages.length - 1]);
      const toolMessages = req.messages.filter((m) => m.role === 'tool');
      const lastToolText = flattenMessageText(toolMessages[toolMessages.length - 1]);
      const isWorker = req.toolNames.includes('write');

      if (!isWorker) {
        // === SANDBOXED SUPERAGENT (read, grep, find, ls, bash — ZERO orchestration customTools, direct `xpod` CLI!) ===
        // A reverse wake informs the controller. It cannot sign the parent's decision.
        if (lastUserText.includes('Recorded evidence IDs:')) {
          return { text: 'Worker evidence is available for independent review.' };
        }
        if (toolMessages.length === 7) {
          workerTaskId = JSON.parse(lastToolText.trim()).taskId;
          return { toolCalls: [{ id: 'sa_rev_sparql', name: 'bash', arguments: {
            command: "xpod rdf sparql --scope .data/ 'PREFIX udfs: <https://undefineds.co/ns#> SELECT ?ev ?run WHERE { ?ev a udfs:Evidence ; udfs:run ?run . } LIMIT 10'",
          } }] };
        }
        if (toolMessages.length === 8) {
          return { toolCalls: [{ id: 'sa_rev_read_file', name: 'read', arguments: { path: 'artifact.txt' } }] };
        }
        if (toolMessages.length === 9) {
          if (!workerTaskId) throw new Error('Worker dispatch did not return a task');
          const controllerId = codec.decode(req.authorization!.slice('Bearer '.length))?.actor?.runId;
          if (!controllerId) throw new Error('Missing signed controller');
          const taskId = workerTaskId;
          const context = reviewContext;
          const store = podStore;
          const host = superAgentHost;
          await waitForCondition(async () => (await store.listEvidence(context, { taskId })).length > 0, 10_000);
          const runId = (await host.getTaskRunResult({ taskId, storeContext: context })).latestRun!.runId;
          const { evidence, reviewerId } = await recordIndependentOpinion(
            store, host, context, controllerId, taskId, runId,
          );
          const quote = (v: string) => "'" + v.replaceAll("'", "'\\''") + "'";
          return { toolCalls: [{ id: 'sa_rev_submit_report', name: 'bash', arguments: {
            command: [
              'xpod report submit', '--task', quote(taskId), '--run', quote(runId),
              '--reviewer-run-id', quote(reviewerId), '--verdict approved',
              "--summary 'Sandboxed bash SuperAgent verified artifact.txt and Pod Evidence via xpod CLI.'",
              ...evidence.snapshot.evidenceIds.flatMap(id => ['--evidence', quote(id)]),
              '--next-action deliver_to_user',
            ].join(' '),
          } }] };
        }
        // Initial orchestration turn:
        if (toolMessages.length === 0) {
          return {
            toolCalls: [{
              id: 'sa_probe_ro',
              name: 'bash',
              arguments: {
                command: [
                  'if echo hacked > hacked.txt 2>&1; then echo WRITE_UNEXPECTEDLY_SUCCEEDED; else echo OS_WRITE_DENIED; fi',
                  'XPOD_BIN="$(command -v xpod)"',
                  '[ -n "$XPOD_BIN" ]',
                  'if echo pwned >> "$XPOD_BIN" 2>&1; then echo SHIM_WRITE_UNEXPECTEDLY_SUCCEEDED; else echo OS_SHIM_WRITE_DENIED; fi',
                ].join(' && '),
              },
            }],
          };
        }
        if (toolMessages.length === 1) {
          if (lastToolText.includes('OS_WRITE_DENIED')) {
            observedWriteDeniedInSandbox = true;
          }
          if (lastToolText.includes('OS_SHIM_WRITE_DENIED')) {
            observedShimWriteDeniedInSandbox = true;
          }
          return {
            toolCalls: [{
              id: 'sa_schema_introspect',
              name: 'bash',
              arguments: {
                command: 'xpod rdf sparql --schema',
              },
            }],
          };
        }
        if (toolMessages.length === 2) {
          observedSchemaOutput = lastToolText;
          return {
            toolCalls: [{
              id: 'sa_query_custom_table',
              name: 'bash',
              arguments: {
                command: 'xpod rdf sparql --scope .data/custom-crm/ \'SELECT ?item ?milestone ?owner WHERE { ?item a <https://example.org/ns#ReleaseItem> ; <https://example.org/ns#milestone> ?milestone ; <https://example.org/ns#owner> ?owner . } LIMIT 10\'',
              },
            }],
          };
        }
        if (toolMessages.length === 3) {
          const parsedCustom = JSON.parse(lastToolText.trim()) as { rows?: Array<Record<string, string>> };
          observedCustomRows = parsedCustom.rows ?? [];
          return {
            toolCalls: [{
              id: 'sa_dispatch_v1',
              name: 'bash',
              arguments: {
                command: [
                  'xpod task dispatch',
                  "--title 'Worker v1 (to be replaced)'",
                  "--instruction 'WORKER_V1_OLD: wait or draft v1'",
                  '--target-agent worker-v1',
                  '--owned-path artifact.txt',
                  '--no-notify-on-finish',
                  '--no-wait-for-completion',
                ].join(' '),
              },
            }],
          };
        }
        if (toolMessages.length === 4) {
          const parsed = JSON.parse(lastToolText.trim()) as { taskId?: string };
          dispatchedV1TaskId = parsed.taskId;
          return {
            toolCalls: [{
              id: 'sa_query_sparql',
              name: 'bash',
              arguments: {
                command: 'xpod rdf sparql --scope .data/task/ \'PREFIX udfs: <https://undefineds.co/ns#> SELECT ?task ?status WHERE { ?task a udfs:Task ; udfs:status ?status . } LIMIT 20\'',
              },
            }],
          };
        }
        if (toolMessages.length === 5) {
          const parsed = JSON.parse(lastToolText.trim()) as { rowCount?: number };
          observedSparqlRows = parsed.rowCount ?? 0;
          const safeTaskId = (dispatchedV1TaskId ?? '').replace(/'/gu, "'\\''");
          return {
            toolCalls: [{
              id: 'sa_cancel_v1',
              name: 'bash',
              arguments: {
                command: `xpod task cancel '${safeTaskId}' --reason 'Replace with v2'`,
              },
            }],
          };
        }
        if (toolMessages.length === 6) {
          return {
            toolCalls: [{
              id: 'sa_dispatch_v2',
              name: 'bash',
              arguments: {
                command: [
                  'xpod task dispatch',
                  "--title 'Worker v2 (final)'",
                  "--instruction 'WORKER_V2_FINAL: Write HELLO_OPTION2_V2 to artifact.txt'",
                  '--target-agent worker-v2',
                  '--owned-path artifact.txt',
                  '--notify-on-finish',
                ].join(' '),
              },
            }],
          };
        }
        return { text: 'Inspected schema + custom table, dispatched v1, queried SPARQL, cancelled v1, and dispatched v2 via xpod CLI.' };
      }

      // === WORKER TURNS ===
      if (lastUserText.includes('WORKER_V1_OLD')) {
        return { text: 'v1 placeholder' };
      }
      if (toolMessages.length === 0) {
        return {
          toolCalls: [{
            id: 'worker_v2_write',
            name: 'write',
            arguments: {
              path: 'artifact.txt',
              content: 'HELLO_OPTION2_V2\n',
            },
          }],
        };
      }
      return { text: 'Worker v2 wrote artifact.txt with HELLO_OPTION2_V2.' };
    };

    let taskService!: TaskService<StoreContext>;
    const superAgentHost = new SuperAgentHost<StoreContext>({
      store: podStore,
      getTaskService: () => taskService,
      resolveRunContext: async (bindingId, ctx) => taskAuthBindingService.resolveRunContext(bindingId, ctx),
      dispatchInBackground: true,
      wakeInBackground: true,
    });

    const authenticator = new GatewayApiKeyAuthenticator({
      deployment: 'local',
      invocationTokenCodec: codec,
    });

    const server = new ApiServer({
      port: 0,
      host: '127.0.0.1',
      authMiddleware: new AuthMiddleware({ authenticator }),
    });

    // Wire canonical TaskHandler + PodSparql/Report handler — ZERO /v1/superagent/* routes!
    const issuerHolder: { issuer?: AiConnectionsInvocationKeyIssuer } = {};
    const stagedFs = createDiffStagedTestSolidFs(canonicalWorkspaceDir);
    const runtimeDriver = new PiAgentRuntimeDriver({
      piSdk: pi,
      solidfs: stagedFs,
      solidfsProjection: 'copy',
      agentLoopIsolation: 'sandboxed-process',
      requireSandbox: true,
      workerPath: DIST_WORKER_PATH,
      podBaseUrlResolver: async (owner) => (owner === WEB_ID ? POD_URL : undefined),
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
      aiConnectionInvocationKeyIssuer: {
        issue: (ctx) => issuerHolder.issuer!.issue(ctx),
      },
      requireAiConnectionsInvocationKeyIssuer: true,
    });

    registerTaskRoutes(server, {
      taskService,
      runStore: podStore,
    });

    server.post('/v1/chat/completions', async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        model?: string;
        messages?: Array<Record<string, any>>;
        tools?: Array<{ function?: { name?: string } }>;
      };
      const captured: CapturedInferenceRequest = {
        authorization: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
        model: body.model,
        messages: body.messages ?? [],
        toolNames: (body.tools ?? [])
          .map((tool) => tool.function?.name)
          .filter((name): name is string => typeof name === 'string'),
      };
      capturedRequests.push(captured);
      const reply = await respondToModel(captured);
      completionSeq += 1;
      const model = body.model ?? 'kimi-k3';

      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      const writeChunk = (delta: Record<string, unknown>, finishReason: string | null) => {
        res.write(`data: ${JSON.stringify({
          id: `chatcmpl-sb-${completionSeq}`,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        })}\n\n`);
      };
      if (reply.toolCalls && reply.toolCalls.length > 0) {
        writeChunk({
          role: 'assistant',
          content: null,
          tool_calls: reply.toolCalls.map((call, index) => ({
            index,
            id: call.id,
            type: 'function',
            function: { name: call.name, arguments: JSON.stringify(call.arguments) },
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

    // Register unified Solid Pod proxy LAST (after /v1/chat/completions & /api/tasks)!
    registerPodInvocationProxyRoutes(server, {
      superAgentHost,
      store: podStore,
      podAccess: ownerPodAccess,
      podBaseUrlResolver: async (owner) => (owner === WEB_ID ? POD_URL : undefined),
    });

    await server.start();
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to start E2E ApiServer');
    }
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    issuerHolder.issuer = new AiConnectionsInvocationKeyIssuer({
      codec,
      deployment: 'local',
      baseUrl: `${baseUrl}/v1`,
      audience: baseUrl,
      issuer: baseUrl,
      resolveModel: async () => 'kimi-k3',
    });

    try {
      const boundContext = await taskAuthBindingService.resolveRunContext(TASK_CREDENTIAL_REF, {
        userId: WEB_ID,
        podUrl: POD_URL,
        auth: { type: 'solid', webId: WEB_ID },
      });

      reviewContext = boundContext!;
      const authBinding = {
        id: TASK_CREDENTIAL_REF,
        kind: TaskAuthBindingKind.SOLID_CLIENT_CREDENTIALS,
        webId: WEB_ID,
        clientId: 'task-client-e2e',
        status: TaskAuthBindingStatus.ACTIVE,
        createdAt: Math.floor(Date.now() / 1000),
      };

      const rootResult = await taskService.createTask({
        title: 'Sandboxed bash SuperAgent root task',
        prompt: 'Orchestrate worker v1 -> SPARQL inspect -> cancel v1 -> dispatch v2 -> review.',
        workspace: workspaceRef,
        runner: 'pi:pi',
        triggerKind: TaskTriggerKind.ONCE,
        authBinding,
        agentId: 'superagent',
        agentRole: 'superagent',
        causalChain: createRootCausalChain({
          rootTriggerId: 'trig-sandbox-bash-e2e',
          agentId: 'superagent',
          maxHops: 6,
        }),
      }, boundContext!);

      expect(rootResult.run?.error).toBeUndefined();
      expect(rootResult.run?.status).toBe(RunStatus.COMPLETED);

      await waitForCondition(async () => {
        const reports = await podStore.listReports(boundContext!);
        return reports.length >= 1;
      }, 30_000);

      // Verify OS kernel blocked SuperAgent from writing to workdir AND from overwriting the mounted xpod CLI shim!
      expect(observedWriteDeniedInSandbox).toBe(true);
      expect(observedShimWriteDeniedInSandbox).toBe(true);
      expect(fs.existsSync(path.join(canonicalWorkspaceDir, 'hacked.txt'))).toBe(false);
      expect(observedSparqlRows).toBeGreaterThanOrEqual(2);

      // Verify `xpod rdf sparql --schema` inside the OS sandbox returned BOTH @undefineds.co/models built-in
      // tables AND the live-discovered user custom table (ReleaseItem + milestone + owner), and querying it worked!
      expect(observedSchemaOutput).toContain('udfs:Task');
      expect(observedSchemaOutput).toContain('Discovered User/Custom Tables');
      expect(observedSchemaOutput).toContain('ReleaseItem');
      expect(observedSchemaOutput).toContain('https://example.org/ns#milestone');
      expect(observedSchemaOutput).toContain('https://example.org/ns#owner');
      expect(observedCustomRows).toEqual([
        {
          item: `${POD_URL}.data/custom-crm/items.ttl#rel-2026`,
          milestone: 'M3-CLI-Convergence',
          owner: 'alice',
        },
      ]);

      // Verify SuperAgent had read/grep/find/ls/bash, NO write/edit, and ZERO orchestration customTools!
      const superAgentRequests = capturedRequests.filter((r) => !r.toolNames.includes('write'));
      const workerRequests = capturedRequests.filter((r) => r.toolNames.includes('write'));
      expect(superAgentRequests.length).toBeGreaterThanOrEqual(8);
      expect(workerRequests.length).toBeGreaterThanOrEqual(2);

      for (const req of superAgentRequests) {
        expect(req.authorization).toMatch(/^Bearer xpod_inv_v1\./);
        expect(req.authorization).not.toContain('sk-');
        expect(req.authorization).not.toContain('super-secret-e2e-never-leak');
        const decoded = codec.decode(req.authorization!.slice('Bearer '.length));
        expect(decoded?.actor?.agentRole).toBe('superagent');
        expect(req.toolNames).toEqual(expect.arrayContaining(['read', 'grep', 'find', 'ls', 'bash']));
        expect(req.toolNames).not.toContain('write');
        expect(req.toolNames).not.toContain('edit');
        for (const legacyTool of SUPERAGENT_ORCHESTRATION_TOOL_NAMES) {
          expect(req.toolNames).not.toContain(legacyTool);
        }
      }

      // Verify Workers ALSO carry signed actor identity (agentRole: 'worker') with narrow scopes only!
      for (const req of workerRequests) {
        expect(req.authorization).toMatch(/^Bearer xpod_inv_v1\./);
        const decoded = codec.decode(req.authorization!.slice('Bearer '.length));
        expect(decoded?.actor?.agentRole).toBe('worker');
        expect(decoded?.scopes).toEqual(['models:read', 'inference:write']);
      }

      // Verify Worker v2 wrote artifact.txt cleanly and v1 was cancelled/superseded.
      expect(fs.readFileSync(path.join(canonicalWorkspaceDir, 'artifact.txt'), 'utf8')).toContain('HELLO_OPTION2_V2');
      const cancelledV1 = await podStore.loadTask(dispatchedV1TaskId!, boundContext!);
      expect(cancelledV1.metadata?.superseded).toBe(true);

      // Verify Review Report persisted via pure Solid PATCH <pod>/.data/reports/<yyyy>/<MM>/<dd>/reports.ttl!
      const reports = await podStore.listReports(boundContext!);
      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatchObject({
        reportKind: ReportKind.REVIEW,
        status: ReportStatus.PUBLISHED,
        outcome: ReportOutcome.ACCEPTED,
        reviewer: 'urn:xpod:agent:independent-reviewer',
        actor: 'urn:xpod:agent:superagent',
      });
      expect(reports[0].summary).toContain('Sandboxed bash SuperAgent verified');

      await runBackend.close();
    } finally {
      await server.stop();
    }
  }, 45_000);

  it('scopes PodInvocationProxyHandler strictly to auth.authorizedPodUrl when present on xpod_inv_v1 (multi-Pod hardening)', async () => {
    const podAUrl = 'http://127.0.0.1:3000/alice-pod-a/';
    const podBUrl = 'http://127.0.0.1:3000/alice-pod-b/';
    const podA = createInMemorySolidPod({
      [`${podAUrl}notes/item.ttl`]: `@prefix ex: <https://example.org/ns#>.
<${podAUrl}notes/item.ttl#a1> ex:secret "POD_A_PRIVATE" .`,
    });
    const podB = createInMemorySolidPod({
      [`${podBUrl}notes/item.ttl`]: `@prefix ex: <https://example.org/ns#>.
<${podBUrl}notes/item.ttl#b1> ex:label "POD_B_ALLOWED" .`,
    });

    const codec = new AesInvocationTokenCodec({
      active: { kid: 'mp-1', secret: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef' },
    });
    const store = new InMemoryStore<StoreContext>();
    const superAgentHost = new SuperAgentHost<StoreContext>({
      store,
      getTaskService: () => ({ createTask: vi.fn() }),
    });

    const server = new ApiServer({
      port: 0,
      host: '127.0.0.1',
      authMiddleware: new AuthMiddleware({
        authenticator: new GatewayApiKeyAuthenticator({
          deployment: 'local',
          invocationTokenCodec: codec,
        }),
      }),
    });

    const podAccessFetch = vi.fn(async (_webId: string, opts?: { podBaseUrl?: string }) => {
      if (opts?.podBaseUrl === podBUrl) return podB.podFetch as unknown as typeof fetch;
      if (opts?.podBaseUrl === podAUrl) return podA.podFetch as unknown as typeof fetch;
      return undefined;
    });

    registerPodInvocationProxyRoutes(server, {
      superAgentHost,
      store,
      podAccess: { getPodFetch: podAccessFetch },
      // Deliberately returns Pod A to prove authorizedPodUrl (Pod B) takes strict precedence!
      podBaseUrlResolver: async () => podAUrl,
    });

    await server.start();
    try {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        throw new Error('Expected TCP address from ApiServer');
      }
      const origin = `http://127.0.0.1:${addr.port}`;
      const now = new Date();
      const podBToken = codec.encode({
        deployment: 'local',
        audience: origin,
        issuer: origin,
        webId: WEB_ID,
        podUrl: podBUrl,
        scopes: ['models:read', 'inference:write', 'sparql:read', 'orchestrate:tasks'],
        issuedAt: new Date(now.getTime() - 1000),
        expiresAt: new Date(now.getTime() + 60_000),
        taskCredential: { credentialRef: 'taskcred_mp_b', version: 1 },
        actor: {
          agentRole: 'superagent',
          agentId: 'superagent',
          runId: 'task/t_mp/2026/12/05/runs.ttl#run_mp_1',
          threadId: 'task/t_mp/index.ttl#thread_mp_1',
          taskId: 'index.ttl#t_mp',
        },
      });

      // Pod B (bound in token's podUrl / authorizedPodUrl) succeeds!
      const okGet = await fetch(`${origin}/alice-pod-b/notes/item.ttl`, {
        headers: { authorization: `Bearer ${podBToken}` },
      });
      expect(okGet.status).toBe(200);
      expect(await okGet.text()).toContain('POD_B_ALLOWED');

      const okSparql = await fetch(`${origin}/alice-pod-b/notes/-/sparql`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${podBToken}`,
          'content-type': 'application/sparql-query',
        },
        body: 'SELECT ?s ?o WHERE { ?s <https://example.org/ns#label> ?o } LIMIT 5',
      });
      expect(okSparql.status).toBe(200);

      // Pod A (even though podBaseUrlResolver returns Pod A!) MUST be rejected with 403!
      const deniedGet = await fetch(`${origin}/alice-pod-a/notes/item.ttl`, {
        headers: { authorization: `Bearer ${podBToken}` },
      });
      expect(deniedGet.status).toBe(403);
      expect(await deniedGet.text()).not.toContain('POD_A_PRIVATE');

      const deniedSparql = await fetch(`${origin}/alice-pod-a/notes/-/sparql`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${podBToken}`,
          'content-type': 'application/sparql-query',
        },
        body: 'SELECT ?s ?o WHERE { ?s ?p ?o } LIMIT 5',
      });
      expect(deniedSparql.status).toBe(403);
    } finally {
      await server.stop();
    }
  });
});
