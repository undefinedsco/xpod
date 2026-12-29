import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import type { CliAuthContext } from '@undefineds.co/xpod-client';
import {
  buildInviteJoinCommand,
  buildRemoteInstallCommand,
  buildRemoteJoinCommand,
  createDeviceInvite,
  extractPendingUserCode,
  joinWithDeviceInvite,
  planSshEnroll,
  validateSshTarget,
} from '../src/lib/device-enroll';
import { executeTaskExecutorsCommand, executeTaskRunCommand, executeTaskStartCommand } from '../src/lib/task-run';

const MOCK_AUTH: CliAuthContext = {
  baseUrl: 'https://xpod.example/',
  webId: 'https://xpod.example/alice/profile/card#me',
  podRoot: 'https://pod.example/alice/',
  baseIri: 'https://pod.example/alice/',
  accessToken: 'mock-human-token',
  credentials: {
    url: 'https://xpod.example/',
    webId: 'https://xpod.example/alice/profile/card#me',
    podUrl: 'https://pod.example/alice/',
    authType: 'client_credentials',
    secrets: { clientId: 'cid', clientSecret: 'csec' },
  },
};

test('validateSshTarget blocks option injection and unsafe characters', () => {
  expect(validateSshTarget('alice@mac-mini.local')).toBe('alice@mac-mini.local');
  expect(validateSshTarget('dev-box')).toBe('dev-box');
  expect(validateSshTarget('alice@10.0.0.5')).toBe('alice@10.0.0.5');

  for (const bad of ['', '   ', '-oProxyCommand=id', 'alice@host;rm -rf /', 'alice@host $(id)', 'alice host']) {
    expect(() => validateSshTarget(bad)).toThrow();
  }
});

test('buildRemoteInstallCommand pins SHA-256 and shell-quotes env overrides', () => {
  const sha = 'a'.repeat(64);
  const cmd = buildRemoteInstallCommand({
    installDir: "/opt/alice's bin",
    releaseTag: 'xpod-cli-0.1.0-preview.10',
    installBaseUrl: 'https://mirror.example/xpod',
    expectedSha256: sha,
  });
  expect(cmd).toContain("XPOD_INSTALL_DIR='/opt/alice'\\''s bin'");
  expect(cmd).toContain("XPOD_RELEASE_TAG='xpod-cli-0.1.0-preview.10'");
  expect(cmd).toContain("XPOD_INSTALL_BASE_URL='https://mirror.example/xpod'");
  expect(cmd).toContain(`XPOD_EXPECTED_SHA256='${sha}'`);
  expect(() => buildRemoteInstallCommand({ expectedSha256: 'not-a-sha' })).toThrow();
});

test('planSshEnroll produces dry-run plan without copying credentials or putting invite tokens on argv', () => {
  const plan = planSshEnroll({
    sshTarget: 'alice@mini.local',
    baseUrl: 'https://xpod.example/',
    deviceName: 'Mac mini',
    deviceRole: 'workstation',
    installDir: '/usr/local/bin',
  });
  expect(plan.copiesLocalCredentials).toBe(false);
  expect(plan.credentialPolicy).toBe('mint-per-device-via-single-use-invite');
  expect(plan.installSshArgs).toEqual(['--', 'alice@mini.local', plan.installCommand!]);
  expect(plan.joinSshArgs).toEqual(['--', 'alice@mini.local', plan.remoteJoinCommand]);
  expect(plan.remoteJoinCommand).toContain('--invite-stdin');
  expect(plan.remoteJoinCommand).not.toContain('csec');
  expect(buildRemoteJoinCommand({ baseUrl: 'https://xpod.example' })).toContain('--invite-stdin');
  expect(buildInviteJoinCommand({
    baseUrl: 'https://xpod.example',
    inviteToken: 'xpod_join_v1_abc',
    deviceName: 'Mac mini',
  })).toBe("xpod mesh join --url 'https://xpod.example' --invite 'xpod_join_v1_abc' --device-name 'Mac mini'");
});

test('extractPendingUserCode reads JSON event and plain text device codes', () => {
  expect(extractPendingUserCode('{"event":"device_join_pending","userCode":"abcd-efgh"}\n')).toBe('ABCD-EFGH');
  expect(extractPendingUserCode('Join code: WXYZ-2345\nWaiting...\n')).toBe('WXYZ-2345');
  expect(extractPendingUserCode('nothing here')).toBeUndefined();
});

test('createDeviceInvite and joinWithDeviceInvite complete single-use invite flow', async () => {
  const seen: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = [];
  let pollCount = 0;
  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    seen.push({ url, method: init?.method ?? 'GET', headers, body: init?.body ? String(init.body) : undefined });
    if (url.endsWith('/v1/auth/device/invite')) {
      return new Response(JSON.stringify({
        invite: {
          id: 'inv-1',
          inviteToken: 'xpod_join_v1_token',
          webId: MOCK_AUTH.webId,
          podUrl: MOCK_AUTH.podRoot,
          origin: 'https://xpod.example',
          deviceRole: 'workstation',
          createdAt: 1000,
          expiresAt: 601000,
          expiresIn: 600,
        },
        joinCommand: 'xpod mesh join --url https://xpod.example --invite xpod_join_v1_token',
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.endsWith('/v1/auth/device/join')) {
      return new Response(JSON.stringify({
        deviceCode: 'dev-secret-12345678901234567890',
        userCode: 'ABCD-EFGH',
        verificationUri: 'https://xpod.example/v1/auth/device',
        verificationUriComplete: 'https://xpod.example/v1/auth/device?user_code=ABCD-EFGH',
        expiresIn: 600,
        interval: 1,
        expectedWebId: MOCK_AUTH.webId,
        expectedPodUrl: MOCK_AUTH.podRoot,
        inviteBound: true,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.endsWith('/v1/auth/device/token')) {
      pollCount += 1;
      if (pollCount === 1) {
        return new Response(JSON.stringify({ status: 'authorization_pending', interval: 1 }), { status: 200 });
      }
      return new Response(JSON.stringify({
        status: 'approved',
        baseUrl: 'https://xpod.example/',
        webId: MOCK_AUTH.webId,
        podUrl: MOCK_AUTH.podRoot,
        clientId: 'new-device-cid',
        clientSecret: 'new-device-csec',
      }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  const created = await createDeviceInvite({
    baseUrl: 'https://xpod.example/',
    accessToken: MOCK_AUTH.accessToken,
    podUrl: MOCK_AUTH.podRoot,
    deviceName: 'Mac mini',
    fetchImpl: mockFetch,
  });
  expect(created.invite.id).toBe('inv-1');
  expect(created.inviteToken).toBe('xpod_join_v1_token');
  expect(seen[0].headers['X-Xpod-Pod-Url']).toBe(MOCK_AUTH.podRoot);

  const saved: unknown[] = [];
  let reportedCode = '';
  let clock = 0;
  const joined = await joinWithDeviceInvite({
    baseUrl: 'https://xpod.example/',
    inviteToken: created.inviteToken,
    deviceName: 'Mac mini',
    hostname: 'mini.local',
    fetchImpl: mockFetch,
    sleepImpl: async (ms) => { clock += ms; },
    nowImpl: () => clock,
    saveCredentialsImpl: (record) => { saved.push(record); },
    onVerificationCode: (info) => { reportedCode = info.userCode; },
  });
  expect(reportedCode).toBe('ABCD-EFGH');
  expect(joined.clientId).toBe('new-device-cid');
  expect(joined.podRoot).toBe(MOCK_AUTH.podRoot);
  expect(saved).toHaveLength(1);
});

test('executeTaskRunCommand creates and starts a device-bound task with human session', async () => {
  const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: Record<string, unknown> }> = [];
  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
    calls.push({ url, method: init?.method ?? 'GET', headers: (init?.headers ?? {}) as Record<string, string>, body });
    if (url.endsWith('/api/tasks/execution')) {
      return new Response(JSON.stringify({ execution: { deviceId: 'mini-1', runners: ['pi:pi', 'acp:agy'] } }), { status: 200 });
    }
    if (url.endsWith('/api/tasks')) {
      return new Response(JSON.stringify({ task: { id: 'https://pod.example/alice/.data/task/index.ttl#t-1', status: 'active' } }), { status: 200 });
    }
    if (url.includes('/api/tasks/run?id=')) {
      return new Response(JSON.stringify({
        task: { id: 'https://pod.example/alice/.data/task/index.ttl#t-1', status: 'active', deviceId: 'mini-1' },
        run: { id: 'run-1', status: 'pending', createdAt: body?.requestedAt },
        deviceInvocation: { taskId: 'https://pod.example/alice/.data/task/index.ttl#t-1', runId: 'run-1',
          deviceId: 'mini-1', requestId: body?.requestId, requestedAt: body?.requestedAt },
      }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  const executors = await executeTaskExecutorsCommand({
    requireAuthImpl: async () => MOCK_AUTH,
    fetchImpl: mockFetch,
  });
  expect(executors.execution).toEqual({ deviceId: 'mini-1', runners: ['pi:pi', 'acp:agy'] });
  expect(calls[0].headers['X-Xpod-Pod-Url']).toBe(MOCK_AUTH.podRoot);

  const ran = await executeTaskRunCommand({
    instruction: 'Run integration checks',
    deviceId: 'mini-1',
    runner: 'acp:agy',
    workspace: 'file:///Users/alice/repo',
    title: 'CI check',
    model: 'gemini-2.5-pro',
    agentRole: 'worker',
    requestId: 'req-42',
  }, {
    requireAuthImpl: async () => MOCK_AUTH,
    fetchImpl: mockFetch,
    nowImpl: () => 1_700_000_000_000,
  });
  expect(ran.started).toBe(true);
  expect(ran.run).toEqual({ id: 'run-1', status: 'pending', createdAt: 1_700_000_000 });
  expect(calls[1].url).toBe('https://xpod.example/api/tasks');
  expect(calls[1].body).toEqual({
    kind: 'event',
    prompt: 'Run integration checks',
    workspace: 'file:///Users/alice/repo',
    deviceId: 'mini-1',
    runner: 'acp:agy',
    title: 'CI check',
    model: 'gemini-2.5-pro',
    agentRole: 'worker',
  });
  expect(calls[2].url).toBe(`https://xpod.example/api/tasks/run?id=${encodeURIComponent('https://pod.example/alice/.data/task/index.ttl#t-1')}`);
  expect(calls[2].body).toEqual({ requestId: 'req-42', requestedAt: 1_700_000_000, requireDeviceBound: true });
  expect(ran.requestedAt).toBe(1_700_000_000);

  await expect(executeTaskRunCommand({
    instruction: 'Bad runner',
    deviceId: 'mini-1',
    runner: 'invalid-runner',
    workspace: 'file:///tmp',
  }, { requireAuthImpl: async () => MOCK_AUTH, fetchImpl: mockFetch })).rejects.toThrow();
});

test('creates a specification-bound task without starting or claiming a specification version', async () => {
  const calls: Array<{ url: string; headers: Headers; body: unknown }> = [];
  const workspace = `${MOCK_AUTH.podRoot}work/`;
  const specification = `${workspace}requirements.md`;
  const task = { id: `${MOCK_AUTH.podRoot}.data/task/index.ttl#versioned`, specification };
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
    return Response.json({ task });
  }) as typeof fetch;
  expect(await executeTaskRunCommand({
    instruction: 'Read and acknowledge the assigned specification', deviceId: 'mini-1', runner: 'pi:pi',
    workspace, specification, start: false,
  }, { requireAuthImpl: async () => MOCK_AUTH, fetchImpl })).toMatchObject({ started: false, task });
  expect(calls).toHaveLength(1);
  expect(calls[0].url).toBe('https://xpod.example/api/tasks');
  expect(calls[0].headers.get('X-Xpod-Pod-Url')).toBe(MOCK_AUTH.podRoot);
  expect(calls[0].headers.get('Authorization')).toBe('Bearer mock-human-token');
  expect(calls[0].body).toEqual({
    kind: 'event', prompt: 'Read and acknowledge the assigned specification', deviceId: 'mini-1', runner: 'pi:pi',
    workspace, specification,
  });
  await expect(executeTaskRunCommand({
    instruction: 'Run', deviceId: 'mini-1', runner: 'pi:pi', workspace, specification: ' ',
  }, { requireAuthImpl: async () => MOCK_AUTH, fetchImpl })).rejects.toThrow('Specification');
  expect(calls).toHaveLength(1);
});

test('surfaces a rejected specification binding without retrying or starting a task', async () => {
  const calls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    calls.push(String(input));
    return Response.json({ error: 'The specification must be inside the accepted Pod workspace' }, { status: 400 });
  }) as typeof fetch;
  const options = { requireAuthImpl: async () => MOCK_AUTH, fetchImpl };
  const input = {
    instruction: 'Run', deviceId: 'mini-1', runner: 'pi:pi', workspace: `${MOCK_AUTH.podRoot}work/`,
    specification: 'https://other.example/work/requirements.md',
  };
  await expect(executeTaskRunCommand(input, options)).rejects.toMatchObject({ code: 'http_400' });
  await expect(executeTaskRunCommand({ ...input, requestedAt: 1_700_000_000 }, options)).rejects.toThrow('--requested-at');
  expect(calls).toEqual(['https://xpod.example/api/tasks']);
});

test('starts and replays an existing task using exactly the original invocation pair', async () => {
  const taskId = `${MOCK_AUTH.podRoot}.data/task/index.ttl#saved-task`;
  const task = { id: taskId, status: 'active', deviceId: 'mini-1' };
  const run = { id: 'run-1', status: 'queued', createdAt: 1_700_000_000 };
  const calls: Array<{ url: string; headers: Headers; method: string; body?: unknown }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    calls.push({ url: String(input), headers: new Headers(init?.headers), method,
      ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    if (new URL(String(input)).searchParams.get('id') !== taskId) {
      return Response.json({ error: 'Exact device-bound Task required' }, { status: 400 });
    }
    const body = JSON.parse(String(init?.body));
    return Response.json({ task, run, deviceInvocation: {
      taskId, runId: run.id, deviceId: task.deviceId, requestId: body.requestId, requestedAt: body.requestedAt,
    } });
  }) as typeof fetch;
  const input = { taskId, requestId: 'request-42', requestedAt: 1_700_000_000 };
  const options = { requireAuthImpl: async () => MOCK_AUTH, fetchImpl };
  const first = await executeTaskStartCommand(input, options);
  expect(await executeTaskStartCommand(input, options)).toEqual(first);
  expect(first).toMatchObject({ started: true, task, run, requestId: input.requestId, requestedAt: input.requestedAt });
  expect(calls).toHaveLength(2);
  const starts = calls.filter(call => call.method === 'POST');
  expect(starts).toHaveLength(2);
  for (const call of starts) {
    expect(call.url).toBe(`https://xpod.example/api/tasks/run?id=${encodeURIComponent(taskId)}`);
    expect(call.headers.get('X-Xpod-Pod-Url')).toBe(MOCK_AUTH.podRoot);
    expect(call.headers.get('Authorization')).toBe('Bearer mock-human-token');
    expect(call.body).toEqual({ requestId: input.requestId, requestedAt: input.requestedAt, requireDeviceBound: true });
  }
  for (const invalid of [{ taskId: ' ' }, { requestId: '' }, { requestId: ' padded ' }, { requestedAt: -1 }, { requestedAt: 1.5 }]) {
    await expect(executeTaskStartCommand({ ...input, ...invalid }, options)).rejects.toThrow();
  }
  expect(calls).toHaveLength(2);
  for (const taskId of ['unassigned', 'missing']) {
    await expect(executeTaskStartCommand({ ...input, taskId }, options)).rejects.toMatchObject({ code: 'http_400' });
  }
  expect(calls).toHaveLength(4);
  expect(calls.every(call => call.method === 'POST' && call.url.includes('/api/tasks/run?id='))).toBe(true);
});

test('reports the exact start invocation after task creation succeeds but starting fails', async () => {
  const taskId = `${MOCK_AUTH.podRoot}.data/task/index.ttl#saved-task`;
  const calls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith('/api/tasks')) {
      const task = { id: taskId, deviceId: 'mini-1' };
      return Response.json({ task });
    }
    return Response.json({ error: 'Execution device unavailable' }, { status: 409 });
  }) as typeof fetch;
  const options = { requireAuthImpl: async () => MOCK_AUTH, fetchImpl };
  const invocation = { requestId: 'request-43', requestedAt: 1_700_000_000 };
  await expect(executeTaskRunCommand({
    instruction: 'Run', deviceId: 'mini-1', runner: 'pi:pi', workspace: `${MOCK_AUTH.podRoot}work/`, ...invocation,
  }, options)).rejects.toMatchObject({ code: 'http_409', data: { status: 409, taskId, ...invocation } });
  await expect(executeTaskStartCommand({ taskId, ...invocation }, options)).rejects.toMatchObject({ code: 'http_409' });
  expect(calls).toEqual([
    'https://xpod.example/api/tasks',
    `https://xpod.example/api/tasks/run?id=${encodeURIComponent(taskId)}`,
    `https://xpod.example/api/tasks/run?id=${encodeURIComponent(taskId)}`,
  ]);
});

test('rejects a legacy or inconsistent start response without sending another request', async () => {
  const input = { taskId: 'index.ttl#saved-task', requestId: 'request-44', requestedAt: 1_700_000_000 };
  const task = { id: input.taskId, deviceId: 'mini-1' };
  const run = { id: 'run-1', createdAt: input.requestedAt };
  const deviceInvocation = { taskId: input.taskId, runId: run.id, deviceId: task.deviceId,
    requestId: input.requestId, requestedAt: input.requestedAt };
  const inconsistent = [
    { task, run }, // Older server ignored the required guard.
    { task: { ...task, id: 'index.ttl#another-task' }, run, deviceInvocation },
    { task, run: { ...run, id: 'other-run' }, deviceInvocation },
    { task, run: { ...run, createdAt: input.requestedAt + 1 }, deviceInvocation },
    { task: { id: task.id }, run, deviceInvocation },
    { task, run, deviceInvocation: { ...deviceInvocation, requestedAt: input.requestedAt + 1 } },
  ];
  for (const reply of inconsistent) {
    let calls = 0;
    const fetchImpl = (async () => { calls++; return Response.json(reply); }) as typeof fetch;
    await expect(executeTaskStartCommand(input, { requireAuthImpl: async () => MOCK_AUTH, fetchImpl }))
      .rejects.toMatchObject({ code: 'task_start_unconfirmed', data: input });
    expect(calls).toBe(1);
  }
});

test('retains the created Task and invocation when an older server reports an unprotected start', async () => {
  const task = { id: 'index.ttl#saved-task', deviceId: 'mini-1' };
  const invocation = { requestId: 'req-45', requestedAt: 1_700_000_000 };
  const calls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith('/api/tasks')) return Response.json({ task });
    return Response.json({ task, run: { id: 'unconfirmed-run', createdAt: invocation.requestedAt } });
  }) as typeof fetch;
  await expect(executeTaskRunCommand({ instruction: 'Run', deviceId: 'mini-1', runner: 'pi:pi',
    workspace: `${MOCK_AUTH.podRoot}work/`, ...invocation }, { requireAuthImpl: async () => MOCK_AUTH, fetchImpl }))
    .rejects.toMatchObject({ code: 'task_start_unconfirmed', data: { taskId: task.id, ...invocation } });
  expect(calls).toEqual(['https://xpod.example/api/tasks',
    `https://xpod.example/api/tasks/run?id=${encodeURIComponent(task.id)}`]);
});

for (const args of [
  ['mesh', 'invite', '--help'],
  ['mesh', 'join', '--help'],
  ['mesh', 'enroll', '--help'],
  ['task', 'run', '--help'],
  ['task', 'start', '--help'],
  ['task', 'executors', '--help'],
]) {
  test(`runCli ${args.join(' ')} exits cleanly with help output`, () => {
    const core = new URL('../src/core.ts', import.meta.url).pathname;
    const result = spawnSync('bun', ['-e', `
      import { runCli } from ${JSON.stringify(core)};
      await runCli(${JSON.stringify(args)});
    `], { encoding: 'utf8', timeout: 10_000 });
    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain('Error:');
    expect(result.stdout).toContain(args[0]);
    if (args[0] === 'task' && args[1] === 'run') expect(result.stdout).toContain('--specification');
    if (args[0] === 'task' && args[1] === 'start') {
      expect(result.stdout).toContain('--request-id');
      expect(result.stdout).toContain('--requested-at');
    }
  });
}
