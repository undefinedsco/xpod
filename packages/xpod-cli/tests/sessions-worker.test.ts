import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { CliAuthContext, StoredCredentials } from '@undefineds.co/xpod-client';
import {
  HostHarnessScannerRegistry,
  executeReadMessagesJob,
  runHostSessionContinueWorkerLoop,
  type ClaimedContinuationJob,
} from '../src/lib/host-sessions';
import { executeSessionsSyncWatch } from '../src/commands/sessions';

let tempHome = '';

beforeEach(async () => {
  tempHome = await mkdtemp(path.join(os.tmpdir(), 'xpod-worker-home-'));
});

afterEach(async () => {
  if (tempHome) await rm(tempHome, { recursive: true, force: true });
});

function makeJob(overrides: Omit<Partial<ClaimedContinuationJob>, 'request'> & { request?: Partial<ClaimedContinuationJob['request']> } = {}): ClaimedContinuationJob {
  const jobId = overrides.jobId ?? 'hscj_job1';
  return {
    jobId,
    ...(overrides.op ? { op: overrides.op } : {}),
    claimToken: overrides.claimToken ?? `claim_${jobId}`,
    ownerWebId: overrides.ownerWebId ?? 'https://pod.example/alice/profile/card#me',
    podUrl: overrides.podUrl ?? 'https://pod.example/alice/',
    targetDeviceId: overrides.targetDeviceId ?? 'dev_worker_1',
    activeWithinSeconds: overrides.activeWithinSeconds ?? 30,
    request: {
      threadId: 'hs_thread1',
      threadIri: 'https://pod.example/alice/.data/chat/c1#hs_thread1',
      chatIri: 'https://pod.example/alice/.data/chat/c1#chat',
      harnessId: 'claude-code',
      harnessName: 'Claude Code',
      nativeSessionId: 'cc-worker-1',
      deviceId: 'dev_worker_1',
      hostId: 'host_1',
      mode: 'resume',
      prompt: 'Continue work',
      ...overrides.request,
    },
  };
}

describe('runHostSessionContinueWorkerLoop', () => {
  it('claims a job, dispatches executeContinuation, posts redacted completion, and supports --once with Solid auth', async () => {
    const calls: Array<{ url: string; method: string; headers: Headers; body: any }> = [];
    const job = makeJob();

    const stats = await runHostSessionContinueWorkerLoop({
      gatewayUrl: 'https://cloud.example',
      deviceId: 'dev_worker_1',
      auth: { type: 'solid', token: 'solid_tok_123', podUrl: 'https://pod.example/alice/' },
      waitSeconds: 5,
      once: true,
      fetchImpl: async (input, init) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({ url, method: init?.method ?? 'GET', headers, body });
        if (url.includes('/device/jobs/next')) {
          return new Response(JSON.stringify({ job }), { status: 200 });
        }
        return new Response(JSON.stringify({ job: { jobId: job.jobId, status: 'completed' } }), { status: 200 });
      },
      runner: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ type: 'result', session_id: 'cc-new', model: 'claude-sonnet-4-5', result: 'Done with Bearer secret_xyz_999' }),
        stderr: '',
        timedOut: false,
      }),
    });

    expect(stats.polls).toBe(1);
    expect(stats.claimed).toBe(1);
    expect(stats.completed).toBe(1);
    expect(stats.busy).toBe(0);
    expect(stats.failed).toBe(0);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toBe('https://cloud.example/api/host-sessions/device/jobs/next?deviceId=dev_worker_1&wait=5');
    expect(calls[0]!.headers.get('authorization')).toBe('Bearer solid_tok_123');
    expect(calls[0]!.headers.get('x-xpod-pod-url')).toBe('https://pod.example/alice/');
    expect(calls[1]!.url).toBe('https://cloud.example/api/host-sessions/device/jobs/hscj_job1/complete');
    expect(calls[1]!.body).toEqual({
      deviceId: 'dev_worker_1',
      claimToken: 'claim_hscj_job1',
      outcome: {
        ok: true,
        replyText: 'Done with Bearer [REDACTED]',
        newNativeSessionId: 'cc-new',
        model: 'claude-sonnet-4-5',
      },
    });
  });

  it('uses XpodNode header auth and forwards session_busy conflicts cleanly', async () => {
    const recentFile = path.join(tempHome, 'busy.jsonl');
    await mkdir(tempHome, { recursive: true });
    await writeFile(recentFile, '{}\n', 'utf8');
    const now = new Date();
    await utimes(recentFile, now, now);

    const authHeaders: string[] = [];
    const postedOutcomes: any[] = [];
    const job = makeJob({
      jobId: 'hscj_busy',
      activeWithinSeconds: 60,
      request: { mode: 'resume', sourcePath: recentFile },
    });

    const stats = await runHostSessionContinueWorkerLoop({
      gatewayUrl: 'https://cloud.example',
      deviceId: 'dev_node_1',
      auth: { type: 'node', nodeToken: 'node_tok_abc' },
      once: true,
      fetchImpl: async (input, init) => {
        const headers = new Headers(init?.headers);
        authHeaders.push(headers.get('authorization') ?? '');
        if (String(input).includes('/device/jobs/next')) {
          return new Response(JSON.stringify({ job }), { status: 200 });
        }
        postedOutcomes.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ job: { jobId: job.jobId, status: 'busy' } }), { status: 200 });
      },
      runner: async () => {
        throw new Error('Runner must not spawn when session is busy');
      },
    });

    expect(stats.claimed).toBe(1);
    expect(stats.busy).toBe(1);
    expect(authHeaders).toEqual(['XpodNode dev_node_1:node_tok_abc', 'XpodNode dev_node_1:node_tok_abc']);
    expect(postedOutcomes).toHaveLength(1);
    expect(postedOutcomes[0].outcome.ok).toBe(false);
    expect(postedOutcomes[0].outcome.code).toBe('session_busy');
    expect(postedOutcomes[0].outcome.sessionStatus).toBe('active');
    expect(postedOutcomes[0].outcome.suggestion).toBe('fork_or_wait');
    expect(postedOutcomes[0].outcome.capabilities).toEqual({ canTakeover: true, canFork: true });
  });

  it('handles op=read_messages with cursor slicing and local secret redaction', async () => {
    const scannerRegistry = new HostHarnessScannerRegistry().register({
      id: 'claude-code',
      displayName: 'Claude Code',
      resumable: true,
      scan: async () => [
        {
          harnessId: 'claude-code',
          harnessName: 'Claude Code',
          nativeSessionId: 'cc-read-1',
          title: 'On-demand read test',
          sourcePath: '/tmp/cc-read-1.jsonl',
          status: 'completed',
          resumable: true,
          createdAt: '2026-12-30T00:00:00.000Z',
          updatedAt: '2026-12-30T00:00:05.000Z',
          messageCount: 3,
          messages: [
            { key: 'm1', role: 'user', content: 'First msg', createdAt: '2026-12-30T00:00:01.000Z' },
            { key: 'm2', role: 'assistant', content: 'Secret Bearer tok_hidden_abc123', createdAt: '2026-12-30T00:00:02.000Z' },
            { key: 'm3', role: 'user', content: 'Third msg', createdAt: '2026-12-30T00:00:03.000Z' },
          ],
        },
      ],
    });

    const directPage = await executeReadMessagesJob(
      { harnessId: 'claude-code', nativeSessionId: 'cc-read-1', afterCursor: 'm1', limit: 1 },
      { scannerRegistry },
    );
    expect(directPage.messages).toEqual([
      { key: 'm2', role: 'assistant', content: 'Secret Bearer [REDACTED]', createdAt: '2026-12-30T00:00:02.000Z' },
    ]);
    expect(directPage.nextCursor).toBe('m2');
    expect(directPage.hasMore).toBe(true);

    const posted: any[] = [];
    const job = makeJob({
      jobId: 'hscj_read_1',
      op: 'read_messages',
      request: {
        nativeSessionId: 'cc-read-1',
        afterCursor: 'm2',
        limit: 10,
      },
    });
    const stats = await runHostSessionContinueWorkerLoop({
      gatewayUrl: 'https://cloud.example',
      deviceId: 'dev_worker_1',
      auth: { type: 'node', nodeToken: 'tok' },
      scannerRegistry,
      once: true,
      fetchImpl: async (input, init) => {
        if (String(input).includes('/device/jobs/next')) {
          return new Response(JSON.stringify({ job }), { status: 200 });
        }
        posted.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ job: { jobId: job.jobId, status: 'completed' } }), { status: 200 });
      },
      runner: async () => {
        throw new Error('Runner must not spawn for read_messages');
      },
    });
    expect(stats.completed).toBe(1);
    expect(posted).toHaveLength(1);
    expect(posted[0].outcome).toEqual({
      ok: true,
      messages: [
        { key: 'm3', role: 'user', content: 'Third msg', createdAt: '2026-12-30T00:00:03.000Z' },
      ],
      nextCursor: null,
      hasMore: false,
    });
  });

  it('enforces bounded concurrency across claimed jobs', async () => {
    const queue = [
      makeJob({ jobId: 'hscj_1' }),
      makeJob({ jobId: 'hscj_2' }),
      makeJob({ jobId: 'hscj_3' }),
    ];
    const controller = new AbortController();
    let inFlight = 0;
    let maxInFlight = 0;
    let completedCount = 0;

    const stats = await runHostSessionContinueWorkerLoop({
      gatewayUrl: 'https://cloud.example',
      deviceId: 'dev_worker_1',
      auth: { type: 'node', nodeToken: 'tok' },
      maxConcurrent: 2,
      signal: controller.signal,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes('/device/jobs/next')) {
          const next = queue.shift() ?? null;
          if (!next) {
            await new Promise((r) => setTimeout(r, 15));
            return new Response(JSON.stringify({ job: null }), { status: 200 });
          }
          return new Response(JSON.stringify({ job: next }), { status: 200 });
        }
        completedCount += 1;
        if (completedCount === 3) {
          controller.abort();
        }
        return new Response(JSON.stringify({ job: { status: 'completed' } }), { status: 200 });
      },
      runner: async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 30));
        inFlight -= 1;
        return {
          exitCode: 0,
          stdout: JSON.stringify({ type: 'result', result: 'ok' }),
          stderr: '',
          timedOut: false,
        };
      },
    });

    expect(stats.claimed).toBe(3);
    expect(stats.completed).toBe(3);
    expect(maxInFlight <= 2).toBe(true);
    expect(maxInFlight).toBe(2);
  });

  it('backs off gracefully on 404 and transient network errors until AbortSignal fires', async () => {
    const controller = new AbortController();
    const sleeps: number[] = [];
    const logs: string[] = [];
    let attempt = 0;

    const stats = await runHostSessionContinueWorkerLoop({
      gatewayUrl: 'https://cloud.example',
      deviceId: 'dev_worker_1',
      auth: { type: 'node', nodeToken: 'tok' },
      backoffBaseMs: 100,
      backoffMaxMs: 500,
      signal: controller.signal,
      onLog: (msg) => logs.push(msg),
      sleepImpl: async (ms) => {
        sleeps.push(ms);
        if (sleeps.length >= 3) {
          controller.abort();
        }
      },
      fetchImpl: async () => {
        attempt += 1;
        if (attempt === 1) {
          return new Response('Not Found', { status: 404 });
        }
        throw new Error('ECONNRESET');
      },
    });

    expect(stats.unsupported404).toBe(true);
    expect(stats.errors).toBe(2);
    expect(sleeps).toEqual([400, 500, 500]);
    expect(logs.some((l) => l.includes('404'))).toBe(true);
  });

  it('runs concurrently with executeSessionsSyncWatch when acceptContinue is true and stops on exit', async () => {
    const sessionFile = path.join(tempHome, '.claude', 'projects', 'p1', 'w1.jsonl');
    await mkdir(path.dirname(sessionFile), { recursive: true });
    await writeFile(
      sessionFile,
      JSON.stringify({ type: 'user', uuid: 'u1', sessionId: 'w1', timestamp: '2026-12-26T01:00:00Z', message: { content: 'hi' } }) + '\n',
      'utf8',
    );
    const urls: string[] = [];
    const controller = new AbortController();

    await executeSessionsSyncWatch({
      homeDir: tempHome,
      url: 'https://cloud.example',
      podUrl: 'https://pod.example/alice/',
      acceptContinue: true,
      waitSec: 0,
      signal: controller.signal,
      maxIterations: 1,
      env: {},
      loadCredentialsImpl: () => ({ url: 'https://issuer.example' }) as StoredCredentials,
      requireAuthContextImpl: async () => ({
        webId: 'https://pod.example/alice/profile/card#me',
        podRoot: 'https://pod.example/alice/',
        baseUrl: 'https://issuer.example',
        accessToken: 'tok_watch_1',
      }) as CliAuthContext,
      fetchImpl: async (input) => {
        const url = String(input);
        urls.push(url);
        if (url.includes('/device/jobs/next')) {
          await new Promise((r) => setTimeout(r, 15));
          return new Response(JSON.stringify({ job: null }), { status: 200 });
        }
        return new Response(JSON.stringify({ syncedCount: 1 }), { status: 200 });
      },
      sleepImpl: async () => undefined,
    });

    expect(urls.some((u) => u.endsWith('/api/host-sessions/sync'))).toBe(true);
    expect(urls.some((u) => u.includes('/api/host-sessions/device/jobs/next'))).toBe(true);
  });
});
