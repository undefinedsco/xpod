import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { vi, type Mock } from 'vitest';
import { saveCredentials } from '../../../packages/xpod-client/src/credentials-store';
import { PodChatKitStore } from '../../../src/api/chatkit/pod-store';
import { AgentWorker, offeredTaskExecutionKey } from '../../../src/api/runs/AgentWorker';
import type { AgentProcessLaunch, AgentProcessPolicy } from '../../../src/api/runs/AgentProcessSupervisor';
import { runAgentWorkerCommand } from '../../../src/api/runs/AgentWorkerCommand';
import { readNativeAcpReviewDocument } from '../../../src/api/runs/ApprovedNativeAcpReview';
import { generateTaskResourceId } from '../../../src/api/tasks/store';
import { launchFixture } from '../../helpers/fixtureAcpLaunch';
import { XpodTestStack } from '../../helpers/XpodTestStack';
import { loginWithClientCredentials, setupAccount } from './solidAccount';

export type FixtureHarness = 'claude' | 'codex';

/** A temporary Pod, a signed-in owner and the reviewed fake ACP executors of the worker integration tests. */
export interface WorkerFixture {
  root: string;
  stack: XpodTestStack;
  owner: NonNullable<Awaited<ReturnType<typeof setupAccount>>>;
  session: Awaited<ReturnType<typeof loginWithClientCredentials>>;
  workerRoot: string;
  reports: string[];
  launch: Mock<[ AgentProcessPolicy ], Promise<AgentProcessLaunch>>;
  /** Registers the repository with the harness executors pinned to the fixture adapters. */
  registerRepository(source: string, harnesses: FixtureHarness[], extra?: string[]): Promise<string>;
  /** Writes the dispatch SPARQL the CLI builds and returns the task id. */
  patch(body: string): Promise<void>;
  openWorker(options?: Partial<Omit<Parameters<typeof AgentWorker.open>[0], 'root' | 'login' | 'report'>>): Promise<AgentWorker>;
  load(id: string): Promise<Awaited<ReturnType<PodChatKitStore['loadTask']>>>;
  executionOf(id: string, deviceId: string): string;
  deviceId(): Promise<string>;
  stop(): Promise<void>;
}

export async function startWorkerFixture(label: string): Promise<WorkerFixture> {
  const directory = path.resolve('.test-data/worker-managed');
  await mkdir(directory, { recursive: true });
  const root = await realpath(await mkdtemp(path.join(directory, `${label}-`)));
  const stack = new XpodTestStack();
  await stack.start('local', { runtimeRoot: path.join(root, 'pod'), transport: 'port', apiOpen: false, logLevel: 'warn' });
  const owner = await setupAccount(stack.baseUrl, `wm-${label}`.slice(0, 20));
  if (!owner) throw new Error('Fixture could not provision Pod owner');
  const session = await loginWithClientCredentials(owner);
  vi.stubEnv('SOLID_HOME', path.join(root, 'solid'));
  saveCredentials({
    url: stack.baseUrl, webId: owner.webId, podUrl: owner.podUrl, authType: 'client_credentials',
    secrets: { clientId: owner.clientId, clientSecret: owner.clientSecret },
  });
  // The CLI starts the worker with this set.
  vi.stubEnv('BUN_BE_BUN', '1');

  const bin = path.join(root, 'bin');
  await mkdir(bin);
  const echo = JSON.stringify(path.resolve('tests/fixtures/acp-echo-agent.js'));
  const claudeAdapter = path.join(bin, 'claude-agent-acp');
  const claudeCli = path.join(bin, 'claude');
  await writeFile(claudeAdapter, `#!${process.execPath}
if (process.argv.includes('--version')) { process.stdout.write(process.env.BUN_BE_BUN ? 'bun\\n' : '1.2.3\\n'); process.exit(0); }
process.argv.push('--loadable-session', '--replay-history', '--fixture-model', 'fixture-model');
require(${echo});
`);
  await writeFile(claudeCli, '#!/bin/sh\nexit 0\n');
  const codexEntry = path.join(root, 'app/node_modules/@agentclientprotocol/codex-acp/dist/index.js');
  const codexCli = path.join(bin, 'codex');
  await mkdir(path.dirname(codexEntry), { recursive: true });
  await writeFile(path.resolve(codexEntry, '../../package.json'), '{}');
  await writeFile(codexEntry, `
if (process.argv.includes('--version')) { process.stdout.write('codex-acp 1.2.3\\n'); process.exit(0); }
process.argv.push('--loadable-session', '--replay-history', '--fixture-model', 'fixture-model');
require(${echo});
`);
  await writeFile(codexCli, 'codex');
  await Promise.all([ claudeAdapter, claudeCli ].map(entry => chmod(entry, 0o755)));

  const workerRoot = path.join(root, 'worker');
  const reports: string[] = [];
  const launch = vi.fn((policy: AgentProcessPolicy) => launchFixture({ ...policy, env: { HOME: policy.sessionDir } }));
  const quiet = async <T>(run: () => Promise<T>): Promise<T> => {
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try { return await run(); } finally { output.mockRestore(); }
  };
  const pod = new PodChatKitStore({});
  const fixture: WorkerFixture = {
    root, stack, owner, session, workerRoot, reports, launch,
    async registerRepository(source, harnesses, extra = []) {
      for (const harness of harnesses) {
        const files = harness === 'claude'
          ? [ '--adapter', claudeAdapter, '--cli', claudeCli, '--model', 'fixture-model' ]
          : [ '--adapter', codexEntry, '--cli', codexCli, '--node', realpathSync.native(process.execPath) ];
        await quiet(() => runAgentWorkerCommand([ 'repo', 'add', source, '--harness', harness, ...files, ...(harness === harnesses.at(-1) ? extra : []) ], workerRoot));
      }
      const registered = JSON.parse(execFileSync('cat', [ path.join(workerRoot, 'work-copy-repositories.json') ], { encoding: 'utf8' }));
      return registered.repositories.find((entry: { sourceDirectory: string }) => entry.sourceDirectory === realpathSync.native(source)).resource;
    },
    async patch(body) {
      const response = await session.fetch(new URL('.data/task/index.ttl', owner.podUrl), {
        method: 'PATCH', headers: { 'Content-Type': 'application/sparql-update' }, body,
      });
      if (!response.ok) throw new Error(await response.text());
    },
    openWorker(options = {}) {
      return AgentWorker.open({
        executorRetryMs: 1_000, supervisor: { launch }, ...options,
        root: workerRoot, report: message => reports.push(message),
        login: {
          issuer: stack.baseUrl, webId: owner.webId, podIri: owner.podUrl,
          readCredential: () => ({ clientId: owner.clientId, clientSecret: owner.clientSecret }),
        },
      });
    },
    async load(id) {
      return pod.loadTask(id, await pod.createTrustedContext({ webId: owner.webId, podUrl: owner.podUrl, fetch: session.fetch }));
    },
    executionOf: (id, deviceId) => generateTaskResourceId(`task_${offeredTaskExecutionKey(id, deviceId)}`),
    async deviceId() {
      return (await readNativeAcpReviewDocument(workerRoot))!.deviceId;
    },
    async stop() {
      await stack.stop();
    },
  };
  return fixture;
}

/** The git environment of the tests: no global configuration, a fixed identity. */
export function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd, encoding: 'utf8',
    env: {
      PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x',
    },
  }).trim();
}
