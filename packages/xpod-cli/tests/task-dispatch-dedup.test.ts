import { expect, test } from 'bun:test';
import type { CliAuthContext, GatewayClientConfig } from '@undefineds.co/xpod-client';
import { executeTaskDispatchCommand } from '../src/commands/task';

const podUrl = 'https://pod.example/owner/';
const document = `${podUrl}.data/task/index.ttl`;
const offer = `${document}#task-old`;
const input = { instruction: 'Review', workKey: 'review_1', executionDeviceId: 'mini-1' };
const authContext = {
  baseUrl: podUrl, webId: 'https://id.example/owner#me', podRoot: podUrl,
  baseIri: podUrl, accessToken: 'fixture-token', credentials: {
    url: podUrl, webId: 'https://id.example/owner#me', podUrl, authType: 'client_credentials',
    secrets: { clientId: 'fixture-client', clientSecret: 'fixture-secret' },
  },
} satisfies CliAuthContext;

function rows(...iris: string[]) {
  return Response.json({ head: { vars: ['offer'] }, results: { bindings: iris.map(value => ({ offer: { value, type: 'uri' } })) } });
}

function fixture(options: { head?: () => Response; before?: () => Response; after?: (sentIri: string) => Response;
  patch?: () => Response; owner?: boolean } = {}) {
  const calls: Array<{ method: string; headers: Headers; url: string; body?: string }> = [];
  let queries = 0;
  let sentIri = '';
  const client: GatewayClientConfig = {
    podUrl, token: 'fixture-token', ...(options.owner !== false && { authContext }),
    fetchImpl: (async (raw: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      calls.push({ method, headers: new Headers(init?.headers), url: String(raw),
        ...(init?.body !== undefined && { body: String(init.body) }) });
      if (method === 'HEAD') return options.head?.() ?? new Response(null, { status: 200, headers: { etag: '"revision-1"' } });
      if (method === 'POST') return queries++ === 0 ? options.before?.() ?? rows() : options.after?.(sentIri) ?? rows(sentIri);
      if (method === 'PATCH') {
        const fragment = /<#(task-[a-f0-9]{12})> a udfs:Task/u.exec(String(init?.body))?.[1];
        if (!fragment) throw new Error('missing generated fixture offer');
        sentIri = `${document}#${fragment}`;
        return options.patch?.() ?? new Response(null, { status: 204 });
      }
      throw new Error(`unexpected request: ${method}`);
    }) as typeof fetch,
  };
  const run = (overrides: Partial<typeof input> = {}) => executeTaskDispatchCommand({ ...input, ...overrides }, {}, async () => client);
  return { calls, run };
}

test('owner keyed dispatch reads exact key and supplies If-Match on only one write before confirming the sent offer', async () => {
  const f = fixture({ patch: () => new Response(null, { status: 205 }) });
  const result = await f.run();
  expect(result).toMatchObject({ submitted: true, workKey: input.workKey });
  expect(String(result.offerIri)).toMatch(/^https:\/\/pod\.example\/owner\/\.data\/task\/index\.ttl#task-[a-f0-9]{12}$/u);
  expect(f.calls.map(call => call.method)).toEqual(['HEAD', 'POST', 'PATCH', 'POST']);
  expect(f.calls[0].url).toBe(document);
  expect(f.calls[2].headers.get('If-Match')).toBe('"revision-1"');
  expect(f.calls[2].headers.get('If-None-Match')).toBeNull();
  for (const query of [f.calls[1], f.calls[3]]) {
    expect(query.url).toBe(`${podUrl}.data/task/-/sparql`);
    expect(query.body).toContain('udfs:workKey "review_1"');
    expect(query.body).not.toContain('mini-1');
    expect(query.body).not.toContain('Review');
  }
});

test('missing Task index is guarded by If-None-Match and confirmed by exact readback', async () => {
  const f = fixture({ head: () => new Response(null, { status: 404 }), patch: () => new Response(null, { status: 201 }) });
  await expect(f.run()).resolves.toMatchObject({ submitted: true, workKey: input.workKey });
  expect(f.calls[2].headers.get('If-None-Match')).toBe('*');
  expect(f.calls[2].headers.get('If-Match')).toBeNull();
  expect(f.calls.map(call => call.method)).toEqual(['HEAD', 'POST', 'PATCH', 'POST']);
});

test('an existing key on any device is a conflict; no instruction is sent', async () => {
  const f = fixture({ before: () => rows(offer) });
  await expect(f.run({ executionDeviceId: 'different-device', instruction: 'Different task' }))
    .rejects.toMatchObject({ code: 'task_dispatch_conflict', data: { offerIri: offer, workKey: input.workKey } });
  expect(f.calls.map(call => call.method)).toEqual(['HEAD', 'POST']);
  expect(f.calls[1].body).not.toContain('Different task');
  expect(f.calls[1].body).not.toContain('different-device');
});

test('multiple matches are reported without choosing one or writing', async () => {
  const other = `${document}#task-other`;
  const f = fixture({ before: () => rows(offer, other) });
  await expect(f.run()).rejects.toMatchObject({ code: 'task_dispatch_conflict', data: { offerIris: [offer, other], workKey: input.workKey } });
  expect(f.calls.every(call => call.method !== 'PATCH')).toBe(true);
});

test('weak or absent ETag and malformed, truncated or failed reads refuse before any write', async () => {
  for (const etag of ['', 'W/"weak"']) {
    const f = fixture({ head: () => new Response(null, { status: 200, headers: etag ? { etag } : {} }) });
    await expect(f.run()).rejects.toThrow();
    expect(f.calls.map(call => call.method)).toEqual(['HEAD']);
  }
  for (const before of [
    () => Response.json({ results: { bindings: [] } }),
    () => Response.json({ head: { vars: ['offer'] }, results: { bindings: [{}] } }),
    () => Response.json({ head: { vars: ['offer'] }, results: { bindings: [{ offer: { type: 'literal', value: offer } }] } }),
    () => new Response(JSON.stringify({ head: { vars: ['offer'] }, results: { bindings: [] } }), { status: 200,
      headers: { 'content-type': 'application/sparql-results+json', 'x-xpod-sparql-truncated': 'true' } }),
    () => new Response(null, { status: 503 }),
  ]) {
    const f = fixture({ before });
    await expect(f.run()).rejects.toThrow();
    expect(f.calls.every(call => call.method !== 'PATCH')).toBe(true);
  }
});

test('conditional write conflict reads the original winner once without repeating the write', async () => {
  const f = fixture({ patch: () => new Response(null, { status: 412 }), after: () => rows(offer) });
  await expect(f.run()).rejects.toMatchObject({ code: 'task_dispatch_conflict', data: { offerIri: offer, workKey: input.workKey } });
  expect(f.calls.map(call => call.method)).toEqual(['HEAD', 'POST', 'PATCH', 'POST']);
});

test('unconfirmed or ambiguous readback never returns successful submission or retries', async () => {
  for (const after of [() => rows(), () => rows(offer), () => rows(offer, `${document}#task-other`), () => new Response(null, { status: 500 })]) {
    const f = fixture({ after });
    await expect(f.run()).rejects.toThrow();
    expect(f.calls.map(call => call.method)).toEqual(['HEAD', 'POST', 'PATCH', 'POST']);
  }
  const f = fixture({ patch: () => { throw new Error('lost receipt'); } });
  await expect(f.run()).rejects.toThrow();
  expect(f.calls.map(call => call.method)).toEqual(['HEAD', 'POST', 'PATCH']);
});

test('signed dispatch and owner without key or explicit device preserve one request and normal receipts', async () => {
  const managed = { taskId: 'task-server', runId: 'run-server', replayed: true };
  const signed = fixture({ owner: false, patch: () => Response.json(managed, { status: 201 }) });
  expect(await signed.run()).toEqual(managed);
  expect(signed.calls.map(call => call.method)).toEqual(['PATCH']);
  for (const overrides of [{ workKey: undefined }, { executionDeviceId: undefined }]) {
    const f = fixture();
    await expect(f.run(overrides)).resolves.toMatchObject({ submitted: true });
    expect(f.calls.map(call => call.method)).toEqual(['PATCH']);
  }
});
