import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { saveCredentials } from '../../packages/xpod-client/src/credentials-store';
import { buildTaskCancelSparqlUpdate, buildTaskDispatchSparqlUpdate } from '../../packages/xpod-cli/src/commands/task';
import { PodChatKitStore } from '../../src/api/chatkit/pod-store';
import type { AgentProcessPolicy } from '../../src/api/runs/AgentProcessSupervisor';
import { AgentWorker, offeredTaskExecutionKey } from '../../src/api/runs/AgentWorker';
import { runAgentWorkerCommand } from '../../src/api/runs/AgentWorkerCommand';
import { readNativeAcpReviewDocument } from '../../src/api/runs/ApprovedNativeAcpReview';
import { generateTaskResourceId } from '../../src/api/tasks/store';
import { launchFixture } from '../helpers/fixtureAcpLaunch';
import { XpodTestStack } from '../helpers/XpodTestStack';
import { loginWithClientCredentials, setupAccount } from './helpers/solidAccount';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it.skipIf(process.platform === 'win32')('a CLI worker runs the tasks its owner offers from the Pod without a local API service', async () => {
  const directory = path.resolve('.test-data/agent-worker');
  await mkdir(directory, { recursive: true });
  const root = await realpath(await mkdtemp(path.join(directory, 'fixture-')));
  const stack = new XpodTestStack();
  let worker: AgentWorker | undefined;
  try {
    await stack.start('local', { runtimeRoot: path.join(root, 'pod'), transport: 'port', apiOpen: false, logLevel: 'warn' });
    const owner = await setupAccount(stack.baseUrl, 'agent-worker');
    if (!owner) throw new Error('Fixture could not provision Pod owner');
    const session = await loginWithClientCredentials(owner);
    vi.stubEnv('SOLID_HOME', path.join(root, 'solid'));
    saveCredentials({
      url: stack.baseUrl, webId: owner.webId, podUrl: owner.podUrl, authType: 'client_credentials',
      secrets: { clientId: owner.clientId, clientSecret: owner.clientSecret },
    });

    const bin = path.join(root, 'bin');
    const project = path.join(root, 'project');
    const later = path.join(root, 'later');
    await Promise.all([ bin, project, later ].map(entry => mkdir(entry)));
    const adapter = path.join(bin, 'claude-agent-acp');
    const cli = path.join(bin, 'claude');
    await writeFile(adapter, `#!${process.execPath}
// A released adapter is a Bun executable: with BUN_BE_BUN it acts as Bun instead.
if (process.argv.includes('--version')) { process.stdout.write(process.env.BUN_BE_BUN ? 'bun\\n' : '1.2.3\\n'); process.exit(0); }
process.argv.push('--loadable-session', '--replay-history', '--fixture-model', 'fixture-model');
require(${JSON.stringify(path.resolve('tests/fixtures/acp-echo-agent.js'))});
`);
    await writeFile(cli, '#!/bin/sh\nexit 0\n');
    await Promise.all([ adapter, cli ].map(entry => chmod(entry, 0o755)));

    const workerRoot = path.join(root, 'worker');
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    // The CLI starts the worker with this set.
    vi.stubEnv('BUN_BE_BUN', '1');
    await runAgentWorkerCommand([ 'allow', project, '--adapter', adapter, '--cli', cli, '--model', 'fixture-model' ], workerRoot);
    output.mockRestore();
    expect((await readNativeAcpReviewDocument(workerRoot))!.executors[0].version).toBe('1.2.3');
    const approvedAccount = async (...options: string[]) => {
      const print = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
      await runAgentWorkerCommand([ 'allow', project, ...options ], workerRoot).finally(() => print.mockRestore());
      return (await readNativeAcpReviewDocument(workerRoot))!.scopes[0].workspaces[0].account;
    };
    expect(await approvedAccount()).toBeUndefined();
    expect(await approvedAccount('--account', '公司')).toBe('公司');
    // Approving a directory again keeps its account until another one is named.
    expect(await approvedAccount()).toBe('公司');
    await expect(approvedAccount('--account', '../work')).rejects.toThrow('account name');
    expect(await approvedAccount('--account', 'default')).toBeUndefined();
    const approvedRoutine = async (...options: string[]) => {
      await approvedAccount(...options);
      return (await readNativeAcpReviewDocument(workerRoot))!.scopes[0].workspaces[0].routine;
    };
    // Every request goes to the owner until they choose otherwise.
    expect(await approvedRoutine()).toBeUndefined();
    const reading = await approvedRoutine('--routine', 'read');
    expect(reading).toMatchObject({ workspaceRead: true, readCommands: expect.arrayContaining([ 'cat', 'git' ]) });
    expect(reading).not.toHaveProperty('workspaceWrite');
    expect(await approvedRoutine('--routine', 'work')).toMatchObject({
      workspaceRead: true, workspaceWrite: true, testCommands: [ 'vitest run', 'tsc --noEmit' ],
    });
    expect(await approvedRoutine()).toMatchObject({ workspaceWrite: true });
    await expect(approvedRoutine('--routine', 'everything')).rejects.toThrow('Choose one of these routines');
    expect(await approvedRoutine('--routine', 'default')).toBeUndefined();
    const review = (await readNativeAcpReviewDocument(workerRoot))!;
    const workspace = review.scopes[0].workspaces[0].uri;
    expect(JSON.stringify(review)).not.toContain(owner.clientSecret);

    const patch = async (body: string) => {
      const response = await session.fetch(new URL('.data/task/index.ttl', owner.podUrl), {
        method: 'PATCH', headers: { 'Content-Type': 'application/sparql-update' }, body,
      });
      expect(response.ok, await response.text()).toBe(true);
    };
    const dispatch = async (input: Partial<Parameters<typeof buildTaskDispatchSparqlUpdate>[0]>) => {
      const update = buildTaskDispatchSparqlUpdate({
        instruction: 'say hello', workspace, executionDeviceId: review.deviceId, runner: 'acp:claude', targetAgentId: 'worker', ...input,
      });
      await patch(update);
      return `index.ttl#${/<#(task-[0-9a-f]{12})>/u.exec(update)![1]}`;
    };
    const pod = new PodChatKitStore({});
    const load = async (id: string) => pod.loadTask(id, await pod.createTrustedContext({
      webId: owner.webId, podUrl: owner.podUrl, fetch: session.fetch,
    }));
    // What LinX reads to offer a directory that never took a task.
    const announced = async () => {
      const response = await session.fetch(new URL('.data/worker/-/sparql', owner.podUrl), {
        method: 'POST', headers: { 'Content-Type': 'application/sparql-query', Accept: 'application/sparql-results+json' },
        body: `PREFIX udfs: <https://undefineds.co/ns#>
SELECT ?device ?workspace ?runner ?model WHERE {
  ?target a udfs:WorkerTarget ; udfs:executionDeviceId ?device ; udfs:workspace ?workspace ; udfs:runner ?runner .
  OPTIONAL { ?target udfs:model ?model . }
}`,
      });
      expect(response.ok).toBe(true);
      const { results } = await response.json() as { results: { bindings: Record<string, { value: string }>[] } };
      return results.bindings.map(row => [ row.device.value, row.workspace.value, row.runner.value, row.model?.value ].join(' ')).sort();
    };
    const executionOf = (id: string) => generateTaskResourceId(`task_${offeredTaskExecutionKey(id, review.deviceId)}`);

    const reports: string[] = [];
    const launch = vi.fn((policy: AgentProcessPolicy) => launchFixture({ ...policy, env: { HOME: policy.sessionDir } }));
    // Reading a finished conversation back also starts the adapter, so count the prompts it received.
    const prompts = () => [ ...new Set(launch.mock.calls.map(([ policy ]) => path.join(policy.sessionDir, 'fixture-methods'))) ]
      .filter(file => existsSync(file))
      .flatMap(file => readFileSync(file, 'utf8').split('\n').filter(method => method === 'session/prompt')).length;
    const open = () => AgentWorker.open({
      root: workerRoot, report: message => reports.push(message), supervisor: { launch }, executorRetryMs: 1_000,
      login: {
        issuer: stack.baseUrl, webId: owner.webId, podIri: owner.podUrl,
        readCredential: () => ({ clientId: owner.clientId, clientSecret: owner.clientSecret }),
      },
    });
    const pollUntil = (check: () => Promise<void>) => vi.waitFor(async () => {
      await worker!.poll();
      await check();
    }, { timeout: 30_000, interval: 300 });

    worker = await open();
    await expect(open()).rejects.toThrow('already running');
    await worker.poll();
    expect(await announced(), reports.join('\n')).toEqual([ `${review.deviceId} ${workspace} acp:claude fixture-model` ]);

    const first = await dispatch({ title: 'First', model: 'fixture-model', ownedPaths: [ 'src/a.ts', 'src/b.ts' ] });
    const second = await dispatch({ title: 'Second', dependsOnTaskIds: [ first ] });
    const elsewhere = await dispatch({ title: 'Elsewhere', executionDeviceId: 'another-device' });
    await worker.poll();
    expect(reports.join('\n')).toContain('Second is waiting for');
    await pollUntil(async () => expect((await load(first)).status, reports.join('\n')).toBe('completed'));
    const settled = await load(first);
    expect(settled).toMatchObject({ prompt: 'say hello', title: 'First', metadata: { executionDeviceId: review.deviceId } });
    expect(settled.notes).toContain('say hello');
    expect(settled.notes).toContain('src/b.ts');
    expect((await load(executionOf(first))).status).toBe('completed');
    expect(launch.mock.calls.some(([ policy ]) => policy.env.ANTHROPIC_MODEL === 'fixture-model')).toBe(true);
    await pollUntil(async () => expect((await load(second)).status).toBe('completed'));
    expect((await load(elsewhere)).status).toBe('active');
    expect(prompts()).toBe(2);

    // A restart sees the same Pod state and does not repeat finished work.
    await worker.close();
    worker = await open();
    await worker.poll();
    expect(prompts()).toBe(2);

    // The Pod announces a new task, so the worker does not sit out its whole pause.
    await worker.waitForTasks(20_000);
    await vi.waitFor(async () => {
      const quietSince = Date.now();
      await worker!.waitForTasks(3_000);
      expect(Date.now() - quietSince).toBeGreaterThan(2_500);
    }, { timeout: 20_000 });
    const pausedAt = Date.now();
    const pause = worker.waitForTasks(60_000).then(() => Date.now() - pausedAt);
    const wrongModel = await dispatch({ title: 'Wrong model', model: 'unapproved-model' });
    expect(await pause).toBeLessThan(15_000);
    const laterUri = new URL('workspaces/later/', owner.podUrl).href;
    const unapproved = await dispatch({ title: 'Later', workspace: laterUri });
    await pollUntil(async () => expect((await load(unapproved)).status).toBe('blocked'));
    expect((await load(unapproved)).notes).toContain('not approved');
    expect((await load(wrongModel)).notes).toContain('unapproved-model');
    const quiet = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    await runAgentWorkerCommand([ 'allow', later, '--workspace', laterUri ], workerRoot);
    quiet.mockRestore();
    await pollUntil(async () => expect((await load(unapproved)).status, reports.join('\n')).toBe('completed'));
    expect((await load(wrongModel)).status).toBe('blocked');

    // The same directory can be approved for Codex next to Claude.
    const codexEntry = path.join(root, 'app/node_modules/@agentclientprotocol/codex-acp/dist/index.js');
    const codexCli = path.join(bin, 'codex');
    await mkdir(path.dirname(codexEntry), { recursive: true });
    await writeFile(path.resolve(codexEntry, '../../package.json'), '{}');
    await writeFile(codexEntry, `
if (process.argv.includes('--version')) { process.stdout.write('codex-acp 1.2.3\\n'); process.exit(0); }
process.argv.push('--loadable-session', '--replay-history');
require(${JSON.stringify(path.resolve('tests/fixtures/acp-echo-agent.js'))});
`);
    const allowCodex = async (...options: string[]) => {
      const print = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
      await runAgentWorkerCommand([ 'allow', project, '--executor', 'codex', '--adapter', codexEntry, '--cli', codexCli,
        '--node', realpathSync.native(process.execPath), ...options ], workerRoot).finally(() => print.mockRestore());
    };
    await writeFile(codexCli, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await expect(allowCodex()).rejects.toThrow('is a script');
    await writeFile(codexCli, 'codex');
    const codexProxy = async () => (await readNativeAcpReviewDocument(workerRoot))!.executors.find(({ id }) => id === 'codex')?.proxy;
    await allowCodex('--account', '公司', '--proxy', 'http://127.0.0.1:7897');
    // Approving again keeps the proxy until it is changed or cleared, and a refused one changes nothing.
    await allowCodex();
    await expect(allowCodex('--proxy', 'http://user:secret@127.0.0.1:7897')).rejects.toThrow('without a user name, password');
    expect(await codexProxy()).toBe('http://127.0.0.1:7897');
    await allowCodex('--proxy', 'default');
    expect(await codexProxy()).toBeUndefined();
    await allowCodex('--proxy', 'http://127.0.0.1:7897');
    const both = (await readNativeAcpReviewDocument(workerRoot))!;
    expect(both.executors.map(({ id }) => id).sort()).toEqual([ 'claude', 'codex' ]);
    expect(both.scopes[0].workspaces.filter(entry => entry.uri === workspace).map(({ executor, account }) => [ executor, account ]))
      .toEqual([ [ 'claude', undefined ], [ 'codex', '公司' ] ]);
    const forCodex = await dispatch({ title: 'For Codex', runner: 'acp:codex' });
    await pollUntil(async () => expect((await load(forCodex)).status, reports.join('\n')).toBe('completed'));
    const everyTarget = [
      `${review.deviceId} ${laterUri} acp:claude fixture-model`,
      `${review.deviceId} ${workspace} acp:claude fixture-model`,
      `${review.deviceId} ${workspace} acp:codex `,
    ].sort();
    await pollUntil(async () => expect(await announced()).toEqual(everyTarget));
    const removal = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    await runAgentWorkerCommand([ 'remove', later ], workerRoot).finally(() => removal.mockRestore());
    await pollUntil(async () => expect(await announced()).toEqual(everyTarget.filter(entry => !entry.includes(laterUri))));
    const proxiesOf = (codex: boolean) => new Set(launch.mock.calls
      .filter(([ policy ]) => (policy.env.CODEX_PATH === codexCli) === codex).map(([ policy ]) => policy.proxy));
    expect(proxiesOf(true)).toEqual(new Set([ 'http://127.0.0.1:7897' ]));
    expect(proxiesOf(false)).toEqual(new Set([ undefined ]));

    // An executor that cannot start says so on the task, and takes it once it works again.
    const adapterContent = await readFile(codexEntry, 'utf8');
    await worker.close();
    await writeFile(codexEntry, 'process.exit(1);');
    worker = await open();
    const stranded = await dispatch({ title: 'Stranded', runner: 'acp:codex' });
    await pollUntil(async () => expect(await load(stranded)).toMatchObject({
      status: 'blocked', notes: 'acp:codex cannot start on this device',
    }));
    await writeFile(codexEntry, adapterContent);
    await pollUntil(async () => expect((await load(stranded)).status, reports.join('\n')).toBe('completed'));
    await pollUntil(async () => expect(await announced()).toContain(`${review.deviceId} ${workspace} acp:codex `));

    // Withdrawing the offer stops the work that is still waiting for the owner.
    const cancelled = await dispatch({ title: 'Cancelled', instruction: 'fixture-request-permission: write' });
    await pollUntil(async () => expect((await load(executionOf(cancelled))).status).toBe('active'));
    const approvals = async () => {
      const response = await session.fetch(new URL('.data/approvals/-/sparql', owner.podUrl), {
        method: 'POST', headers: { 'Content-Type': 'application/sparql-query', Accept: 'application/sparql-results+json' },
        body: 'PREFIX udfs: <https://undefineds.co/ns#> SELECT ?status WHERE { ?approval a udfs:ApprovalRequest ; udfs:status ?status . }',
      });
      const { results } = await response.json() as { results: { bindings: Record<string, { value: string }>[] } };
      return results.bindings.map(row => row.status.value);
    };
    await pollUntil(async () => expect(await approvals()).toEqual([ 'pending' ]));
    await patch(buildTaskCancelSparqlUpdate({ taskId: cancelled.split('#')[1], reason: 'No longer needed' }));
    await pollUntil(async () => expect((await load(executionOf(cancelled))).status, reports.join('\n')).toBe('cancelled'));
    // Its question goes with it instead of waiting for an answer nobody uses.
    await pollUntil(async () => expect(await approvals()).toEqual([ 'cancelled' ]));

    // The Codex fixture offers no ACP model state, even when the device approves the requested model.
    await allowCodex('--model', 'fixture-model');
    const beforeUnconfirmed = prompts();
    const unconfirmed = await dispatch({ title: 'Unconfirmed model', runner: 'acp:codex', model: 'fixture-model' });
    await pollUntil(async () => expect((await load(unconfirmed)).status, reports.join('\n')).toBe('failed'));
    expect((await load(executionOf(unconfirmed))).status).toBe('failed');
    expect(prompts()).toBe(beforeUnconfirmed);

    expect(await readFile(path.join(workerRoot, 'native-acp-review.json'), 'utf8')).not.toContain(owner.clientSecret);
    expect(reports.join('\n')).not.toContain(owner.clientSecret);
  } finally {
    await worker?.close();
    await stack.stop();
  }
}, 180_000);
