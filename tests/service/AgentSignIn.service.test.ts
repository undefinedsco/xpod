import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentProcessLaunch, AgentProcessPolicy } from '../../src/api/runs/AgentProcessSupervisor';
import { createAgentSignIn } from '../../src/api/runs/AgentSignInBridge';
import { createReviewedAcpInstallation, reviewedClaudeAcpExecutor, reviewedCodexAcpExecutor } from '../../src/api/runs/createReviewedAcpInstallation';
import { LocalAcpRunDevice } from '../../src/api/runs/LocalAcpRunDevice';
import { openNativeLoginSession, type NativeLoginSession } from '../../src/api/runs/NativeLoginSession';
import type { ApprovedApprovalRecord, LocalPendingApproval } from '../../src/api/runs/PiDurableToolRecovery';
import type { RunProjectionOutbox } from '../../src/api/runs/RunProjectionOutbox';
import {
  approvalNotificationText, createAgentSignInKey, encryptAgentSignInCode, isAgentSignInAction, type AgentSignInRequest,
} from '../../src/shared/agent-sign-in-approval';
import { launchFixture } from '../helpers/fixtureAcpLaunch';

const LOGIN_URL = 'https://claude.com/cai/oauth/authorize?code=true&state=fixture';
const SPEC = { urlPrefixes: [ 'https://claude.com/cai/oauth/authorize?' ], codeRejectedText: 'Invalid code' };
const GOOD_CODE = 'fixture-good#code';
const DEVICE_URL = 'https://auth.openai.com/codex/device';
const USER_CODE = 'ABCD-12345';
const testData = path.resolve('.test-data/agent-sign-in');
const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function temporaryRoot(): string {
  fs.mkdirSync(testData, { recursive: true });
  const root = fs.mkdtempSync(path.join(testData, 'fixture-'));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

/** The official client's login as seen over pipes: a link, then one code per line until one is accepted. */
const LOGIN_PROGRAM = `
const fs = require('node:fs');
const path = require('node:path');
function login(url, onCode, onSignedIn) {
  process.stdout.write('Opening browser\\nIf the browser did not open, visit: ' + url + '\\nPaste code here if prompted > ');
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    onCode(line);
    if (line === ${JSON.stringify(GOOD_CODE)}) { onSignedIn(); process.exit(0); }
    if (line === 'crash') process.exit(1);
    process.stderr.write('Invalid code. Please make sure the full code was copied.\\n');
  });
}
`;

describe('sign-in notification', () => {
  it('announces the sign-in without its login link and leaves other approvals unchanged', () => {
    const text = approvalNotificationText({ action: 'urn:xpod:acp:sign-in:claude', target: 'claude', description: LOGIN_URL });
    expect(text.title).toBe('需要重新登录');
    expect(JSON.stringify(text)).not.toContain('claude.com');
    expect(approvalNotificationText({ action: 'git push', target: 'origin' }))
      .toEqual({ title: '需要审批：git push', body: '操作目标：origin' });
  });
});

describe('sign-in code encryption', () => {
  it('opens a reply only with the key of the same request', async () => {
    const [ key, other ] = await Promise.all([ createAgentSignInKey(), createAgentSignInKey() ]);
    const reply = await encryptAgentSignInCode(GOOD_CODE, key.publicKey);
    expect(reply).not.toContain(GOOD_CODE);
    expect(await key.decrypt(reply)).toBe(GOOD_CODE);
    expect(await other.decrypt(reply)).toBeUndefined();
    for (const invalid of [ undefined, '', GOOD_CODE, reply.replace('v1', 'v2'), `${reply}.x`, reply.slice(0, -4) ]) {
      expect(await key.decrypt(invalid)).toBeUndefined();
    }
  });
});

describe('official login over pipes', () => {
  async function open(url = LOGIN_URL, confirm = vi.fn(async () => undefined), signal = new AbortController().signal) {
    const received = path.join(temporaryRoot(), 'received');
    const child = spawn(process.execPath, [ '-e',
      `${LOGIN_PROGRAM} login(${JSON.stringify(url)}, line => fs.appendFileSync(${JSON.stringify(received)}, line + '\\n'), () => {});` ], { stdio: 'pipe' });
    const completed = once(child, 'close').then(([ code, exitSignal ]) => ({ code, signal: exitSignal }));
    const launch = { child, completed, terminate: async () => { child.kill(); await completed; } } as unknown as AgentProcessLaunch;
    cleanups.push(() => launch.terminate());
    return { confirm, child, codes: () => fs.existsSync(received) ? fs.readFileSync(received, 'utf8') : '',
      session: openNativeLoginSession({ launch, spec: SPEC, confirm, signal, urlTimeoutMs: 5_000, submitTimeoutMs: 5_000 }) };
  }

  it('keeps the login open after a wrong code and succeeds only after the official status confirms it', async () => {
    const f = await open();
    const session = await f.session;
    expect(session.url).toBe(LOGIN_URL);
    expect(await session.submit('wrong')).toBe('invalid');
    expect(await session.submit('wrong again')).toBe('invalid');
    expect(await session.submit('wrong\nsecond-line')).toBe('invalid');
    expect(await session.submit(GOOD_CODE)).toBe('accepted');
    expect(f.confirm).toHaveBeenCalledOnce();
    expect(f.codes()).toBe(`wrong\n${GOOD_CODE}\n`);
    await session.close();
  });

  it('fails when the client exits with an error or its status does not confirm the login', async () => {
    const crashed = await (await open()).session;
    expect(await crashed.submit('crash')).toBe('failed');
    expect(await crashed.finished).toBe(false);
    const unconfirmed = await (await open(LOGIN_URL, vi.fn(async (): Promise<undefined> => { throw new Error('not signed in'); }))).session;
    expect(await unconfirmed.submit(GOOD_CODE)).toBe('failed');
  });

  it('refuses a link outside the declared sign-in page and reclaims the client', async () => {
    const f = await open('https://claude.com.example.invalid/cai/oauth/authorize?x');
    const ended = once(f.child, 'close');
    f.child.stdin.end();
    await expect(f.session).rejects.toThrow('did not offer a sign-in link');
    await ended;
  }, 15_000);

  it('reclaims the client when the Run is stopped', async () => {
    const controller = new AbortController();
    const f = await open(LOGIN_URL, undefined, controller.signal);
    const session = await f.session;
    controller.abort();
    expect(await session.finished).toBe(false);
    expect(f.confirm).not.toHaveBeenCalled();
  });
});

describe('official login that shows a code', () => {
  async function open(program: string, settleMs = 5_000) {
    const child = spawn(process.execPath, [ '-e', program ], { stdio: 'pipe' });
    const completed = once(child, 'close').then(([ code, exitSignal ]) => ({ code, signal: exitSignal }));
    const launch = { child, completed, terminate: async () => { child.kill(); await completed; } } as unknown as AgentProcessLaunch;
    cleanups.push(() => launch.terminate());
    const { remoteLogin } = reviewedCodexAcpExecutor({} as Parameters<typeof reviewedCodexAcpExecutor>[0]);
    return openNativeLoginSession({
      launch, spec: remoteLogin!, confirm: async () => undefined, signal: new AbortController().signal,
      urlTimeoutMs: 2_000, submitTimeoutMs: settleMs,
    });
  }
  // The layout of the real client, including its colors and a code that arrives after the link.
  const shown = `process.stdout.write('1. Open this link\\n   \\x1b[94m${DEVICE_URL}\\x1b[0m\\n\\n2. Enter this one-time code \\x1b[90m(expires in 15 minutes)\\x1b[0m\\n');
    setTimeout(() => process.stdout.write('   \\x1b[94m${USER_CODE}\\x1b[0m\\n'), 50);`;

  it('offers the plain link with its code and ends by itself', async () => {
    const session = await open(`${shown} setTimeout(() => process.exit(0), 300);`);
    expect(session).toMatchObject({ url: DEVICE_URL, userCode: USER_CODE });
    expect(await session.settle()).toBe('accepted');
  });

  it('gives up when the client keeps waiting and never types into it', async () => {
    const session = await open(`${shown} process.stdin.on('data', () => process.exit(0));`, 200);
    expect(await session.submit(GOOD_CODE)).toBe('failed');
    expect(await session.settle()).toBe('failed');
  });

  it('refuses a link that comes without a code', async () => {
    await expect(open(`process.stdout.write('${DEVICE_URL}\\n'); process.stdin.resume();`)).rejects.toThrow('sign-in link');
  });
});

function approvals() {
  const published: LocalPendingApproval[] = [];
  const decided: ApprovedApprovalRecord[] = [];
  const writeDeliveryReceipt = vi.fn(async () => undefined);
  const source = {
    publishPending: async (approval: LocalPendingApproval) => { published.push(approval); },
    feed: { listDecided: async () => decided }, receipts: { writeDeliveryReceipt },
  };
  const request = (index: number) => JSON.parse(published[index].description) as AgentSignInRequest;
  return {
    published, source, writeDeliveryReceipt, request,
    async decide(index: number, attemptId: string, answer: { code: string } | { note?: string; outcome?: 'approved' | 'rejected' }) {
      await vi.waitFor(() => expect(published.length).toBeGreaterThan(index), { timeout: 10_000 });
      const note = 'code' in answer ? await encryptAgentSignInCode(answer.code, request(index).publicKey) : answer.note;
      const outcome = 'code' in answer ? 'approved' : answer.outcome ?? 'approved';
      decided.push({ approvalId: published[index].approvalId, attemptId, decision: { outcome, decidedAt: Date.now(), note } });
    },
  };
}

describe('owner sign-in request', () => {
  function login(url: string, submit: NativeLoginSession['submit'], shown: { userCode?: string; settle?: NativeLoginSession['settle'] } = {}) {
    let finish!: (signedIn: boolean) => void;
    const finished = new Promise<boolean>(resolve => { finish = resolve; });
    return { session: { url, userCode: shown.userCode, finished, submit: vi.fn(submit), settle: vi.fn(shown.settle ?? (async () => 'failed' as const)), close: vi.fn(async () => finish(false)) }, finish: (value: boolean) => finish(value) };
  }

  function fixture(logins: ReturnType<typeof login>[], signInMs = 5_000) {
    const pod = approvals();
    const setWaiting = vi.fn();
    const openLogin = vi.fn(async () => logins.shift()?.session);
    const signIn = createAgentSignIn({
      attemptId: 'attempt', target: 'https://pod.example.invalid/.data/run', executor: 'claude',
      deviceSignal: new AbortController().signal, resolveSource: async () => pod.source, setWaiting, openLogin, signInMs, pollMs: 5,
    });
    return { ...pod, setWaiting, openLogin, signIn };
  }

  it('asks again after an unreadable or refused code and passes only the readable code to the client', async () => {
    const client = login(LOGIN_URL, async code => code === GOOD_CODE ? 'accepted' : 'invalid');
    const f = fixture([ client ]);
    const result = f.signIn();
    await f.decide(0, 'attempt', { note: 'plain text' });
    await f.decide(1, 'attempt', { code: 'wrong' });
    await f.decide(2, 'attempt', { code: ` ${GOOD_CODE}\n` });
    expect(await result).toBe(true);
    expect(client.session.submit.mock.calls).toEqual([ [ 'wrong' ], [ GOOD_CODE ] ]);
    expect(f.published.every(approval => isAgentSignInAction(approval.action) && approval.risk === 'high')).toBe(true);
    expect(f.request(0)).toMatchObject({ type: 'agent-sign-in', url: LOGIN_URL });
    expect(f.request(0).retry).toBeUndefined();
    expect(f.request(1).retry).toBe(true);
    expect(new Set([ 0, 1, 2 ].map(index => f.request(index).publicKey)).size).toBe(3);
    expect(f.writeDeliveryReceipt).toHaveBeenCalledTimes(3);
    expect(f.setWaiting.mock.calls).toEqual([ [ true ], [ false ] ]);
    expect(client.session.close).toHaveBeenCalled();
  });

  it('starts a new login with a new link when the client gave up', async () => {
    const second = `${LOGIN_URL}-second`;
    const f = fixture([ login(LOGIN_URL, async () => 'failed'), login(second, async () => 'accepted') ]);
    const result = f.signIn();
    await f.decide(0, 'attempt', { code: 'expired' });
    await f.decide(1, 'attempt', { code: GOOD_CODE });
    expect(await result).toBe(true);
    expect(f.request(1).url).toBe(second);
  });

  it('shows the code to the owner and takes a plain approval as done', async () => {
    const shown = (userCode: string, result: 'accepted' | 'failed') => login(DEVICE_URL, async () => 'failed', { userCode, settle: async () => result });
    const clients = [ shown(USER_CODE, 'failed'), shown('WXYZ-67890', 'accepted') ];
    const f = fixture([ ...clients ]);
    const result = f.signIn();
    await f.decide(0, 'attempt', {});
    await f.decide(1, 'attempt', {});
    expect(await result).toBe(true);
    expect(f.request(0)).toMatchObject({ url: DEVICE_URL, userCode: USER_CODE });
    expect(f.request(1)).toMatchObject({ userCode: 'WXYZ-67890', retry: true });
    expect(f.request(1).message).toContain('新的验证码');
    expect(clients.every(client => client.session.submit.mock.calls.length === 0)).toBe(true);
    expect(f.writeDeliveryReceipt).toHaveBeenCalledTimes(2);
  });

  it('continues by itself when the owner signs in on the device', async () => {
    const client = login(LOGIN_URL, async () => 'failed');
    const f = fixture([ client ]);
    const result = f.signIn();
    await vi.waitFor(() => expect(f.published).toHaveLength(1));
    client.finish(true);
    expect(await result).toBe(true);
    expect(client.session.submit).not.toHaveBeenCalled();
  });

  it('ends without a login when refused, unanswered, stopped or unsupported', async () => {
    const refused = fixture([ login(LOGIN_URL, async () => 'accepted') ]);
    const result = refused.signIn();
    await refused.decide(0, 'attempt', { outcome: 'rejected' });
    expect(await result).toBe(false);

    const client = login(LOGIN_URL, async () => 'accepted');
    expect(await fixture([ client ], 60).signIn()).toBe(false);
    expect(client.session.close).toHaveBeenCalled();

    const stopped = fixture([ login(LOGIN_URL, async () => 'accepted') ]);
    expect(await stopped.signIn(AbortSignal.abort())).toBe(false);
    expect(stopped.openLogin).not.toHaveBeenCalled();

    const unsupported = fixture([]);
    expect(await unsupported.signIn()).toBe(false);
    expect(unsupported.setWaiting).not.toHaveBeenCalled();
  });
});

describe.skipIf(process.platform === 'win32')('a device turn that lost its sign-in', () => {
  const scope = { webId: 'https://id.example.test/owner#me', podIri: 'https://pod.example.test/owner/', deviceId: 'mini' };
  const workspace = `${scope.podIri}work/`;
  const otherWorkspace = `${scope.podIri}other-work/`;

  /** Codex refuses to open a session before the sign-in, and finishes its login once the owner entered the code. */
  function codex(root: string, file: (name: string, body: string) => { executable: string; sha256: string }) {
    const entry = 'node_modules/@agentclientprotocol/codex-acp/dist/index.js';
    fs.mkdirSync(path.join(root, path.dirname(entry)), { recursive: true });
    file(path.join(path.dirname(path.dirname(entry)), 'package.json'), '{}');
    const node = fs.realpathSync.native(process.execPath);
    return reviewedCodexAcpExecutor({
      node: { executable: node, sha256: createHash('sha256').update(fs.readFileSync(node)).digest('hex') },
      cli: file('codex', 'codex'), version: '1.2.3',
      entry: file(entry, `
const fs = require('node:fs');
const path = require('node:path');
const login = path.join(process.env.CODEX_HOME, 'auth.json');
const command = process.argv.slice(2).join(' ');
if (command === 'cli login --device-auth') {
  process.stdout.write('${DEVICE_URL}\\n${USER_CODE}\\n');
  const entered = setInterval(() => {
    if (!fs.existsSync(${JSON.stringify(path.join(root, 'entered'))})) return;
    clearInterval(entered);
    fs.rmSync(login, { force: true });
    fs.writeFileSync(login, 'fixture', { mode: 0o600 });
  }, 20);
} else if (command === 'cli login status') {
  const signedIn = fs.existsSync(login);
  process.stderr.write(signedIn ? 'Logged in using ChatGPT\\n' : 'Not logged in\\n');
  process.exitCode = signedIn ? 0 : 1;
} else {
  process.argv.push('--loadable-session');
  if (process.env.CODEX_HOME.includes('probe-') || fs.existsSync(login)) {
    require(${JSON.stringify(path.resolve('tests/fixtures/acp-echo-agent.js'))});
  } else {
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method } = JSON.parse(line);
      if (id === undefined) return;
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...(method === 'initialize'
        ? { result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] } }
        : { error: { code: -32000, message: 'Authentication required' } }) }) + '\\n');
    });
  }
}
`),
    });
  }

  async function device(accounts: Record<string, string> = {}, executor: 'claude' | 'codex' = 'claude') {
    const root = temporaryRoot();
    const workdirs = new Map([ workspace, otherWorkspace ].map((iri, index) => [ iri, path.join(root, `approved-workspace-${index}`) ]));
    for (const workdir of workdirs.values()) fs.mkdirSync(workdir);
    const file = (name: string, body: string) => {
      const executable = path.join(root, name);
      fs.writeFileSync(executable, body, { mode: 0o755 });
      return { executable, sha256: createHash('sha256').update(body).digest('hex') };
    };
    const adapter = file('claude-agent-acp', `#!${process.execPath}
${LOGIN_PROGRAM}
const home = process.env.CLAUDE_CONFIG_DIR;
const logins = process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
const marker = logins && path.join(logins, 'signed-in');
const command = process.argv.slice(2).join(' ');
if (command === '--cli auth login') {
  login(${JSON.stringify(LOGIN_URL)}, () => {}, () => { fs.writeFileSync(marker, ''); });
} else if (command === '--cli auth status') {
  const loggedIn = fs.existsSync(marker);
  process.stdout.write(JSON.stringify({ loggedIn, authMethod: 'claude.ai', configDirectory: home }));
  process.exitCode = loggedIn ? 0 : 1;
} else {
  process.argv.push('--loadable-session', ...(marker && fs.existsSync(marker) ? [] : ['--protocol-error']));
  require(${JSON.stringify(path.resolve('tests/fixtures/acp-echo-agent.js'))});
}
`);
    const launch = vi.fn((policy: AgentProcessPolicy) => launchFixture({ ...policy, env: { ...policy.env, HOME: policy.sessionDir } }));
    const context = { auth: { type: 'solid', webId: scope.webId, authorizedPodUrl: scope.podIri } };
    const installation = await createReviewedAcpInstallation({
      storageRoot: path.join(root, 'private'),
      executors: [ executor === 'claude'
        ? reviewedClaudeAcpExecutor({ adapter, cli: file('claude', '#!/bin/sh\nexit 0\n'), version: '1.2.3' })
        : codex(root, file) ],
      resolveWorkspace: async input => {
        const workdir = workdirs.get(input.workspace);
        return workdir ? { workdir, account: accounts[input.workspace] } : undefined;
      },
      resolveContext: async () => context, supervisor: { launch },
    });
    cleanups.push(() => installation.close?.());
    const pod = approvals();
    const statuses: string[] = [];
    const text: string[] = [];
    const opened = await LocalAcpRunDevice.open({
      storageDir: path.join(root, 'device'), scope,
      registry: {
        hasProbedRuntime: executor => installation.registry.hasProbedRuntime(executor),
        async *start(input) {
          for await (const event of installation.registry.start(input)) {
            if (event.type === 'text') text.push(event.text);
            yield event;
          }
        },
      },
      resolveContext: async () => context,
      loginAccount: input => installation.loginAccount!({ scope, ...input }),
      openLogin: input => installation.openLogin!({ scope, ...input }),
      resolveApprovals: async () => pod.source,
      syncNextProjection: (outbox: RunProjectionOutbox) => outbox.syncNext(async projection => {
        statuses.push(projection.status);
        return { runId: projection.runId, version: projection.version };
      }),
    });
    cleanups.push(() => opened.close());
    const run = (id: string, target = workspace) => opened.accept({
      requestId: id, runId: `task/example/2026/12/22/runs.ttl#${id}`, targetDeviceId: scope.deviceId, body: 'native',
      projection: { workspace: target, thread: `${scope.podIri}.data/task/example/index.ttl#thread${[ ...workdirs.keys() ].indexOf(target)}`, runner: `acp:${executor}`, createdAt: 1 },
    }, scope);
    return { root, launch, pod, statuses, text, run, opened };
  }

  it('waits for the owner, then finishes the same attempt in its own native session', async () => {
    const f = await device();
    const receipt = f.run('run_one');
    await f.pod.decide(0, receipt.attemptId, { code: 'wrong' });
    await f.pod.decide(1, receipt.attemptId, { code: GOOD_CODE });
    await vi.waitFor(() => expect(f.statuses.at(-1)).toBe('completed'), { timeout: 15_000 });
    expect(f.statuses).toContain('waiting_input');
    // The session opened before the sign-in was refused is loaded, not replaced.
    expect(f.text.join('')).toBe('loaded:native');
    expect(fs.readdirSync(path.join(f.root, 'private')).filter(name => name.startsWith('login-'))).toEqual([]);
    const stored = f.pod.published.map(approval => JSON.stringify(approval)).join('');
    expect(stored).not.toContain(GOOD_CODE);

    f.text.length = 0;
    f.run('run_two');
    await vi.waitFor(() => expect(f.text.join('')).toBe('loaded:native'), { timeout: 15_000 });
    expect(f.pod.published).toHaveLength(2);
  }, 40_000);

  it('asks once for two workspaces and keeps their native homes apart', async () => {
    const f = await device();
    const receipts = [ f.run('run_one'), f.run('run_two', otherWorkspace) ];
    await vi.waitFor(() => expect(f.statuses.filter(status => status === 'waiting_input')).toHaveLength(2), { timeout: 15_000 });
    // The status changes just before the request is published.
    await vi.waitFor(() => expect(f.pod.published).toHaveLength(1), { timeout: 10_000 });
    // Only the turn that published the request reads the answer, whichever turn that was.
    for (const receipt of receipts) await f.pod.decide(0, receipt.attemptId, { code: GOOD_CODE });
    await vi.waitFor(() => expect(f.statuses.filter(status => status === 'completed')).toHaveLength(2), { timeout: 15_000 });
    expect(f.pod.published).toHaveLength(1);

    const turns = f.launch.mock.calls.map(([ policy ]) => policy)
      .filter(policy => policy.workdir.includes('approved-workspace-'));
    const distinct = (values: (string | undefined)[]) => new Set(values).size;
    expect(distinct(turns.map(policy => policy.loginDir))).toBe(1);
    expect(distinct(turns.map(policy => policy.env.CLAUDE_CONFIG_DIR))).toBe(2);
    expect(distinct(turns.map(policy => policy.sessionDir))).toBe(2);
  }, 40_000);

  it('asks for each account by name and signs in to them separately', async () => {
    const f = await device({ [workspace]: '个人', [otherWorkspace]: '公司' });
    const receipts = [ f.run('run_one'), f.run('run_two', otherWorkspace) ];
    await vi.waitFor(() => expect(f.pod.published).toHaveLength(2), { timeout: 15_000 });
    const messages = [ 0, 1 ].map(index => f.pod.request(index).message);
    for (const account of [ '个人', '公司' ]) {
      expect(messages.filter(message => message.includes(`请登录“${account}”账号`))).toHaveLength(1);
    }
    const personal = messages.findIndex(message => message.includes('个人'));
    await f.pod.decide(personal, receipts[0].attemptId, { code: GOOD_CODE });
    await vi.waitFor(() => expect(f.statuses).toContain('completed'), { timeout: 15_000 });
    // One account's sign-in does not sign the other one in.
    expect(f.statuses.filter(status => status === 'completed')).toHaveLength(1);
    await f.pod.decide(1 - personal, receipts[1].attemptId, { code: GOOD_CODE });
    await vi.waitFor(() => expect(f.statuses.filter(status => status === 'completed')).toHaveLength(2), { timeout: 15_000 });
    const turns = f.launch.mock.calls.map(([ policy ]) => policy)
      .filter(policy => policy.workdir.includes('approved-workspace-'));
    expect(new Set(turns.map(policy => policy.loginDir)).size).toBe(2);
  }, 40_000);

  it('signs Codex in with the code the owner enters, once for both workspaces', async () => {
    const f = await device({}, 'codex');
    const receipts = [ f.run('run_one'), f.run('run_two', otherWorkspace) ];
    await vi.waitFor(() => expect(f.statuses.filter(status => status === 'waiting_input')).toHaveLength(2), { timeout: 15_000 });
    // Both turns can enter waiting_input before the sign-in request reaches the Pod.
    await vi.waitFor(() => expect(f.pod.published).toHaveLength(1), { timeout: 10_000 });
    expect(f.pod.request(0)).toMatchObject({ url: DEVICE_URL, userCode: USER_CODE });
    expect(f.pod.published[0].action).toBe('urn:xpod:acp:sign-in:codex');
    fs.writeFileSync(path.join(f.root, 'entered'), '');
    for (const receipt of receipts) await f.pod.decide(0, receipt.attemptId, {});
    await vi.waitFor(() => expect(f.statuses.filter(status => status === 'completed')).toHaveLength(2), { timeout: 15_000 });
    expect(f.pod.published).toHaveLength(1);
    const turns = f.launch.mock.calls.map(([ policy ]) => policy).filter(policy => policy.workdir.includes('approved-workspace-'));
    expect(new Set(turns.map(policy => policy.loginDir)).size).toBe(1);
    expect(new Set(turns.map(policy => policy.env.CODEX_HOME)).size).toBe(2);
    const loginPolicies = f.launch.mock.calls.map(([policy]) => policy)
      .filter(policy => policy.descriptor.args.includes('login'));
    expect(loginPolicies).toHaveLength(2);
    expect(loginPolicies.every(policy => policy.loginDir === undefined)).toBe(true);
    expect(new Set(loginPolicies.map(policy => policy.env.CODEX_HOME)).size).toBe(1);
    f.run('run_three');
    await vi.waitFor(() => expect(f.statuses.filter(status => status === 'completed')).toHaveLength(3), { timeout: 15_000 });
    expect(f.pod.published).toHaveLength(1);
    expect(f.launch.mock.calls.filter(([policy]) => policy.descriptor.args.includes('--device-auth'))).toHaveLength(1);
  }, 40_000);

  it('lets the other workspace ask for itself when the first request is declined', async () => {
    const f = await device();
    const receipts = [ f.run('run_one'), f.run('run_two', otherWorkspace) ];
    await vi.waitFor(() => expect(f.statuses.filter(status => status === 'waiting_input')).toHaveLength(2), { timeout: 15_000 });
    for (const receipt of receipts) await f.pod.decide(0, receipt.attemptId, { outcome: 'rejected' });
    await vi.waitFor(() => expect(f.pod.published).toHaveLength(2), { timeout: 15_000 });
    for (const receipt of receipts) await f.pod.decide(1, receipt.attemptId, { code: GOOD_CODE });
    await vi.waitFor(() => expect(f.statuses).toEqual(expect.arrayContaining([ 'failed', 'completed' ])), { timeout: 15_000 });
  }, 40_000);

  it('fails with the typed sign-in cause when the owner declines', async () => {
    const f = await device();
    const receipt = f.run('run_one');
    await f.pod.decide(0, receipt.attemptId, { outcome: 'rejected' });
    await vi.waitFor(() => expect(f.statuses.at(-1)).toBe('failed'), { timeout: 15_000 });
    expect(f.opened.failureReasonFor(receipt.runId, scope)).toBe('sign-in-required');
  }, 30_000);
});
