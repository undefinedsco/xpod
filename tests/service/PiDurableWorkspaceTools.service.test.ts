import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { createRegistry, type Conversation } from '@earendil-works/pi-durable';
import type { PodAccessFetchProvider, PodAccessRequestContext } from '../../src/api/ai-gateway/pod/OwnerPodAccess';
import type { StoreContext } from '../../src/api/chatkit/store';
import { createLocalPiChatStart } from '../../src/api/chatkit/LocalPiThreadHistory';
import { openLocalPiDevice, type OpenLocalPiDeviceOptions } from '../../src/api/runs/openLocalPiDevice';
import {
  LocalRunDispatchStore,
  type LocalRunDispatchReceipt,
  type LocalRunNativeSubmission,
} from '../../src/api/runs/LocalRunDispatchStore';
import { PiDurableHarnessHost } from '../../src/api/runs/PiDurableHarnessHost';
import {
  createLocalWorkspaceListTool,
  createLocalWorkspaceReadTool,
} from '../../src/api/runs/PiDurableWorkspaceTools';
import { createLocalWorkspaceWriteTool, createLocalWorkspaceEditTool } from '../../src/api/runs/PiDurableWorkspaceWriteTool';
import { applyDurableToolDefaults, defineDurableTool } from '../../src/api/runs/PiDurableToolRecovery';
import { acceptScheduledLocalRun, scheduledLocalRunIdentity } from '../../src/api/runs/ScheduledLocalRun';
import { RunProjectionOutbox, type RunProjectionScope } from '../../src/api/runs/RunProjectionOutbox';
import { getSqliteRuntime } from '../../src/storage/SqliteRuntime';

const ROOT = path.join(process.cwd(), '.test-data/pi-durable-workspace-tools');
const WEB_ID = 'https://pod.example/alice/profile#me';
const DEVICE_ID = 'fixture-device';

const scratchDirectories: string[] = [];
afterAll(async () => {
  await Promise.all(scratchDirectories.map(directory => rm(directory, { recursive: true, force: true })));
});

async function scratch(): Promise<string> {
  await mkdir(ROOT, { recursive: true });
  const directory = await mkdtemp(path.join(ROOT, 'device-'));
  scratchDirectories.push(directory);
  return directory;
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 20_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('timed out waiting for condition');
}

function threadFor(podIri: string, name = 'workspace_read'): string {
  return `${podIri}.data/chat/default/index.ttl#thread_${name}`;
}

function entryKinds(conversation: Conversation) {
  return conversation.entries({ order: 'ascending' }, 400, undefined, BACKGROUND_CONTEXT)
    .then(page => page.items);
}

/** The transcript of the latest tool result, as the model would see it. */
async function lastToolResult(conversation: Conversation): Promise<string> {
  const results = (await entryKinds(conversation)).filter(entry => entry.kind === 'pi.tool-result');
  return JSON.stringify(results.at(-1));
}

async function settle(conversation: Conversation, toolResults: number, answers: number): Promise<void> {
  await waitFor(async () => {
    const items = await entryKinds(conversation);
    return items.filter(entry => entry.kind === 'pi.tool-result').length >= toolResults &&
      items.filter(entry => entry.kind === 'pi.assistant').length >= answers;
  });
}

interface PodRequest {
  url: string;
  method: string;
  accept: string | null;
  authorization: string | null;
}

/**
 * A loopback Pod whose root is the verified Pod root of the fixture. Each path
 * answers one deterministic resource, so a single accepted device proves an
 * allowed read, bounded output, and the size, media-type and redirect refusals.
 */
async function podFixture(): Promise<{
  root: string;
  requests: PodRequest[];
  close(): Promise<void>;
}> {
  const requests: PodRequest[] = [];
  const long = Array.from({ length: 900 }, (_, index) => `line ${index}`).join('\n');
  const server: Server = createServer((request, response) => {
    const address = server.address() as { port: number };
    requests.push({
      url: `http://127.0.0.1:${address.port}${request.url ?? ''}`,
      method: request.method ?? '',
      accept: request.headers.accept ?? null,
      authorization: request.headers.authorization ?? null,
    });
    const pathname = request.url ?? '/';
    // The workspace root container. It deliberately carries sibling, foreign,
    // grandchild, query, fragment, literal and encoded statements that a
    // correct listing must ignore; only the five direct canonical children
    // belong to it.
    if (pathname === '/alice/work/') {
      response.writeHead(200, { 'content-type': 'text/turtle; charset=utf-8' });
      response.end([
        '@prefix ldp: <http://www.w3.org/ns/ldp#> .',
        '<> a ldp:BasicContainer ;',
        '  ldp:contains <a.txt>, <notes/>, <plan.md>, <sub/>, <z.txt>,',
        '    <sub/deep.md>, <notes/plan.md>, <../bob/secret.md>,',
        '    <?raw=1>, <#fragment>, <bad%2Fname>, <bad%2Ename>, "literal" .',
        '<https://elsewhere.example/foreign/> ldp:contains <foreign.txt> .',
        '<../work-other/> ldp:contains <sibling.txt> .',
        '<> <https://example.example/title> "not containment" .',
        '',
      ].join('\n'));
      return;
    }
    // A nested container lists its own children only.
    if (pathname === '/alice/work/notes/') {
      response.writeHead(200, { 'content-type': 'text/turtle' });
      response.end([
        '@prefix ldp: <http://www.w3.org/ns/ldp#> .',
        '<> ldp:contains <plan.md>, <guide.md>, <nested/>, <nested/deep.md>,',
        '  <../plan.md>, <bad%2Ename> .',
        '',
      ].join('\n'));
      return;
    }
    if (pathname === '/alice/work/many/') {
      // One more direct child than the default bound: the listing must be
      // refused rather than silently truncated.
      response.writeHead(200, { 'content-type': 'text/turtle' });
      response.end([
        '@prefix ldp: <http://www.w3.org/ns/ldp#> .',
        '<> ldp:contains',
        Array.from({ length: 501 }, (_, index) => `  <f${String(index).padStart(3, '0')}.txt>`).join(', '),
        '  .',
        '',
      ].join('\n'));
      return;
    }
    if (pathname === '/alice/work/huge/') {
      response.writeHead(200, { 'content-type': 'text/turtle' });
      response.end('x'.repeat(300 * 1024));
      return;
    }
    if (pathname === '/alice/work/broken/') {
      response.writeHead(200, { 'content-type': 'text/turtle' });
      response.end('@prefix ldp: <http://www.w3.org/ns/ldp#> . <> ldp:contains <unterminated .');
      return;
    }
    if (pathname === '/alice/work/graph/') {
      response.writeHead(200, { 'content-type': 'text/turtle' });
      response.end('<graph> { <> <http://www.w3.org/ns/ldp#contains> <named-graph-only.md> . }');
      return;
    }
    if (pathname === '/alice/work/moved/') {
      response.writeHead(302, { location: '/alice/elsewhere/' });
      response.end('moved');
      return;
    }
    if (pathname === '/alice/work/html/') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<html></html>');
      return;
    }
    if (pathname.endsWith('/notes/plan.md')) {
      response.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8' });
      response.end('# Plan\n\nread the workspace file.\n');
      return;
    }
    if (pathname.endsWith('/notes/long.txt')) {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end(long);
      return;
    }
    if (pathname.endsWith('/notes/big.txt')) {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('x'.repeat(200 * 1024));
      return;
    }
    if (pathname.endsWith('/notes/binary.bin')) {
      response.writeHead(200, { 'content-type': 'application/octet-stream' });
      response.end('binary payload');
      return;
    }
    if (pathname.endsWith('/notes/nul.txt')) {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('before\u0000after');
      return;
    }
    if (pathname.endsWith('/notes/moved.md')) {
      response.writeHead(302, { location: '/alice/elsewhere.md' });
      response.end('moved');
      return;
    }
    response.writeHead(404, { 'content-type': 'text/plain' });
    response.end('not found');
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing loopback Pod address');
  return {
    root: `http://127.0.0.1:${address.port}/alice/`,
    requests,
    async close() {
      server.closeAllConnections?.();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

interface GatewayRequest {
  tools: string[];
  authorization: string | null;
  pod: string | null;
}

/**
 * A loopback OpenAI-compatible Gateway. One scripted tool call per turn, then a
 * final answer, so the installed writer (not the fixture) executes the tool.
 */
async function gatewayFixture(): Promise<{
  baseUrl: string;
  requests: GatewayRequest[];
  script(args: object, tool?: string): void;
  close(): Promise<void>;
}> {
  const model = 'fixture-model';
  const requests: GatewayRequest[] = [];
  let pending: { args: object; tool: string } | undefined;
  const choice = (delta: object, finishReason: string | null) => JSON.stringify({
    id: 'fixture', created: 1, model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  });
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', chunk => chunks.push(Buffer.from(chunk)));
    request.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        tools?: { function?: { name?: string } }[];
      };
      requests.push({
        tools: (parsed.tools ?? []).map(tool => tool.function?.name ?? ''),
        authorization: request.headers.authorization ?? null,
        pod: (request.headers['x-xpod-pod-url'] as string | undefined) ?? null,
      });
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      if (pending) {
        const { args, tool } = pending;
        pending = undefined;
        response.end([
          `data: ${choice({ role: 'assistant', tool_calls: [{
            index: 0, id: 'call_read', type: 'function', function: { name: tool },
          }] }, null)}`,
          `data: ${choice({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify(args) } }] }, null)}`,
          `data: ${choice({}, 'tool_calls')}`,
          'data: [DONE]',
          '',
        ].join('\n\n'));
        return;
      }
      response.end([
        `data: ${choice({ role: 'assistant', content: 'workspace read complete' }, null)}`,
        `data: ${choice({}, 'stop')}`,
        'data: [DONE]',
        '',
      ].join('\n\n'));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing loopback Gateway address');
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    script(args, tool = 'read_workspace_file') { pending = { args, tool }; },
    async close() {
      server.closeAllConnections?.();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

function podContext(webId: string, authorizedPodUrl: string): StoreContext {
  return {
    userId: webId,
    auth: {
      type: 'solid', webId, authorizedPodUrl, viaApiKey: true,
      clientId: 'fixture-client', clientSecret: 'fixture-secret',
    },
    taskCredential: { credentialRef: 'fixture-grant', version: 1 },
  };
}

describe('installed durable workspace read', () => {
  it('reads one verified Pod file through the registered tool and refuses other paths, roots, identities and payloads', async () => {
    const storageRoot = await scratch();
    const gateway = await gatewayFixture();
    const pod = await podFixture();
    const scope: RunProjectionScope = { webId: WEB_ID, podIri: pod.root, deviceId: DEVICE_ID };
    const thread = threadFor(scope.podIri);
    /** The URLs the installed tool asked the authenticated transport to open. */
    const podRequests: string[] = [];
    const notificationTicketRequests: Array<{ url: string; method?: string }> = [];
    const grants: unknown[] = [];
    const notificationTicketUrl = new URL('/v1/notifications/tickets', scope.podIri).href;
    const podAccess: PodAccessFetchProvider = {
      async getPodFetch(owner: string, context?: PodAccessRequestContext) {
        expect(owner).toBe(scope.webId);
        return async (input, init) => {
          const url = String(input);
          if (url === notificationTicketUrl) {
            expect(init?.method).toBe('POST');
            expect(context?.taskCredential).toEqual({ credentialRef: 'fixture-grant', version: 1 });
            notificationTicketRequests.push({ url, method: init?.method });
            return new Response('Not Found', { status: 404 });
          }
          // The installed transport forwards the device's frozen task grant; the
          // tool never holds, copies or replays a bearer token itself.
          grants.push(context?.taskCredential);
          podRequests.push(url);
          expect(new Headers(init?.headers).get('authorization')).toBeNull();
          return fetch(url, init);
        };
      },
    };
    let current: StoreContext | undefined = podContext(scope.webId, scope.podIri);
    const options: OpenLocalPiDeviceOptions = {
      storageRoot, scope, podAccess,
      pod: {
        createRunApprovalSource() { throw new Error('Fixture Pod is offline'); },
        async isProjectedRunCancellationRequested() { return false; },
        async syncNextLocalRunProjection() { return false; },
      },
      async resolvePodContext() { return current; },
      gateway: {
        canonicalBaseUrl: gateway.baseUrl, runtimeBaseUrl: gateway.baseUrl,
        modelIds: ['fixture-model'], defaultModelId: 'fixture-model',
        async resolveInvocation() {
          return { baseUrl: gateway.baseUrl, apiKey: 'fixture-invocation' };
        },
        // The installed model transport may only reach its one Gateway endpoint;
        // the workspace read must never borrow it.
        fetch: (input, init) => {
          expect(input instanceof Request ? input.url : String(input))
            .toBe(`${gateway.baseUrl}/chat/completions`);
          return fetch(input, init);
        },
      },
    };
    let opened: Awaited<ReturnType<typeof openLocalPiDevice>>;
    try {
      opened = await openLocalPiDevice(options, () => import('../../src/api/runs/PiDurableDeviceModule'));
      expect(opened).toBeDefined();
      const device = opened!.device;
      gateway.script({ path: 'notes/plan.md' });
      // An ordinary accepted Run whose workspace is a scoped directory below the
      // owner's verified Pod root, as real Pod fixtures use.
      const workspace = `${scope.podIri}work/`;
      // The ChatKit start path is the normal local submission: it derives the
      // Thread, accepts the Run and reads it, exactly as the applet does.
      const chatStart = createLocalPiChatStart(async () => ({
        workspace, runner: 'pi:pi', scope, open: async () => device,
      }));
      const chatThread = await chatStart({
        workspace, execution_device_id: scope.deviceId,
        input: { request_id: 'workspace-read-happy', content: [{ type: 'input_text', text: 'read the plan' }] },
      }, {} as StoreContext, {
        makeThreadId: () => 'chat/default/index.ttl#thread_workspace_read',
        readItem: async () => { throw new Error('This turn imports no history'); },
      });
      expect(chatThread?.thread).toMatchObject({ id: 'chat/default/index.ttl#thread_workspace_read', workspace });
      expect(JSON.stringify(await chatThread!.read(AbortSignal.timeout(30_000))))
        .toContain('workspace read complete');

      // The model was offered the real registered read-only tools, not a shell
      // or writer.
      expect(gateway.requests[0]!.tools)
        .toEqual(expect.arrayContaining(['read_workspace_file', 'list_workspace_directory', 'request_approval']));
      expect(gateway.requests[0]!.tools).not.toContain('bash');
      expect(gateway.requests[0]!.tools).not.toContain('write');
      expect(gateway.requests[0]).toMatchObject({ pod: scope.podIri, authorization: 'Bearer fixture-invocation' });

      const native = await device.readThread(thread, scope);
      const conversation = native!.conversation!;
      const read = await lastToolResult(conversation);
      expect(read).toContain('read the workspace file.');
      expect(read).toContain('notes/plan.md');
      expect(read).toContain('"mediaType":"text/markdown"');
      expect(read).toContain('"truncated":false');
      expect(podRequests).toEqual([`${workspace}notes/plan.md`]);
      expect(notificationTicketRequests.every(req => req.method === 'POST' && req.url === notificationTicketUrl)).toBe(true);
      expect(grants).toEqual([{ credentialRef: 'fixture-grant', version: 1 }]);
      expect(pod.requests).toHaveLength(1);
      expect(pod.requests[0]).toMatchObject({ method: 'GET', authorization: null });
      expect(pod.requests[0]!.accept).toContain('text/markdown');

      /**
       * One more explicit turn on the same accepted device. A refused tool ends
       * that turn failed, which is exactly what the refusal test asserts, so the
       * turn's rejection is observed rather than propagated.
       */
      let tools = 1;
      let answers = 1;
      const attempt = async (
        clientRequestId: string,
        args: object,
        tool = 'read_workspace_file',
      ) => {
        gateway.script(args, tool);
        await device.submitThreadTurn(
          { thread, clientRequestId, body: `attempt ${clientRequestId}` },
          scope, AbortSignal.timeout(30_000),
        ).catch(() => undefined);
        tools += 1;
        answers += 1;
        await settle(conversation, tools, answers);
        return lastToolResult(conversation);
      };
      const beforePaths = podRequests.length;
      expect(await attempt('absolute', { path: '/etc/passwd' }))
        .toContain('Only a workspace-relative path may be read');
      expect(await attempt('url', { path: 'https://elsewhere.example/notes/plan.md' }))
        .toContain('Only a workspace-relative path may be read');
      expect(await attempt('parent', { path: '../secret.md' }))
        .toContain('The requested path leaves the Run workspace');
      expect(await attempt('encoded', { path: '%2e%2e/secret.md' }))
        .toContain('The requested path is not a canonical workspace path');
      expect(await attempt('query', { path: 'notes/plan.md?raw=1' }))
        .toContain('Only a workspace-relative path may be read');
      // None of those refusals opened a Pod connection at all.
      expect(podRequests).toHaveLength(beforePaths);

      expect(await attempt('binary', { path: 'notes/binary.bin' }))
        .toContain('The workspace resource is not a text file');
      expect(await attempt('nul', { path: 'notes/nul.txt' }))
        .toContain('The workspace resource is not a text file');
      expect(await attempt('big', { path: 'notes/big.txt' }))
        .toMatch(/larger than \d+ bytes/u);
      expect(await attempt('redirect', { path: 'notes/moved.md' }))
        .toContain('could not be read');
      expect(await attempt('missing', { path: 'notes/missing.md' }))
        .toContain('was not found');
      const truncated = await attempt('long', { path: 'notes/long.txt' });
      expect(truncated).toContain('"truncated":true');
      expect(truncated).toContain('"lines":900');
      expect(truncated).toContain('showing 400 of 900 lines');
      // The loopback Pod saw only GETs, and never a credential the tool minted.
      expect(pod.requests.every(request => request.method === 'GET' && request.authorization === null)).toBe(true);

      // A different owner, a different Pod root and an absent session each fail
      // closed before the Pod transport is even asked for a fetch.
      const afterReads = podRequests.length;
      const grantCount = grants.length;
      current = podContext('https://pod.example/bob/profile#me', scope.podIri);
      expect(await attempt('other-identity', { path: 'notes/plan.md' }))
        .toContain('awaiting authorized Pod access');
      current = podContext(scope.webId, 'https://other.example/alice/');
      expect(await attempt('other-root', { path: 'notes/plan.md' }))
        .toContain('awaiting authorized Pod access');
      current = undefined;
      expect(await attempt('no-session', { path: 'notes/plan.md' }))
        .toContain('awaiting authorized Pod access');
      expect(podRequests).toHaveLength(afterReads);
      expect(grants).toHaveLength(grantCount);

      // The verified authority still reads after all those refusals.
      current = podContext(scope.webId, scope.podIri);
      const recovered = await attempt('after-refusals', { path: 'notes/plan.md' });
      expect(recovered).toContain('read the workspace file.');
      expect(podRequests.at(-1)).toBe(`${workspace}notes/plan.md`);

      // ---- The read-only directory tool, on the same accepted device. ----

      // Omitted path means the workspace root; exactly one bounded Turtle GET
      // is made, and no file body or foreign resource is fetched.
      const beforeListing = podRequests.length;
      const beforePod = pod.requests.length;
      const rootListing = await attempt('list-root', {}, 'list_workspace_directory');
      expect(rootListing).toContain('directory .');
      expect(rootListing).toContain('"directory":"."');
      expect(rootListing).toContain('"name":"a.txt","type":"file"');
      expect(rootListing).toContain('"name":"notes","type":"directory"');
      expect(rootListing).toContain('"name":"sub","type":"directory"');
      expect(rootListing).toContain('"name":"z.txt","type":"file"');
      // Deterministic ordering by relative name, not Pod response order.
      expect(rootListing).toContain([
        '"entries":[',
        '{"name":"a.txt","type":"file"},',
        '{"name":"notes","type":"directory"},',
        '{"name":"plan.md","type":"file"},',
        '{"name":"sub","type":"directory"},',
        '{"name":"z.txt","type":"file"}',
        ']',
      ].join(''));
      // Sibling, foreign, grandchild, query, fragment, encoded and literal
      // statements are absent from the result and its relative names.
      for (const rejected of [
        'sibling.txt', 'foreign.txt', 'secret.md', 'deep.md', 'plan.md?raw=1',
        'bad%2Fname', 'bad%2Ename',
      ]) {
        expect(rootListing).not.toContain(rejected);
      }
      expect(podRequests).toHaveLength(beforeListing + 1);
      expect(podRequests.at(-1)).toBe(`${workspace}`);
      // That single request was one GET for the container metadata only; no
      // child, file body, SPARQL, write or foreign request accompanied it.
      expect(pod.requests).toHaveLength(beforePod + 1);
      expect(pod.requests.at(-1)).toMatchObject({ method: 'GET', authorization: null });
      expect(pod.requests.at(-1)!.accept).toBe('text/turtle');
      // Every listing request is a container URL, never a child resource.
      expect(pod.requests.slice(beforePod).every(request => request.url.endsWith('/'))).toBe(true);

      // `.` and a single trailing slash name the same container as the omitted
      // path. The listing stays deterministic and relative.
      const dotListing = await attempt('list-dot', { path: '.' }, 'list_workspace_directory');
      expect(dotListing).toContain('"name":"a.txt","type":"file"');
      expect(podRequests.at(-1)).toBe(`${workspace}`);
      const nestedListing = await attempt('list-nested', { path: 'notes/' }, 'list_workspace_directory');
      expect(nestedListing).toContain('"directory":"notes"');
      expect(nestedListing).toContain('"name":"guide.md","type":"file"');
      expect(nestedListing).toContain('"name":"nested","type":"directory"');
      expect(nestedListing).not.toContain('deep.md');
      expect(nestedListing).not.toContain('../plan.md');
      expect(podRequests.at(-1)).toBe(`${workspace}notes/`);
      const nestedNoSlash = await attempt('list-nested-noslash', { path: 'notes' }, 'list_workspace_directory');
      expect(nestedNoSlash).toContain('"name":"guide.md","type":"file"');
      expect(podRequests.at(-1)).toBe(`${workspace}notes/`);

      // Invalid selectors are refused before any Pod request: foreign and
      // encoded paths, query/fragment, dot segments and double separators.
      const beforeInvalid = podRequests.length;
      const beforeForeignSends = pod.requests.length;
      for (const [id, path] of [
        ['list-absolute', '/alice/'],
        ['list-url', 'https://elsewhere.example/alice/work/'],
        ['list-parent', '../alice/'],
        ['list-encoded', '%2e%2e/alice/'],
        ['list-encoded-sep', 'notes%2Fplan.md'],
        ['list-query', 'notes?raw=1'],
        ['list-fragment', 'notes#frag'],
        ['list-dot-segment', 'notes/./sub'],
        ['list-double-slash', 'notes//sub'],
      ] as const) {
        const result = await attempt(id, { path }, 'list_workspace_directory');
        expect(result).toMatch(/Only a workspace-relative directory may be listed|not a canonical workspace path|leaves the Run workspace/u);
      }
      expect(podRequests).toHaveLength(beforeInvalid);
      expect(pod.requests).toHaveLength(beforeForeignSends);

      // Oversized, invalid and non-Turtle metadata, and a redirected
      // container, each fail honestly instead of emitting a partial list.
      expect(await attempt('list-huge', { path: 'huge/' }, 'list_workspace_directory'))
        .toMatch(/larger than \d+ bytes/u);
      expect(await attempt('list-many', { path: 'many/' }, 'list_workspace_directory'))
        .toMatch(/more than \d+ entries/u);
      expect(await attempt('list-broken', { path: 'broken/' }, 'list_workspace_directory'))
        .toContain('metadata is invalid');
      expect(await attempt('list-graph', { path: 'graph/' }, 'list_workspace_directory'))
        .toContain('metadata is invalid');
      expect(await attempt('list-html', { path: 'html/' }, 'list_workspace_directory'))
        .toContain('metadata is not Turtle');
      expect(await attempt('list-redirect', { path: 'moved/' }, 'list_workspace_directory'))
        .toContain('could not be listed');
      expect(await attempt('list-missing', { path: 'absent/' }, 'list_workspace_directory'))
        .toContain('was not found');

      // Wrong owner / wrong Pod still refuse to even resolve a transport, so
      // not one list request or grant is issued.
      const beforeForeignAuthority = podRequests.length;
      const beforeForeignGrant = grants.length;
      current = podContext('https://pod.example/bob/profile#me', scope.podIri);
      expect(await attempt('list-other-identity', {}, 'list_workspace_directory'))
        .toContain('awaiting authorized Pod access');
      current = podContext(scope.webId, 'https://other.example/alice/');
      expect(await attempt('list-other-root', { path: 'notes/' }, 'list_workspace_directory'))
        .toContain('awaiting authorized Pod access');
      current = undefined;
      expect(await attempt('list-no-session', {}, 'list_workspace_directory'))
        .toContain('awaiting authorized Pod access');
      expect(podRequests).toHaveLength(beforeForeignAuthority);
      expect(grants).toHaveLength(beforeForeignGrant);

      // The verified authority still lists, and the whole flow sent only GETs
      // with no credential the tool minted and no write of any kind.
      current = podContext(scope.webId, scope.podIri);
      expect(await attempt('list-recovered', {}, 'list_workspace_directory'))
        .toContain('"name":"a.txt","type":"file"');
      expect(pod.requests.every(request =>
        request.method === 'GET' && request.authorization === null)).toBe(true);
    } finally {
      await opened?.close();
      await gateway.close();
      await pod.close();
    }
  }, 180_000);
});

describe('installed workspace read availability', () => {
  it('keeps the tool installed but unavailable when the host has no owner transport', async () => {
    const storageRoot = await scratch();
    const gateway = await gatewayFixture();
    const pod = await podFixture();
    const scope: RunProjectionScope = { webId: WEB_ID, podIri: pod.root, deviceId: DEVICE_ID };
    const thread = threadFor(scope.podIri, 'no_transport');
    // The same module opened without `podAccess`, which is what an installation
    // that never configured the owner transport looks like. Even a fully
    // authorized session and a correctly accepted Run do not make the read
    // available: absence stays unavailable instead of borrowing the caller's
    // credential or the store's private session.
    const opened = await openLocalPiDevice({
      storageRoot, scope,
      pod: {
        createRunApprovalSource() { throw new Error('Fixture Pod is offline'); },
        async isProjectedRunCancellationRequested() { return false; },
        async syncNextLocalRunProjection() { return false; },
      },
      async resolvePodContext() { return podContext(scope.webId, scope.podIri); },
      gateway: {
        canonicalBaseUrl: gateway.baseUrl, runtimeBaseUrl: gateway.baseUrl,
        modelIds: ['fixture-model'], defaultModelId: 'fixture-model',
        async resolveInvocation() { return { baseUrl: gateway.baseUrl, apiKey: 'fixture-only' }; },
      },
    }, () => import('../../src/api/runs/PiDurableDeviceModule'));
    try {
      // The directory tool is installed too, and is just as unavailable: no
      // transport means no request, not a fallback.
      gateway.script({}, 'list_workspace_directory');
      const started = opened!.device.startThread({
        thread, clientRequestId: 'no-transport', body: 'read anyway', workspace: scope.podIri, runner: 'pi:pi',
      }, scope);
      await started.read(AbortSignal.timeout(30_000)).catch(() => undefined);
      const conversation = (await opened!.device.readThread(thread, scope))!.conversation!;
      expect(await lastToolResult(conversation)).toContain('awaiting authorized Pod access');
      // Both tools are still registered and offered; only their transport is missing.
      expect(gateway.requests[0]!.tools)
        .toEqual(expect.arrayContaining(['read_workspace_file', 'list_workspace_directory']));
      expect(pod.requests).toEqual([]);
    } finally {
      await opened?.close();
      await gateway.close();
      await pod.close();
    }
  }, 180_000);
});

describe('durable workspace read binding', () => {
  const scope: RunProjectionScope = {
    webId: WEB_ID, podIri: 'https://pod.example/alice/', deviceId: DEVICE_ID,
  };
  const thread = threadFor(scope.podIri, 'binding');
  const acceptedRequest = (seed: string) => ({
    requestId: `workspace-read-${seed}`,
    runId: `task/workspace/2026/11/26/runs.ttl#run_${seed}`,
    targetDeviceId: scope.deviceId,
    body: `fixture prompt ${seed}`,
    projection: { thread, workspace: scope.podIri, runner: 'pi:pi', createdAt: 1 },
  });

  it('refuses a foreign Run root, runner and native submission without issuing a Pod request', async () => {
    const root = await scratch();
    const db = getSqliteRuntime().openDatabase(path.join(root, 'dispatch.sqlite'));
    const outbox = new RunProjectionOutbox(db, scope);
    const runs = new LocalRunDispatchStore(db, scope);
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    const model = faux.getModel();
    const reads: string[] = [];
    let accepted: LocalRunDispatchReceipt;
    let workspace = scope.podIri;
    let runner = 'pi:pi';
    let submission: 'exact' | 'mismatch' = 'exact';
    const container = [
      '@prefix ldp: <http://www.w3.org/ns/ldp#> .',
      '<> ldp:contains <plan.md>, <notes/>, <../outside.md>, <https://elsewhere.example/x> .',
      '',
    ].join('\n');
    const nativeSubmission = (): LocalRunNativeSubmission | undefined => {
      const native = runs.confirmedSubmission(accepted);
      return submission === 'mismatch' && native
        ? { conversationId: native.conversationId, submissionId: native.submissionId + 1 }
        : native;
    };
    const opened = await PiDurableHarnessHost.open({
      storageDir: path.join(root, 'harness'), models, registry: createRegistry(),
      tools: [
        createLocalWorkspaceReadTool({
          scope,
          binding: {
            listCandidates: id => runs.approvalCandidates(id),
            acceptedRun: runId => runId === accepted.runId
              ? { receipt: accepted, workspace, runner, submission: nativeSubmission() }
              : undefined,
          },
          async authorize() {
            return {
              root: scope.podIri,
              fetch: async input => {
                reads.push(String(input));
                return new Response('should never be read', { headers: { 'content-type': 'text/plain' } });
              },
            };
          },
        }),
        // The same binding source and authority drive the directory tool, so
        // none of the read's scope checks can be bypassed by listing.
        createLocalWorkspaceListTool({
          scope,
          binding: {
            listCandidates: id => runs.approvalCandidates(id),
            acceptedRun: runId => runId === accepted.runId
              ? { receipt: accepted, workspace, runner, submission: nativeSubmission() }
              : undefined,
          },
          async authorize() {
            return {
              root: scope.podIri,
              fetch: async input => {
                reads.push(String(input));
                return new Response(container, {
                  headers: { 'content-type': 'text/turtle' },
                });
              },
            };
          },
        }),
      ],
      localRunDevice: () => ({
        dispatch: runs, outbox, syncNextProjection: async () => false,
        configureConversation: conversation =>
          conversation.configure({ model: { provider: model.provider, modelId: model.id } }, BACKGROUND_CONTEXT),
      }),
    }, BACKGROUND_CONTEXT);
    try {
      let conversation: Conversation | undefined;
      let turn = 0;
      const requireConversation = async () => {
        conversation ??= await opened.host.conversationForLocalThread(runs.localConversationBinding(accepted));
        return conversation;
      };
      const nextTurn = async (script: {
        workspace?: string;
        runner?: string;
        submission?: 'exact' | 'mismatch';
        tool?: 'read_workspace_file' | 'list_workspace_directory';
        args?: Record<string, string>;
      }) => {
        turn += 1;
        workspace = script.workspace ?? scope.podIri;
        runner = script.runner ?? 'pi:pi';
        submission = script.submission ?? 'exact';
        faux.setResponses([
          fauxAssistantMessage(
            fauxToolCall(script.tool ?? 'read_workspace_file', script.args ?? { path: 'notes/plan.md' }),
            { stopReason: 'toolUse' },
          ),
          fauxAssistantMessage('turn complete'),
        ]);
        accepted = opened.localRuns!.accept(acceptedRequest(`turn-${turn}`), scope);
        const current = await requireConversation();
        await settle(current, turn, turn);
        return lastToolResult(current);
      };

      // 1. Another Pod root entirely.
      expect(await nextTurn({ workspace: 'https://other.example/alice/' }))
        .toContain('not inside this device\'s verified Pod root');
      expect(reads).toEqual([]);

      // 2. A sibling whose path merely shares the root's prefix is not inside it.
      expect(await nextTurn({ workspace: 'https://pod.example/alice-other/' }))
        .toContain('not inside this device\'s verified Pod root');
      expect(reads).toEqual([]);

      // 3. An encoded traversal in the accepted workspace is not canonical.
      expect(await nextTurn({ workspace: `${scope.podIri}%2e%2e/bob/` }))
        .toContain('not inside this device\'s verified Pod root');
      expect(reads).toEqual([]);

      // 4. Another runner's accepted Run.
      expect(await nextTurn({ runner: 'pi:other' }))
        .toContain('does not belong to this Pi execution');
      expect(reads).toEqual([]);

      // 5. The exact root, but the durable native submission is not the one the
      // SDK selected: the call is refused before any transport use.
      expect(await nextTurn({ submission: 'mismatch' }))
        .toContain('another native submission');
      expect(reads).toEqual([]);

      // 6. An ordinary scoped Run workspace below the verified root resolves
      // the same relative path against its own directory, not the Pod root.
      expect(await nextTurn({ workspace: `${scope.podIri}work/` }))
        .toContain('should never be read');
      expect(reads).toEqual([`${scope.podIri}work/notes/plan.md`]);

      // 7. The verified root itself still reads at the root.
      expect(await nextTurn({})).toContain('should never be read');
      expect(reads).toEqual([
        `${scope.podIri}work/notes/plan.md`,
        `${scope.podIri}notes/plan.md`,
      ]);

      // 8. The directory tool refuses the same foreign Run root before any
      // metadata GET, and names only the direct canonical children when it is
      // allowed to run.
      const beforeListRefusals = reads.length;
      expect(await nextTurn({
        workspace: 'https://other.example/alice/',
        tool: 'list_workspace_directory', args: {},
      })).toContain('not inside this device\'s verified Pod root');
      expect(await nextTurn({
        workspace: `${scope.podIri}%2e%2e/bob/`,
        tool: 'list_workspace_directory', args: { path: 'notes/' },
      })).toContain('not inside this device\'s verified Pod root');
      expect(await nextTurn({
        workspace: `${scope.podIri}work/`,
        tool: 'list_workspace_directory', args: {},
      })).toContain('"name":"notes","type":"directory"');
      // 9. The verified root itself is listable, and its listing is relative
      // to that root. Grandchildren, sibling prefixes and foreign subjects in
      // the same metadata are not emitted.
      const rootList = await nextTurn({
        tool: 'list_workspace_directory', args: {},
      });
      expect(rootList).toContain('"directory":"."');
      expect(rootList).toContain('"name":"notes","type":"directory"');
      expect(rootList).toContain('"name":"plan.md","type":"file"');
      expect(rootList).not.toContain('outside.md');
      expect(rootList).not.toContain('elsewhere.example');
      expect(reads).toEqual([
        `${scope.podIri}work/notes/plan.md`,
        `${scope.podIri}notes/plan.md`,
        `${scope.podIri}work/`,
        `${scope.podIri}`,
      ]);
      expect(reads.length).toBe(beforeListRefusals + 2);
    } finally {
      try {
        await opened.host.close();
      } finally {
        db.close();
      }
    }
  }, 180_000);
});

describe('scheduled durable workspace read', () => {
  it('binds a scheduled occurrence to its accepted Run and reads only inside its workspace', async () => {
    const scope: RunProjectionScope = {
      webId: WEB_ID, podIri: 'https://pod.example/alice/', deviceId: DEVICE_ID,
    };
    const thread = 'chat/default/index.ttl#thread_scheduled';
    const absoluteThread = `${scope.podIri}.data/${thread}`;
    const taskId = 'index.ttl#task_scheduled_read';
    const scheduledFor = Math.floor(Date.now() / 1000) - 5;
    const root = await scratch();
    const db = getSqliteRuntime().openDatabase(path.join(root, 'dispatch.sqlite'));
    const outbox = new RunProjectionOutbox(db, scope);
    const runs = new LocalRunDispatchStore(db, scope);
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    const model = faux.getModel();
    const reads: string[] = [];
    const opened = await PiDurableHarnessHost.open({
      storageDir: path.join(root, 'harness'), models, registry: createRegistry(),
      tools: [createLocalWorkspaceReadTool({
        scope,
        binding: {
          listCandidates: id => runs.approvalCandidates(id),
          acceptedRun(runId) {
            const accepted = runs.findProjection(runId, scope);
            return accepted && {
              receipt: accepted.receipt,
              workspace: accepted.seed.workspace,
              runner: accepted.seed.runner,
              submission: runs.confirmedSubmission(accepted.receipt),
            };
          },
        },
        async authorize() {
          return {
            root: scope.podIri,
            fetch: async input => {
              reads.push(String(input));
              return new Response('# Scheduled plan\n', { headers: { 'content-type': 'text/markdown' } });
            },
          };
        },
      })],
      localRunDevice: () => ({
        dispatch: runs, outbox, syncNextProjection: async () => false,
        configureConversation: conversation =>
          conversation.configure({ model: { provider: model.provider, modelId: model.id } }, BACKGROUND_CONTEXT),
      }),
    }, BACKGROUND_CONTEXT);
    try {
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall('read_workspace_file', { path: 'notes/plan.md' }), { stopReason: 'toolUse' }),
        fauxAssistantMessage('scheduled turn complete'),
      ]);
      const receipt = await acceptScheduledLocalRun({
        reference: {
          kind: 'scheduled-task', taskId, targetDeviceId: scope.deviceId,
          schedule: 'interval', scheduledFor,
        },
        scope,
        receipt: async (requestId, receiptScope) =>
          opened.localRuns!.scheduledReceiptForScope(requestId, receiptScope),
        loadTask: async () => ({
          id: taskId, prompt: 'scheduled workspace read', thread,
          workspace: scope.podIri, runner: 'pi:pi',
          status: 'active', triggerKind: 'interval', nextRunAt: scheduledFor,
          createdAt: scheduledFor, updatedAt: scheduledFor,
        }),
        accept: async (request, acceptScope) => opened.localRuns!.accept(request, acceptScope),
      });
      expect(receipt.requestId).toBe(scheduledLocalRunIdentity({
        kind: 'scheduled-task', taskId, targetDeviceId: scope.deviceId,
        schedule: 'interval', scheduledFor,
      }).requestId);
      expect(receipt.projection).toMatchObject({ thread: absoluteThread, workspace: scope.podIri, runner: 'pi:pi' });

      // The scheduled occurrence ran through the same writer and the same
      // registered tool: one accepted Run, one Pod read inside its workspace.
      await waitFor(() => runs.confirmedSubmission(receipt) !== undefined);
      const native = runs.confirmedSubmission(receipt)!;
      const [input, answer] = await Promise.resolve().then(() =>
        opened.host.readLocalTurn({ ...native, requestId: receipt.requestId }, AbortSignal.timeout(30_000)));
      expect(JSON.stringify(input)).toContain('scheduled workspace read');
      expect(JSON.stringify(answer)).toContain('scheduled turn complete');
      const conversation = await opened.host.conversation(native.conversationId as Conversation['id']);
      expect(await lastToolResult(conversation)).toContain('# Scheduled plan');
      expect(reads).toEqual([`${scope.podIri}notes/plan.md`]);
      // Replaying the same occurrence returns its accepted receipt and reads nothing more.
      const replay = await acceptScheduledLocalRun({
        reference: {
          kind: 'scheduled-task', taskId, targetDeviceId: scope.deviceId,
          schedule: 'interval', scheduledFor,
        },
        scope,
        receipt: async (requestId, receiptScope) =>
          opened.localRuns!.scheduledReceiptForScope(requestId, receiptScope),
        loadTask: async () => { throw new Error('Replay must not reload the task'); },
        accept: async () => { throw new Error('Replay must not accept again'); },
      });
      expect(replay).toEqual(receipt);
      expect(reads).toEqual([`${scope.podIri}notes/plan.md`]);
    } finally {
      try {
        await opened.host.close();
      } finally {
        db.close();
      }
    }
  }, 180_000);
});

/** A mutable loopback Pod with real conditional-PUT semantics and strong ETags. */
async function writablePodFixture(): Promise<{
  root: string;
  writes: { url: string; method: string; ifMatch: string | null; ifNoneMatch: string | null; body: string }[];
  files: Map<string, { text: string; etag: string }>;
  close(): Promise<void>;
}> {
  const writes: { url: string; method: string; ifMatch: string | null; ifNoneMatch: string | null; body: string }[] = [];
  const files = new Map<string, { text: string; etag: string }>();
  // ETags never repeat: a fresh generation is issued even when the bytes are
  // restored, so ABA cannot pass an If-Match check.
  let generation = 0;
  const server: Server = createServer((request, response) => {
    const address = server.address() as { port: number };
    const url = `http://127.0.0.1:${address.port}${request.url ?? ''}`;
    const chunks: Buffer[] = [];
    request.on('data', chunk => chunks.push(Buffer.from(chunk)));
    request.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const ifMatch = request.headers['if-match'] as string | undefined ?? null;
      const ifNoneMatch = request.headers['if-none-match'] as string | undefined ?? null;
      if (request.method === 'PUT') {
        writes.push({ url, method: 'PUT', ifMatch, ifNoneMatch, body });
        const current = files.get(url);
        // Every write must be conditional: an unconditional one is a bug.
        if (ifNoneMatch !== '*' && ifMatch === null) {
          response.writeHead(428);
          response.end('conditional required');
          return;
        }
        if (ifNoneMatch === '*' && current) {
          response.writeHead(412);
          response.end('exists');
          return;
        }
        if (ifMatch !== null && (!current || current.etag !== ifMatch)) {
          response.writeHead(412);
          response.end('stale');
          return;
        }
        generation += 1;
        const etag = `"v${generation}"`;
        files.set(url, { text: body, etag });
        response.writeHead(current ? 205 : 201, { etag });
        response.end();
        return;
      }
      if (request.method === 'GET') {
        const current = files.get(url);
        if (!current) {
          response.writeHead(404, { 'content-type': 'text/plain' });
          response.end('not found');
          return;
        }
        response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', etag: current.etag });
        response.end(current.text);
        return;
      }
      response.writeHead(405);
      response.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing loopback Pod address');
  return {
    root: `http://127.0.0.1:${address.port}/alice/`,
    writes,
    files,
    async close() {
      server.closeAllConnections?.();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

describe('installed durable workspace write', () => {
  it('writes only after approval, conditionally, and refuses denial, conflict, invalid and reserved destinations', async () => {
    const storageRoot = await scratch();
    const gateway = await gatewayFixture();
    const pod = await writablePodFixture();
    const scope: RunProjectionScope = { webId: WEB_ID, podIri: pod.root, deviceId: DEVICE_ID };
    const thread = threadFor(scope.podIri, 'workspace_write');
    const workspace = `${scope.podIri}work/`;
    const privateBody = 'PRIVATE-BODY-do-not-publish';
    /** Approval projections this device asked the Pod to publish. */
    const published: { approvalId: string; target: string; action: string; description: string }[] = [];
    const decisions = new Map<string, 'approved' | 'rejected'>();
    const receipts: string[] = [];
    pod.files.set(`${workspace}notes/plan.md`, { text: '# Plan\n\noriginal\n', etag: '"base-1"' });
    const opened = await openLocalPiDevice({
      storageRoot, scope,
      podAccess: {
        async getPodFetch(owner: string) {
          expect(owner).toBe(scope.webId);
          return async (input, init) => fetch(String(input), init);
        },
      },
      pod: {
        createRunApprovalSource() {
          return {
            async publishPending(approval) {
              if (!published.some(entry => entry.approvalId === approval.approvalId)) {
                published.push({
                  approvalId: approval.approvalId, target: approval.target,
                  action: approval.action, description: approval.description,
                });
              }
            },
            feed: {
              // The exact attempt is passed in, so a decision never crosses attempts.
              async listDecided(attemptId) {
                return [...decisions].map(([approvalId, outcome]) => ({
                  approvalId, attemptId, decision: { outcome },
                }));
              },
            },
            receipts: {
              async writeDeliveryReceipt(receipt) { receipts.push(`${receipt.approvalId}:${receipt.status}`); },
            },
          };
        },
        async isProjectedRunCancellationRequested() { return false; },
        async syncNextLocalRunProjection() { return false; },
      },
      async resolvePodContext() { return podContext(scope.webId, scope.podIri); },
      gateway: {
        canonicalBaseUrl: gateway.baseUrl, runtimeBaseUrl: gateway.baseUrl,
        modelIds: ['fixture-model'], defaultModelId: 'fixture-model',
        async resolveInvocation() { return { baseUrl: gateway.baseUrl, apiKey: 'fixture-invocation' }; },
      },
    }, () => import('../../src/api/runs/PiDurableDeviceModule'));
    let tools = 0;
    let answers = 0;
    try {
      const device = opened!.device;
      gateway.script({ path: 'notes/new.md', content: privateBody }, 'write_workspace_file');
      const chatStart = createLocalPiChatStart(async () => ({
        workspace, runner: 'pi:pi', scope, open: async () => device,
      }));
      const chatThread = await chatStart({
        workspace, execution_device_id: scope.deviceId,
        input: { request_id: 'workspace-write-happy', content: [{ type: 'input_text', text: 'write the file' }] },
      }, {} as StoreContext, {
        makeThreadId: () => 'chat/default/index.ttl#thread_workspace_write',
        readItem: async () => { throw new Error('This turn imports no history'); },
      });
      const conversation = (await device.readThread(thread, scope))!.conversation!;

      const startTurn = (clientRequestId: string, args: object) => {
        gateway.script(args, 'write_workspace_file');
        return device.submitThreadTurn(
          { thread, clientRequestId, body: `attempt ${clientRequestId}` },
          scope, AbortSignal.timeout(30_000),
        ).catch(() => undefined);
      };
      const awaitApproval = async () => {
        const before = published.length;
        await waitFor(async () => {
          await device.reconcileApprovals();
          return published.length > before;
        });
        return published.at(-1)!;
      };
      const decide = async (approvalId: string, outcome: 'approved' | 'rejected') => {
        decisions.set(approvalId, outcome);
        await device.reconcileApprovals();
        tools += 1;
        answers += 1;
        await settle(conversation, tools, answers);
      };
      const putWrites = () => pod.writes.filter(write => write.method === 'PUT');

      const createTurn = startTurn('create', { path: 'notes/new.md', content: privateBody });
      const createApproval = await awaitApproval();
      // The write tool is actually advertised to the model, and nothing has
      // been written while the call waits for its owner.
      expect(gateway.requests[0]!.tools).toEqual(expect.arrayContaining([
        'read_workspace_file', 'list_workspace_directory', 'write_workspace_file', 'request_approval',
      ]));
      expect(gateway.requests[0]!.tools).not.toContain('bash');
      expect(createApproval.target).toBe(`${workspace}notes/new.md`);
      expect(createApproval.action).toBe('http://www.w3.org/ns/odrl/2/write');
      expect(createApproval.description).toContain('Create');
      expect(createApproval.description).toContain('notes/new.md');
      // The approval the Pod receives names the destination and the operation,
      // never the file bytes: the body stays in native local tool state.
      expect(JSON.stringify(published)).not.toContain(privateBody);
      expect(JSON.stringify(createApproval)).not.toContain(privateBody);
      expect(putWrites()).toHaveLength(0);

      await decide(createApproval.approvalId, 'approved');
      await createTurn;
      const created = await lastToolResult(conversation);
      expect(created).toContain('Created notes/new.md');
      expect(created).not.toContain(privateBody);
      expect(putWrites()).toHaveLength(1);
      expect(putWrites()[0]).toMatchObject({ ifNoneMatch: '*', ifMatch: null, body: privateBody });
      expect(pod.files.get(`${workspace}notes/new.md`)!.text).toBe(privateBody);
      expect(receipts.every(receipt => receipt.endsWith(':delivered') || receipt.endsWith(':duplicate'))).toBe(true);

      // Replace: the baseline strong ETag is observed before approval, and the
      // one approved PUT carries it as If-Match.
      const replaceTurn = startTurn('replace', { path: 'notes/plan.md', content: 'replacement body\n' });
      const replaceApproval = await awaitApproval();
      expect(replaceApproval.description).toContain('Replace');
      expect(putWrites()).toHaveLength(1);
      await decide(replaceApproval.approvalId, 'approved');
      await replaceTurn;
      expect(await lastToolResult(conversation)).toContain('Replaced notes/plan.md');
      expect(putWrites()).toHaveLength(2);
      expect(putWrites()[1]).toMatchObject({ ifMatch: '"base-1"', ifNoneMatch: null, body: 'replacement body\n' });
      expect(pod.files.get(`${workspace}notes/plan.md`)!.text).toBe('replacement body\n');

      // A conflicting caller write while the call waits is not clobbered: the
      // conditional PUT fails cleanly and the caller's bytes stay.
      const conflictingTurn = startTurn('conflict', { path: 'notes/plan.md', content: 'model body\n' });
      const conflictApproval = await awaitApproval();
      const caller = await fetch(`${workspace}notes/plan.md`, {
        method: 'PUT', headers: { 'if-match': pod.files.get(`${workspace}notes/plan.md`)!.etag }, body: 'caller body\n',
      });
      expect(caller.status).toBe(205);
      await decide(conflictApproval.approvalId, 'approved');
      await conflictingTurn;
      expect(await lastToolResult(conversation)).toContain('changed since it was approved');
      expect(pod.files.get(`${workspace}notes/plan.md`)!.text).toBe('caller body\n');

      // Denial makes zero writes.
      const beforeDenial = putWrites().length;
      const deniedTurn = startTurn('denied', { path: 'notes/denied.md', content: 'denied body' });
      const deniedApproval = await awaitApproval();
      await decide(deniedApproval.approvalId, 'rejected');
      await deniedTurn;
      expect(await lastToolResult(conversation)).toContain('did not approve');
      expect(putWrites()).toHaveLength(beforeDenial);
      expect(pod.files.has(`${workspace}notes/denied.md`)).toBe(false);

      // Invalid and reserved destinations are refused before any Pod request.
      const beforeInvalid = pod.writes.length;
      for (const [id, path] of [
        ['write-absolute', '/etc/passwd'],
        ['write-parent', '../outside.md'],
        ['write-url', 'https://elsewhere.example/x.md'],
        ['write-encoded', 'notes/%2e%2e/x.md'],
        ['write-acl', 'notes/secret.acl'],
        ['write-acr', 'notes/secret.acr'],
        ['write-meta', 'notes/secret.meta'],
        ['write-system', '.data/chat/x.md'],
      ] as const) {
        const turn = startTurn(id, { path, content: 'nope' });
        await turn;
        tools += 1;
        answers += 1;
        await settle(conversation, tools, answers);
        expect(await lastToolResult(conversation))
          .toMatch(/workspace-relative path|leaves the Run workspace|not a canonical workspace path|reserved Pod control/u);
      }
      expect(pod.writes).toHaveLength(beforeInvalid);
    } finally {
      await opened?.close();
      await gateway.close();
      await pod.close();
    }
  }, 180_000);
});

describe('durable workspace write recovery', () => {
  it('confirms proven bytes, retries only when the owner asks, and never writes on denial', async () => {
    const scope: RunProjectionScope = {
      webId: WEB_ID, podIri: 'https://pod.example/alice/', deviceId: DEVICE_ID,
    };
    const thread = threadFor(scope.podIri, 'write_recovery');
    const root = await scratch();
    const db = getSqliteRuntime().openDatabase(path.join(root, 'dispatch.sqlite'));
    const outbox = new RunProjectionOutbox(db, scope);
    const runs = new LocalRunDispatchStore(db, scope);
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    const model = faux.getModel();
    const files = new Map<string, string>();
    const puts: { url: string; ifMatch: string | null; ifNoneMatch: string | null; body: string }[] = [];
    let losePutReceipt = false;
    let deleteAfterPut = false;
    let generation = 0;
    let accepted: LocalRunDispatchReceipt;
    const opened = await PiDurableHarnessHost.open({
      storageDir: path.join(root, 'harness'), models, registry: createRegistry(),
      tools: [createLocalWorkspaceWriteTool({
        scope,
        binding: {
          listCandidates: id => runs.approvalCandidates(id),
          acceptedRun(runId) {
            const found = runs.findProjection(runId, scope);
            return found && {
              receipt: found.receipt,
              workspace: found.seed.workspace,
              runner: found.seed.runner,
              submission: runs.confirmedSubmission(found.receipt),
            };
          },
        },
        async authorize() {
          return {
            root: scope.podIri,
            fetch: async (input, init) => {
              const url = String(input);
              if (init?.method === 'PUT') {
                const headers = new Headers(init.headers);
                const ifMatch = headers.get('if-match');
                const ifNoneMatch = headers.get('if-none-match');
                const body = new TextDecoder().decode(init.body as Uint8Array);
                puts.push({ url, ifMatch, ifNoneMatch, body });
                // Every write must be conditional; an unconditional one is a bug.
                if (!ifNoneMatch && !ifMatch) return new Response(null, { status: 428 });
                if (ifNoneMatch === '*' && files.has(url)) return new Response(null, { status: 412 });
                if (ifMatch && files.has(url) && ifMatch !== `"g${generation}"`) {
                  return new Response(null, { status: 412 });
                }
                generation += 1;
                files.set(url, body);
                if (losePutReceipt) {
                  losePutReceipt = false;
                  if (deleteAfterPut) {
                    deleteAfterPut = false;
                    files.delete(url);
                  }
                  throw new TypeError('Network connection lost after the Pod committed the write');
                }
                return new Response(null, { status: 201, headers: { etag: `"g${generation}"` } });
              }
              const stored = files.get(url);
              if (stored === undefined) return new Response(null, { status: 404 });
              return new Response(stored, {
                headers: { 'content-type': 'text/plain', etag: `"g${generation}"` },
              });
            },
          };
        },
      })],
      localRunDevice: () => ({
        dispatch: runs, outbox, syncNextProjection: async () => false,
        configureConversation: conversation =>
          conversation.configure({ model: { provider: model.provider, modelId: model.id } }, BACKGROUND_CONTEXT),
      }),
    }, BACKGROUND_CONTEXT);
    try {
      let conversation: Conversation | undefined;
      let turn = 0;
      const binding = () => {
        const submission = runs.confirmedSubmission(accepted)!;
        return {
          runId: accepted.runId, requestId: accepted.requestId, attemptId: accepted.attemptId,
          conversationId: submission.conversationId, submissionId: submission.submissionId,
        };
      };
      const startTurn = async (args: Record<string, string>) => {
        turn += 1;
        faux.setResponses([
          fauxAssistantMessage(fauxToolCall('write_workspace_file', args), { stopReason: 'toolUse' }),
          fauxAssistantMessage('write turn complete'),
        ]);
        accepted = opened.localRuns!.accept({
          requestId: `workspace-write-${turn}`,
          runId: `task/workspace/2026/11/26/runs.ttl#run_write_${turn}`,
          targetDeviceId: scope.deviceId,
          body: `fixture prompt ${turn}`,
          projection: { thread, workspace: scope.podIri, runner: 'pi:pi', createdAt: 1 },
        }, scope);
        await waitFor(() => runs.confirmedSubmission(accepted) !== undefined);
        conversation ??= await opened.host.conversationForLocalThread(runs.localConversationBinding(accepted));
        return conversation;
      };
      /** Wait for this Run's approval gate, then deliver one decision to it. */
      const decide = async (outcome: 'approved' | 'rejected') => {
        let gate: { approvalId: string } | undefined;
        await waitFor(async () => {
          gate = (await opened.host.pendingRunApprovals(binding()))[0];
          return gate !== undefined;
        });
        return opened.host.deliverApproval({
          conversationId: binding().conversationId as Conversation['id'],
          approvalId: gate!.approvalId,
          attemptId: binding().attemptId,
          decision: { outcome },
        });
      };
      const liveRecovery = async () => {
        let live: readonly { reference: string }[] = [];
        await waitFor(async () => {
          live = await opened.host.pendingRunToolRecoveries(binding());
          return live.length > 0;
        });
        return live[0]!.reference;
      };
      const toolResults = async () => (await entryKinds(conversation!))
        .filter(entry => entry.kind === 'pi.tool-result').length;

      // The Pod commits before the response is lost. Readback proves the exact bytes.
      const body = 'recovered body';
      losePutReceipt = true;
      const first = await startTurn({ path: 'notes/lost.md', content: body });
      expect(await decide('approved')).toEqual({ status: 'delivered' });
      await first;
      await settle(conversation!, 1, 1);
      const recovered = await lastToolResult(conversation!);
      expect(recovered).toContain('verified by read-back');
      // The body never enters the model transcript or the result details.
      expect(recovered).not.toContain(body);
      expect(puts).toHaveLength(1);
      expect(puts[0]).toMatchObject({ ifNoneMatch: '*', ifMatch: null, body });
      expect(await opened.host.pendingRunToolRecoveries(binding())).toEqual([]);

      // A create that applied and was then deleted proves nothing: the call
      //    stays parked, and only an explicit retry sends `If-None-Match: *`.
      losePutReceipt = true;
      deleteAfterPut = true;
      const second = await startTurn({ path: 'notes/aba.md', content: 'aba body' });
      expect(await decide('approved')).toEqual({ status: 'delivered' });
      const abaReference = await liveRecovery();
      expect(files.has(`${scope.podIri}notes/aba.md`)).toBe(false);
      expect(await toolResults()).toBe(1);
      const stillParked = await opened.host.pendingRunToolRecoveries(binding());
      expect(stillParked.map(entry => entry.reference)).toContain(abaReference);
      expect(puts).toHaveLength(2);
      expect(await opened.host.decideRunToolRecovery({
        binding: binding(), reference: abaReference, decision: { action: 'retry' },
      })).toBe('delivered');
      await second;
      await settle(conversation!, 2, 2);
      expect(puts).toHaveLength(3);
      expect(puts[2]).toMatchObject({ ifNoneMatch: '*', ifMatch: null, body: 'aba body' });
      expect(files.get(`${scope.podIri}notes/aba.md`)).toBe('aba body');

      // A denial stops before the mutation intent: zero writes.
      const denied = await startTurn({ path: 'notes/denied.md', content: 'denied' });
      expect(await decide('rejected')).toEqual({ status: 'delivered' });
      await denied;
      await settle(conversation!, 3, 3);
      expect(await lastToolResult(conversation!)).toContain('did not approve');
      expect(puts).toHaveLength(3);
      expect(files.has(`${scope.podIri}notes/denied.md`)).toBe(false);
    } finally {
      try {
        await opened.host.close();
      } finally {
        db.close();
      }
    }
  }, 180_000);
});

describe('durable workspace edit', () => {
  it('replaces one unique literal block after approval and refuses missing, ambiguous and no-op edits before approval', async () => {
    const scope: RunProjectionScope = {
      webId: WEB_ID, podIri: 'https://pod.example/alice/', deviceId: DEVICE_ID,
    };
    const thread = threadFor(scope.podIri, 'edit');
    const root = await scratch();
    const db = getSqliteRuntime().openDatabase(path.join(root, 'dispatch.sqlite'));
    const outbox = new RunProjectionOutbox(db, scope);
    const runs = new LocalRunDispatchStore(db, scope);
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    const model = faux.getModel();
    const files = new Map<string, { text: string; etag: string }>();
    const puts: { url: string; ifMatch: string | null; ifNoneMatch: string | null; body: string }[] = [];
    let generation = 0;
    let accepted: LocalRunDispatchReceipt;
    const target = `${scope.podIri}notes/plan.md`;
    files.set(target, { text: 'alpha\nbeta\ngamma\n', etag: '"base-1"' });

    const opened = await PiDurableHarnessHost.open({
      storageDir: path.join(root, 'harness'), models, registry: createRegistry(),
      tools: [createLocalWorkspaceEditTool({
        scope,
        binding: {
          listCandidates: id => runs.approvalCandidates(id),
          acceptedRun(runId) {
            const found = runs.findProjection(runId, scope);
            return found && {
              receipt: found.receipt,
              workspace: found.seed.workspace,
              runner: found.seed.runner,
              submission: runs.confirmedSubmission(found.receipt),
            };
          },
        },
        async authorize() {
          return {
            root: scope.podIri,
            fetch: async (input, init) => {
              const url = String(input);
              if (init?.method === 'PUT') {
                const headers = new Headers(init.headers);
                const ifMatch = headers.get('if-match');
                const ifNoneMatch = headers.get('if-none-match');
                const body = new TextDecoder().decode(init.body as Uint8Array);
                puts.push({ url, ifMatch, ifNoneMatch, body });
                const current = files.get(url);
                if (!ifNoneMatch && !ifMatch) return new Response(null, { status: 428 });
                if (ifNoneMatch === '*' && current) return new Response(null, { status: 412 });
                if (ifMatch && (!current || current.etag !== ifMatch)) return new Response(null, { status: 412 });
                generation += 1;
                files.set(url, { text: body, etag: `"g${generation}"` });
                return new Response(null, { status: 205, headers: { etag: `"g${generation}"` } });
              }
              const stored = files.get(url);
              if (!stored) return new Response(null, { status: 404 });
              return new Response(stored.text, {
                headers: { 'content-type': 'text/markdown; charset=utf-8', etag: stored.etag },
              });
            },
          };
        },
      })],
      localRunDevice: () => ({
        dispatch: runs, outbox, syncNextProjection: async () => false,
        configureConversation: conversation =>
          conversation.configure({ model: { provider: model.provider, modelId: model.id } }, BACKGROUND_CONTEXT),
      }),
    }, BACKGROUND_CONTEXT);
    try {
      let conversation: Conversation | undefined;
      let turn = 0;
      const binding = () => {
        const submission = runs.confirmedSubmission(accepted)!;
        return {
          runId: accepted.runId, requestId: accepted.requestId, attemptId: accepted.attemptId,
          conversationId: submission.conversationId, submissionId: submission.submissionId,
        };
      };
      const startTurn = async (args: Record<string, string>) => {
        turn += 1;
        faux.setResponses([
          fauxAssistantMessage(fauxToolCall('edit_workspace_file', args), { stopReason: 'toolUse' }),
          fauxAssistantMessage('edit turn complete'),
        ]);
        accepted = opened.localRuns!.accept({
          requestId: `workspace-edit-${turn}`,
          runId: `task/workspace/2026/11/26/runs.ttl#run_edit_${turn}`,
          targetDeviceId: scope.deviceId,
          body: `fixture prompt ${turn}`,
          projection: { thread, workspace: scope.podIri, runner: 'pi:pi', createdAt: 1 },
        }, scope);
        await waitFor(() => runs.confirmedSubmission(accepted) !== undefined);
        conversation ??= await opened.host.conversationForLocalThread(runs.localConversationBinding(accepted));
        return conversation;
      };
      const pendingGate = async () => {
        let gate: { approvalId: string; target: string; action: string; description: string } | undefined;
        await waitFor(async () => {
          gate = (await opened.host.pendingRunApprovals(binding()))[0];
          return gate !== undefined;
        });
        return gate!;
      };
      const decide = async (outcome: 'approved' | 'rejected') => {
        const gate = await pendingGate();
        return opened.host.deliverApproval({
          conversationId: binding().conversationId as Conversation['id'],
          approvalId: gate.approvalId,
          attemptId: binding().attemptId,
          decision: { outcome },
        });
      };
      const settleTurn = async (count: number) => {
        await settle(conversation!, count, count);
        return lastToolResult(conversation!);
      };
      const expectNoApprovalAndNoPut = async (putCount: number) => {
        expect(await opened.host.pendingRunApprovals(binding())).toEqual([]);
        expect(puts).toHaveLength(putCount);
      };

      // Success: one unique literal block, an empty replacement is allowed to
      // delete it, and the one PUT carries the observed strong ETag.
      const edit = await startTurn({
        path: 'notes/plan.md', oldText: 'beta\n', newText: 'PRIVATE-EDIT-REPLACEMENT',
      });
      const editGate = await pendingGate();
      // The owner sees the destination and operation only: never the old or new
      // text, and no digest or Run identity.
      expect(editGate.target).toBe(target);
      expect(editGate.action).toBe('http://www.w3.org/ns/odrl/2/write');
      expect(editGate.description).toContain('Edit');
      expect(editGate.description).toContain('notes/plan.md');
      expect(JSON.stringify(editGate)).not.toContain('beta');
      expect(JSON.stringify(editGate)).not.toContain('PRIVATE-EDIT-REPLACEMENT');
      expect(puts).toHaveLength(0);
      expect(await decide('approved')).toEqual({ status: 'delivered' });
      await edit;
      const edited = await settleTurn(1);
      expect(edited).toContain('Edited notes/plan.md');
      expect(edited).toContain('conditional write applied');
      expect(edited).not.toContain('PRIVATE-EDIT-REPLACEMENT');
      expect(puts).toHaveLength(1);
      expect(puts[0]).toMatchObject({
        url: target, ifMatch: '"base-1"', ifNoneMatch: null, body: 'alpha\nPRIVATE-EDIT-REPLACEMENTgamma\n',
      });
      expect(files.get(target)!.text).toBe('alpha\nPRIVATE-EDIT-REPLACEMENTgamma\n');

      // An empty newText deletes the matched block.
      const beforeDelete = `"g${generation}"`;
      files.set(target, { text: 'alpha\nbeta\ngamma\n', etag: beforeDelete });
      const deleteTurn = await startTurn({ path: 'notes/plan.md', oldText: 'beta\n', newText: '' });
      expect(await decide('approved')).toEqual({ status: 'delivered' });
      await deleteTurn;
      expect(await settleTurn(2)).toContain('Edited notes/plan.md');
      expect(puts).toHaveLength(2);
      expect(puts[1]).toMatchObject({ ifMatch: beforeDelete, body: 'alpha\ngamma\n' });
      expect(files.get(target)!.text).toBe('alpha\ngamma\n');

      // A rejection performs no write and leaves the file untouched.
      const denied = await startTurn({ path: 'notes/plan.md', oldText: 'alpha', newText: 'ALPHA' });
      expect(await decide('rejected')).toEqual({ status: 'delivered' });
      await denied;
      expect(await settleTurn(3)).toContain('did not approve');
      await expectNoApprovalAndNoPut(2);
      expect(files.get(target)!.text).toBe('alpha\ngamma\n');

      // Absent, ambiguous (including overlapping occurrences) and no-op edits
      // are refused before the owner is asked and before any Pod mutation.
      const refusals: [string, string, string, string][] = [
        ['no-match', 'alpha\ngamma\n', 'missing', 'x'],
        ['ambiguous', 'alpha\ngamma\n', 'a', 'b'],
        // "aa" occurs at two overlapping offsets in "aaa".
        ['overlapping', 'aaa', 'aa', 'b'],
        ['noop', 'alpha\ngamma\n', 'alpha', 'alpha'],
      ];
      let toolResults = 3;
      for (const [id, text, oldText, newText] of refusals) {
        files.set(target, { text, etag: `"g${generation}"` });
        const refused = await startTurn({ path: 'notes/plan.md', oldText, newText });
        await refused;
        toolResults += 1;
        const result = await settleTurn(toolResults);
        if (id === 'no-match') expect(result).toContain('was not found in the workspace file');
        if (id === 'ambiguous' || id === 'overlapping') {
          expect(result).toContain('matches more than one location');
        }
        if (id === 'noop') expect(result).toContain('does not change the file');
        await expectNoApprovalAndNoPut(2);
      }
      // An edit never creates, and a missing file is refused without approval.
      const absent = await startTurn({ path: 'notes/missing.md', oldText: 'a', newText: 'b' });
      await absent;
      expect(await settleTurn(toolResults + 1)).toContain('does not exist');
      await expectNoApprovalAndNoPut(2);
      expect(files.has(`${scope.podIri}notes/missing.md`)).toBe(false);
    } finally {
      try {
        await opened.host.close();
      } finally {
        db.close();
      }
    }
  }, 180_000);
});

describe('durable workspace edit recovery', () => {
  it('confirms an applied edit by read-back and parks an unapplied one until the owner retries', async () => {
    const scope: RunProjectionScope = {
      webId: WEB_ID, podIri: 'https://pod.example/alice/', deviceId: DEVICE_ID,
    };
    const thread = threadFor(scope.podIri, 'edit_recovery');
    const root = await scratch();
    const db = getSqliteRuntime().openDatabase(path.join(root, 'dispatch.sqlite'));
    const outbox = new RunProjectionOutbox(db, scope);
    const runs = new LocalRunDispatchStore(db, scope);
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    const model = faux.getModel();
    const files = new Map<string, { text: string; etag: string }>();
    const puts: { url: string; ifMatch: string | null; ifNoneMatch: string | null; body: string }[] = [];
    let generation = 0;
    let losePutReceipt = false;
    let applyPutBeforeLoss = false;
    let accepted: LocalRunDispatchReceipt;
    const target = `${scope.podIri}notes/plan.md`;
    files.set(target, { text: 'alpha\nbeta\n', etag: '"base"' });

    const opened = await PiDurableHarnessHost.open({
      storageDir: path.join(root, 'harness'), models, registry: createRegistry(),
      tools: [createLocalWorkspaceEditTool({
        scope,
        binding: {
          listCandidates: id => runs.approvalCandidates(id),
          acceptedRun(runId) {
            const found = runs.findProjection(runId, scope);
            return found && {
              receipt: found.receipt,
              workspace: found.seed.workspace,
              runner: found.seed.runner,
              submission: runs.confirmedSubmission(found.receipt),
            };
          },
        },
        async authorize() {
          return {
            root: scope.podIri,
            fetch: async (input, init) => {
              const url = String(input);
              if (init?.method === 'PUT') {
                const headers = new Headers(init.headers);
                const ifMatch = headers.get('if-match');
                const ifNoneMatch = headers.get('if-none-match');
                const body = new TextDecoder().decode(init.body as Uint8Array);
                puts.push({ url, ifMatch, ifNoneMatch, body });
                const current = files.get(url);
                if (!ifNoneMatch && !ifMatch) return new Response(null, { status: 428 });
                if (ifMatch && (!current || current.etag !== ifMatch)) return new Response(null, { status: 412 });
                if (losePutReceipt && !applyPutBeforeLoss) {
                  losePutReceipt = false;
                  throw new TypeError('Network connection lost before the Pod committed');
                }
                generation += 1;
                files.set(url, { text: body, etag: `"g${generation}"` });
                if (losePutReceipt) {
                  losePutReceipt = false;
                  throw new TypeError('Network connection lost after the Pod committed');
                }
                return new Response(null, { status: 205, headers: { etag: `"g${generation}"` } });
              }
              const stored = files.get(url);
              if (!stored) return new Response(null, { status: 404 });
              return new Response(stored.text, {
                headers: { 'content-type': 'text/markdown; charset=utf-8', etag: stored.etag },
              });
            },
          };
        },
      })],
      localRunDevice: () => ({
        dispatch: runs, outbox, syncNextProjection: async () => false,
        configureConversation: conversation =>
          conversation.configure({ model: { provider: model.provider, modelId: model.id } }, BACKGROUND_CONTEXT),
      }),
    }, BACKGROUND_CONTEXT);
    try {
      let conversation: Conversation | undefined;
      let turn = 0;
      const binding = () => {
        const submission = runs.confirmedSubmission(accepted)!;
        return {
          runId: accepted.runId, requestId: accepted.requestId, attemptId: accepted.attemptId,
          conversationId: submission.conversationId, submissionId: submission.submissionId,
        };
      };
      const startTurn = async (args: Record<string, string>) => {
        turn += 1;
        faux.setResponses([
          fauxAssistantMessage(fauxToolCall('edit_workspace_file', args), { stopReason: 'toolUse' }),
          fauxAssistantMessage('edit recovery turn complete'),
        ]);
        accepted = opened.localRuns!.accept({
          requestId: `workspace-edit-recovery-${turn}`,
          runId: `task/workspace/2026/11/26/runs.ttl#run_edit_recovery_${turn}`,
          targetDeviceId: scope.deviceId,
          body: `fixture prompt ${turn}`,
          projection: { thread, workspace: scope.podIri, runner: 'pi:pi', createdAt: 1 },
        }, scope);
        await waitFor(() => runs.confirmedSubmission(accepted) !== undefined);
        conversation ??= await opened.host.conversationForLocalThread(runs.localConversationBinding(accepted));
        return conversation;
      };
      const decide = async (outcome: 'approved' | 'rejected') => {
        let gate: { approvalId: string } | undefined;
        await waitFor(async () => {
          gate = (await opened.host.pendingRunApprovals(binding()))[0];
          return gate !== undefined;
        });
        return opened.host.deliverApproval({
          conversationId: binding().conversationId as Conversation['id'],
          approvalId: gate!.approvalId,
          attemptId: binding().attemptId,
          decision: { outcome },
        });
      };
      const liveRecovery = async () => {
        let live: readonly { reference: string }[] = [];
        await waitFor(async () => {
          live = await opened.host.pendingRunToolRecoveries(binding());
          return live.length > 0;
        });
        return live[0]!.reference;
      };
      const toolResults = async () => (await entryKinds(conversation!))
        .filter(entry => entry.kind === 'pi.tool-result').length;

      // The Pod commits the edit before the response is lost; readback proves
      // the exact intended full bytes, so no second PUT is sent.
      losePutReceipt = true;
      applyPutBeforeLoss = true;
      const committed = await startTurn({ path: 'notes/plan.md', oldText: 'alpha', newText: 'omega' });
      expect(await decide('approved')).toEqual({ status: 'delivered' });
      await committed;
      await settle(conversation!, 1, 1);
      const confirmed = await lastToolResult(conversation!);
      expect(confirmed).toContain('Edited notes/plan.md');
      expect(confirmed).toContain('verified by read-back');
      expect(puts).toHaveLength(1);
      expect(puts[0]).toMatchObject({ ifMatch: '"base"', body: 'omega\nbeta\n' });
      expect(files.get(target)!.text).toBe('omega\nbeta\n');
      expect(await opened.host.pendingRunToolRecoveries(binding())).toEqual([]);

      // The edit was never applied and the response is lost: the baseline is
      // intact, so the call parks until the owner explicitly retries. The retry
      // sends one more conditional PUT against that same baseline, once.
      const baseline = `"g${generation}"`;
      losePutReceipt = true;
      applyPutBeforeLoss = false;
      const uncertain = await startTurn({ path: 'notes/plan.md', oldText: 'beta', newText: 'gamma' });
      expect(await decide('approved')).toEqual({ status: 'delivered' });
      const reference = await liveRecovery();
      expect(files.get(target)!.text).toBe('omega\nbeta\n');
      expect(await toolResults()).toBe(1);
      const parked = await opened.host.pendingRunToolRecoveries(binding());
      expect(parked.map(entry => entry.reference)).toContain(reference);
      expect(puts).toHaveLength(2);
      expect(await opened.host.decideRunToolRecovery({
        binding: binding(), reference, decision: { action: 'retry' },
      })).toBe('delivered');
      await uncertain;
      await settle(conversation!, 2, 2);
      expect(puts).toHaveLength(3);
      expect(puts[2]).toMatchObject({ ifMatch: baseline, body: 'omega\ngamma\n' });
      expect(files.get(target)!.text).toBe('omega\ngamma\n');
      expect(await lastToolResult(conversation!)).toContain('Edited notes/plan.md');
    } finally {
      try {
        await opened.host.close();
      } finally {
        db.close();
      }
    }
  }, 180_000);
});

describe('workspace write side-effect policy', () => {
  it('keeps the reconciler through the install default instead of parking it as unverifiable', () => {
    // The write tool persists its own mutation intent, so the generic recovery
    // default must never replace its policy with the unverifiable one.
    const raw = {
      name: 'write_workspace_file', description: 'Verify the recorded workspace write', parameters: { type: 'object', properties: {} },
      replay: 'safe' as const, async execute() { return { output: [] }; },
    };
    const registered = defineDurableTool(raw, { policy: 'reconcilable', reconcile: 'tool' });
    expect(applyDurableToolDefaults([registered])[0]).toBe(registered);
    // The generic wrapper is applied exactly once, so no nested policy can
    // reinterpret an approved write as an interrupted effect.
    expect(applyDurableToolDefaults([registered, registered])[0]).toBe(applyDurableToolDefaults([registered, registered])[1]);
  });
});
