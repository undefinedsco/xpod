import { expect, test } from 'bun:test';
import yargs from 'yargs';
import type { CliAuthContext, GatewayClientConfig } from '@undefineds.co/xpod-client';
import { executeTaskObserveCommand, taskCommand } from '../src/commands/task';

const podUrl = 'https://pod.example/owner/';
const offer = `${podUrl}.data/task/index.ttl#task-offer`;
const child = `${podUrl}.data/task/index.ttl#task-child`;
const run = `${podUrl}.data/task/child/2026/12/27/runs.ttl#run-one`;
const workKey = 'review_1';
const device = 'worker-mini';
const authContext = {
  baseUrl: podUrl, webId: 'https://id.example/owner#me', podRoot: podUrl,
  baseIri: podUrl, accessToken: 'fixture-token', credentials: {
    url: podUrl, webId: 'https://id.example/owner#me', podUrl, authType: 'client_credentials',
    secrets: { clientId: 'fixture-client', clientSecret: 'fixture-secret' },
  },
} satisfies CliAuthContext;

function response(variable: string, ...rows: Record<string, string>[]) {
  return Response.json({ head: { vars: Array.from(new Set([variable, ...rows.flatMap(Object.keys)])) },
    results: { bindings: rows.map(row => Object.fromEntries(Object.entries(row).map(([key, value]) => [key,
      { type: ['offer', 'child', 'run', 'task'].includes(key) ? 'uri' : 'literal', value },
    ]))) } });
}
const offerRow = { offer, status: 'active', key: workKey, device };
const childRow = { child, status: 'active', parent: 'index.ttl#task-offer', device, role: 'worker' };
const projection = JSON.stringify({ version: 3, digest: 'a'.repeat(64), deviceId: device, attemptId: 'attempt-one' });
const runRow = { run, task: child, status: 'running', runner: 'acp:codex', projection };
const found = () => response('offer', { offer });
const offerDetails = () => response('offer', offerRow);
const childDetails = () => response('child', childRow);

function harness(replies: Array<() => Response>, owner = true) {
  const calls: Array<{ method: string; contentType: string | null; url: string; query: string }> = [];
  const client: GatewayClientConfig = {
    podUrl, token: 'fixture-token', ...(owner && { authContext }),
    fetchImpl: (async (raw: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ method: init?.method ?? 'GET', contentType: new Headers(init?.headers).get('content-type'),
        url: String(raw), query: String(init?.body) });
      const next = replies.shift();
      if (!next) throw new Error('unexpected request');
      return next();
    }) as typeof fetch,
  };
  return { calls, observe: (key = workKey) => executeTaskObserveCommand(key, {}, async () => client) };
}

test('active offer without a child is only recorded, and reads no unrelated task data', async () => {
  const f = harness([found, offerDetails, () => response('child')]);
  expect(await f.observe()).toEqual({ workKey, offer: { iri: offer, status: 'active', deviceId: device }, state: 'offer_recorded' });
  expect(f.calls).toHaveLength(3);
  expect(f.calls.every(call => call.method === 'POST' && call.contentType === 'application/sparql-query')).toBe(true);
  expect(f.calls.map(call => call.url)).toEqual(Array(3).fill(`${podUrl}.data/task/-/sparql`));
  expect(f.calls[0].query).toContain('udfs:workKey "review_1"');
  expect(f.calls[2].query).toContain('index.ttl#task-offer');
  expect(f.calls[2].query).toContain(offer);
});

test('child without its original Run remains child_recorded', async () => {
  const f = harness([found, offerDetails, childDetails, () => response('run')]);
  expect(await f.observe()).toMatchObject({ state: 'child_recorded', child: { iri: child, status: 'active', deviceId: device } });
  expect(f.calls).toHaveLength(4);
  expect(f.calls[3].query).toContain(child);
  expect(f.calls[3].url).toBe(`${podUrl}.data/-/sparql`);
});

test('matches the full parent IRI and reports only the accepted attempt status and safe identity', async () => {
  const f = harness([found, offerDetails, () => response('child', { ...childRow, parent: offer }), () => response('run', {
    ...runRow, status: 'waiting_input', notes: 'secret user text', context: 'private login code', authBinding: 'private credential',
  })]);
  const result = await f.observe();
  expect(result).toEqual({ workKey, offer: { iri: offer, status: 'active', deviceId: device },
    child: { iri: child, status: 'active', deviceId: device }, run: { iri: run, status: 'waiting_input', runner: 'acp:codex',
      deviceId: device, attemptId: 'attempt-one', projectionVersion: 3, deliveryState: 'accepted' },
    state: 'waiting_input', nextAction: 'check_owner_inbox' });
  expect(f.calls.every(call => call.method === 'POST' && call.contentType === 'application/sparql-query')).toBe(true);
  expect(f.calls.map(call => call.query).join('\n')).not.toMatch(/description|authBinding|xpodRunApprovalDelivery|udfs:prompt|udfs:instruction/);
});

test('accepted running and terminal Run status are preserved independently of the offer', async () => {
  for (const status of ['running', 'completed', 'failed', 'cancelled', 'queued', 'waiting_runner']) {
    const f = harness([found, offerDetails, childDetails, () => response('run', { ...runRow, status })]);
    expect(await f.observe()).toMatchObject({ state: status, run: { status, deliveryState: 'accepted' }, offer: { status: 'active' } });
  }
});

test('a reported running status without accepted projection does not prove execution', async () => {
  const f = harness([found, offerDetails, childDetails, () => response('run', { run, task: child, runner: 'acp:codex', status: 'running' })]);
  expect(await f.observe()).toMatchObject({ state: 'run_unconfirmed', run: { status: 'running', deliveryState: 'unconfirmed' } });
});

test('ambiguous offers, children, Run rows, foreign or mismatched parent/device relations fail closed', async () => {
  for (const replies of [
    [() => response('offer', { offer }, { offer: `${offer}-other` })],
    [found, offerDetails, () => response('child', childRow, { ...childRow, child: `${child}-other` })],
    [found, offerDetails, () => response('child', childRow, { ...childRow, parent: 'index.ttl#another-parent' })],
    [found, offerDetails, () => response('child', { ...childRow, parent: 'https://foreign.example/.data/task/index.ttl#task-offer' })],
    [found, offerDetails, () => response('child', { ...childRow, device: 'other-device' })],
    [found, offerDetails, childDetails, () => response('run', runRow, { ...runRow, run: `${run}-other` })],
    [found, offerDetails, childDetails, () => response('run', { ...runRow, task: `${child}-other` })],
    [found, offerDetails, childDetails, () => response('run', { ...runRow, projection: projection.replace(device, 'other-device') })],
    [found, offerDetails, childDetails, () => response('run', { ...runRow, projection: 'secret malformed marker' })],
  ]) {
    const f = harness(replies);
    await expect(f.observe()).rejects.toMatchObject({ code: 'task_observe_unconfirmed' });
    expect(f.calls.every(call => call.method === 'POST')).toBe(true);
  }
});

test('missing key, managed actor and failed lookups do not manufacture a status or leak bodies', async () => {
  const missing = harness([() => response('offer')]);
  await expect(missing.observe()).rejects.toMatchObject({ code: 'task_observe_not_found' });
  const invalid = harness([]);
  await expect(invalid.observe('invalid key')).rejects.toMatchObject({ code: 'invalid_argument' });
  expect(invalid.calls).toEqual([]);
  const managed = harness([], false);
  await expect(managed.observe()).rejects.toMatchObject({ code: 'task_observe_forbidden' });
  expect(managed.calls).toEqual([]);
  const denied = harness([() => Response.json({ error: 'private login secret' }, { status: 403 })]);
  try { await denied.observe(); throw new Error('unexpected success'); } catch (error) {
    expect(error).toMatchObject({ code: 'task_observe_unconfirmed' });
    expect(JSON.stringify(error)).not.toContain('private login secret');
    expect(String(error)).not.toContain('private login secret');
  }
});

test('observe command help documents its required key', async () => {
  const help = await new Promise<string>((resolve, reject) => {
    yargs().wrap(null).command(taskCommand).help().exitProcess(false)
      .parse('task observe --help', (error, _argv, output) => error ? reject(error) : resolve(output));
  });
  expect(help).toContain('--work-key');
  expect(help).toContain('--json');
});

test('Run observation rejects noncanonical subjects and subjects outside the owner Pod', async () => {
  for (const invalidRun of [
    child, offer, `${podUrl}.data/other.ttl#run-one`,
    run.replace('/owner/', '/other/'), run.replace('2026/12/27/', ''),
    run.replace('/child/', '/child%2Fother/'), run.replace('/child/', '/child%5Cother/'),
    run.replace('runs.ttl#', 'runs.ttl?query#'), `${run}/step`, `${run}#step`,
  ]) {
    const f = harness([found, offerDetails, childDetails, () => response('run', { ...runRow, run: invalidRun, status: 'completed' })]);
    await expect(f.observe()).rejects.toMatchObject({ code: 'task_observe_unconfirmed' });
    expect(f.calls).toHaveLength(4);
  }
});

test('an accepted Run can use either canonical task or chat storage under the owner Pod', async () => {
  for (const runIri of [run, `${podUrl}.data/chat/thread-one/2026/12/27/runs.ttl#chat-attempt`]) {
    const f = harness([found, offerDetails, childDetails, () => response('run', { ...runRow, run: runIri })]);
    expect(await f.observe()).toMatchObject({ state: 'running', run: { iri: runIri, deliveryState: 'accepted' } });
  }
});

test('observation validates the optional shared projection specification without emitting its contents', async () => {
  for (const specification of [42, null, '', {}, [], false]) {
    const marker = JSON.stringify({ ...JSON.parse(projection), specification });
    const f = harness([found, offerDetails, childDetails, () => response('run', { ...runRow, status: 'completed', projection: marker })]);
    await expect(f.observe()).rejects.toMatchObject({ code: 'task_observe_unconfirmed' });
  }
  const specification = `${podUrl}private/fixture-specification.md`;
  const marker = JSON.stringify({ ...JSON.parse(projection), specification });
  const f = harness([found, offerDetails, childDetails, () => response('run', { ...runRow, projection: marker })]);
  const result = await f.observe();
  expect(result).toMatchObject({ state: 'running', run: { iri: run, deliveryState: 'accepted' } });
  expect(JSON.stringify(result)).not.toContain(specification);
  expect(JSON.stringify(result)).not.toContain('specification');
});
