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
import { executeTaskExecutorsCommand, executeTaskRunCommand } from '../src/lib/task-run';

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
        task: { id: 'https://pod.example/alice/.data/task/index.ttl#t-1', status: 'active' },
        run: { id: 'run-1', status: 'pending' },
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
  expect(ran.run).toEqual({ id: 'run-1', status: 'pending' });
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
  expect(calls[2].body).toEqual({ requestId: 'req-42', requestedAt: 1_700_000_000_000 });

  await expect(executeTaskRunCommand({
    instruction: 'Bad runner',
    deviceId: 'mini-1',
    runner: 'invalid-runner',
    workspace: 'file:///tmp',
  }, { requireAuthImpl: async () => MOCK_AUTH, fetchImpl: mockFetch })).rejects.toThrow();
});

test('executeTaskExecutorsCommand and executeTaskRunCommand never send --url override to requireAuth', async () => {
  const seenAuthOptions: Array<{ url?: string }> = [];
  const seenUrls: Array<{ url: string; podHeader?: string }> = [];
  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    seenUrls.push({ url, podHeader: headers['X-Xpod-Pod-Url'] });
    if (url.endsWith('/api/tasks/execution')) {
      return new Response(JSON.stringify({
        execution: { deviceId: 'mini-1', executors: [] },
      }), { status: 200 });
    }
    if (url.endsWith('/api/tasks')) {
      return new Response(JSON.stringify({ task: { id: 'task-1', status: 'active' } }), { status: 200 });
    }
    if (url.includes('/api/tasks/run?id=')) {
      return new Response(JSON.stringify({ task: { id: 'task-1' }, run: { id: 'run-1', status: 'pending' } }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  const requireAuthImpl = async (options: { url?: string }) => {
    seenAuthOptions.push(options);
    return MOCK_AUTH;
  };

  const executors = await executeTaskExecutorsCommand({
    url: 'http://127.0.0.1:3000',
    podUrl: 'https://id.undefineds.cn/gcloud/',
    requireAuthImpl,
    fetchImpl: mockFetch,
  });
  expect(executors.apiBaseUrl).toBe('http://127.0.0.1:3000');
  expect(executors.podRoot).toBe('https://id.undefineds.cn/gcloud/');
  expect(executors.execution).toEqual({ deviceId: 'mini-1', executors: [] });

  await executeTaskRunCommand({
    instruction: 'Run locally',
    deviceId: 'mini-1',
    runner: 'pi:pi',
    workspace: 'file:///tmp/repo',
  }, {
    url: 'http://127.0.0.1:3000',
    podUrl: 'https://id.undefineds.cn/gcloud/',
    requireAuthImpl,
    fetchImpl: mockFetch,
  });

  expect(seenAuthOptions).toEqual([{}, {}]);
  expect(seenUrls).toEqual([
    { url: 'http://127.0.0.1:3000/api/tasks/execution', podHeader: 'https://id.undefineds.cn/gcloud/' },
    { url: 'http://127.0.0.1:3000/api/tasks', podHeader: 'https://id.undefineds.cn/gcloud/' },
    { url: 'http://127.0.0.1:3000/api/tasks/run?id=task-1', podHeader: 'https://id.undefineds.cn/gcloud/' },
  ]);
});

test('executeTaskExecutorsCommand preserves Cloud devices and candidates when execution is null', async () => {
  const mockFetch = (async () => new Response(JSON.stringify({
    execution: null,
    devices: [{ id: 'pair-1', deviceId: 'mini-1', label: 'Mini', confirmed: true, origin: 'https://mini.example' }],
    candidates: [{ deviceId: 'laptop-1', label: 'Laptop', origin: 'https://laptop.example' }],
  }), { status: 200 })) as typeof fetch;

  const result = await executeTaskExecutorsCommand({
    requireAuthImpl: async () => MOCK_AUTH,
    fetchImpl: mockFetch,
  });
  expect(result.execution).toBeNull();
  expect(result.devices).toEqual([
    { id: 'pair-1', deviceId: 'mini-1', label: 'Mini', confirmed: true, origin: 'https://mini.example' },
  ]);
  expect(result.candidates).toEqual([
    { deviceId: 'laptop-1', label: 'Laptop', origin: 'https://laptop.example' },
  ]);
});

for (const args of [
  ['mesh', 'invite', '--help'],
  ['mesh', 'join', '--help'],
  ['mesh', 'enroll', '--help'],
  ['task', 'run', '--help'],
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
  });
}
