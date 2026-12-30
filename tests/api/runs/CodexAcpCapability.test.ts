import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { codexAcpDescriptor, type ReviewedCodexAcpBundle } from '../../../src/api/runs/CodexAcpCapability';
import { createReviewedAcpInstallation, reviewedCodexAcpExecutor } from '../../../src/api/runs/createReviewedAcpInstallation';
import type { AgentProcessPolicy } from '../../../src/api/runs/AgentProcessSupervisor';
import { launchFixture } from '../../helpers/fixtureAcpLaunch';

// Synthetic files only: this proves the reviewed-inventory contract, not a real Codex installation.
const fixtures = path.join(process.cwd(), '.test-data/codex-acp-capability');
fs.mkdirSync(fixtures, { recursive: true });
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(fixtures, 'probe-')));

afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

function pin(executable: string, content?: string) {
  if (content !== undefined) {
    fs.mkdirSync(path.dirname(executable), { recursive: true });
    fs.writeFileSync(executable, content, { mode: 0o755 });
  }
  return { executable, sha256: createHash('sha256').update(fs.readFileSync(executable)).digest('hex') };
}

function bundle(name: string, node?: string): ReviewedCodexAcpBundle & { packageRoot: string } {
  const packageRoot = path.join(root, name, 'node_modules', '@agentclientprotocol', 'codex-acp');
  fs.mkdirSync(packageRoot, { recursive: true });
  fs.writeFileSync(path.join(packageRoot, 'package.json'), '{}');
  return {
    packageRoot,
    node: node ? pin(node) : pin(path.join(root, name, 'bin', 'node'), 'node'),
    entry: pin(path.join(packageRoot, 'dist', 'index.js'),
      `process.argv.push('--loadable-session');\nrequire(${JSON.stringify(path.resolve('tests/fixtures/acp-echo-agent.js'))});\n`),
    cli: pin(path.join(root, name, 'bin', 'codex'), 'codex'),
    version: '@agentclientprotocol/codex-acp 2.16.1',
  };
}

describe('reviewed Codex ACP entry point', () => {
  it('pins node, the adapter and the official CLI and runs exactly those files', () => {
    const { packageRoot, ...reviewed } = bundle('descriptor');
    const executor = reviewedCodexAcpExecutor(reviewed);
    const descriptor = executor.resolveDescriptor();
    const entry = fs.realpathSync.native(reviewed.entry.executable);
    expect(descriptor).toEqual({
      id: 'codex-acp', executable: reviewed.node.executable, sha256: reviewed.node.sha256, args: [ entry ],
      version: { args: [ entry, '--version' ], expected: reviewed.version }, companions: [ reviewed.entry, reviewed.cli ],
    });
    expect(executor.readOnlyPaths).toEqual([ path.join(packageRoot, 'package.json') ]);
    expect(executor.loginArgs).toEqual([ entry, 'cli', 'login', '--device-auth' ]);
    expect(executor.rejectSessionMcp).toBe(true);
    const env = executor.nativeEnvironment!('/home', descriptor, '/login');
    expect(env).toMatchObject({ CODEX_HOME: '/home/.codex', CODEX_PATH: reviewed.cli.executable, INITIAL_AGENT_MODE: 'read-only' });
    expect(env.CODEX_CA_CERTIFICATE).toBe(process.platform === 'darwin' ? '/etc/ssl/cert.pem' : undefined);
  });

  it('refuses incomplete or ambiguous inventories', () => {
    const { packageRoot: _, ...reviewed } = bundle('invalid');
    const { node, entry, cli } = reviewed;
    expect(() => codexAcpDescriptor({ ...reviewed, cli: { ...cli, executable: 'codex' } })).toThrow('absolute');
    expect(() => codexAcpDescriptor({ ...reviewed, cli: { ...cli, sha256: 'bad' } })).toThrow('digest');
    expect(() => codexAcpDescriptor({ ...reviewed, version: 'one\ntwo' })).toThrow('version');
    expect(() => codexAcpDescriptor({ ...reviewed, cli: node })).toThrow('distinct');
    expect(() => codexAcpDescriptor({ ...reviewed, entry: cli, cli: entry })).toThrow('dist/index.js');
  });

  it('accepts only a ChatGPT login as signed in', () => {
    const { verify } = reviewedCodexAcpExecutor(bundle('status')).loginStatus!;
    const status = (code: number, stderr: string) => () => verify({ code, stdout: '', stderr }, {});
    expect(status(0, 'WARNING: fixture\nLogged in using ChatGPT\n')).not.toThrow();
    for (const refused of [
      status(1, 'Not logged in\n'), status(1, 'Logged in using ChatGPT\n'), status(0, ''),
      status(0, 'Logged in using an API key - fixture-secret\n'),
    ]) expect(refused).toThrow('no ChatGPT login');
  });

  it.skipIf(process.platform === 'win32')('is probed with its own prepared home and without a login', async () => {
    const reviewed = bundle('probe', fs.realpathSync.native(process.execPath));
    const configs: string[] = [];
    const installation = await createReviewedAcpInstallation({
      storageRoot: path.join(root, 'private'), executors: [ reviewedCodexAcpExecutor(reviewed) ],
      resolveWorkspace: async () => undefined, resolveContext: async () => undefined,
      supervisor: { launch: async (policy: AgentProcessPolicy) => {
        configs.push(fs.readFileSync(path.join(policy.env.CODEX_HOME, 'config.toml'), 'utf8'));
        expect(fs.existsSync(path.join(policy.env.CODEX_HOME, 'auth.json'))).toBe(false);
        return launchFixture({ ...policy, env: { ...policy.env, HOME: policy.sessionDir } });
      } },
    });
    try {
      expect(configs).toHaveLength(1);
      expect(installation.registry.hasProbedRuntime('codex')).toBe(true);
    } finally {
      await installation.close?.();
    }
  });
});
