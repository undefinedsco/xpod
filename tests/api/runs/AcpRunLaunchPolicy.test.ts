import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PATH_FALLBACK, type AgentProcessPolicy } from '../../../src/api/runs/AgentProcessSupervisor';
import type { AgentRuntimeEvent } from '../../../src/api/runs/AgentRuntimeTypes';
import { createReviewedAcpInstallation, type ReviewedAcpExecutor } from '../../../src/api/runs/createReviewedAcpInstallation';
import { prepareDshRun } from '../../../src/api/runs/DshRunConfiguration';
import type { RunExecutionInput } from '../../../src/api/runs/RunExecutionBackend';
import { launchFixture, reviewedClaudeFixture } from '../../helpers/fixtureAcpLaunch';

const testData = path.join(process.cwd(), '.test-data', 'acp-run-launch-policy');
const scope = { webId: 'https://example.test/owner#me', podIri: 'https://example.test/pod/', deviceId: 'mini' };
const context = { auth: { type: 'solid', webId: scope.webId, authorizedPodUrl: scope.podIri } };
const superAgentControl = {
  agentRole: 'superagent', podUrl: scope.podIri, gatewayUrl: 'http://127.0.0.1:41002',
  credentialFile: '/opt/xpod/control/credential', runId: 'run-1',
  cliBinDir: '/opt/xpod/bin', cliReadOnlyPaths: [ '/opt/xpod/bin', '/opt/xpod/dist' ],
} as const;
const modelAccess = { baseUrl: 'http://127.0.0.1:41001/v1', token: 'fake-run-token', model: 'deepseek-fake' };

describe.skipIf(process.platform === 'win32')('ACP Run launch policy', () => {
  let root: string;

  beforeEach(() => {
    fs.mkdirSync(testData, { recursive: true });
    root = fs.mkdtempSync(path.join(testData, 'run-'));
  });

  afterEach(() => {
    fs.rmSync(testData, { recursive: true, force: true });
  });

  /** Runs one turn and returns the policies launched for it, without the installation probe. */
  async function launchTurn(localExecution: Partial<NonNullable<RunExecutionInput['localExecution']>>,
    patch: Partial<ReviewedAcpExecutor> = {}, prompt = 'hello', threadId = 'thread-1'): Promise<{ policies: AgentProcessPolicy[]; events: AgentRuntimeEvent[] }> {
    const workdir = path.join(root, 'workspace');
    fs.mkdirSync(workdir, { recursive: true });
    // The fixture agent keeps its session under HOME, which the real supervisor provides.
    const launch = vi.fn((policy: AgentProcessPolicy) => launchFixture({ ...policy, env: { ...policy.env, HOME: policy.sessionDir } }));
    const installed = await createReviewedAcpInstallation({
      storageRoot: path.join(root, 'private'), executors: [{ ...reviewedClaudeFixture(root).reviewed, ...patch }],
      resolveWorkspace: async () => ({ workdir }), resolveContext: async () => context, supervisor: { launch },
    });
    try {
      expect(installed.registry.hasProbedRuntime('claude')).toBe(true);
      launch.mockClear();
      const events: AgentRuntimeEvent[] = [];
      for await (const event of installed.registry.start({
        runId: 'run-1', threadId, prompt, conversation: [], context,
        config: { workspace: `${scope.podIri}work/`, runner: { type: 'claude', protocol: 'acp' } },
        localExecution: { scope, requestId: 'request-1', attemptId: 'attempt-1', ...localExecution },
      })) events.push(event);
      return { policies: launch.mock.calls.map(([ policy ]) => policy), events };
    } finally {
      await installed.close?.();
    }
  }

  it('gives a SuperAgent the command, its files and the system PATH', async () => {
    const { policies } = await launchTurn({ superAgentControl });
    expect(policies).toHaveLength(1);
    expect(policies[0]!.env.PATH).toBe(`/opt/xpod/bin:${PATH_FALLBACK}`);
    expect(policies[0]!.readOnlyPaths).toEqual(expect.arrayContaining([
      ...superAgentControl.cliReadOnlyPaths, superAgentControl.credentialFile,
    ]));
    expect(policies[0]!.envAllowlist).toEqual(expect.arrayContaining([ 'CLAUDE_CONFIG_DIR', 'XPOD_AGENT_CREDENTIAL_FILE', 'PATH' ]));
    expect(policies[0]!.directLoopback).toBe(true);
  });

  it('gives a worker neither the command nor the control environment', async () => {
    const { policies } = await launchTurn({});
    expect(policies).toHaveLength(1);
    expect(Object.keys(policies[0]!.env).filter(key => key.startsWith('XPOD_') || key === 'PATH')).toEqual([]);
    expect(policies[0]!.readOnlyPaths).toEqual([]);
    // A vendor-signed worker uses no loopback service, so the host proxy settings stay as they are.
    expect(policies[0]!.directLoopback).toBe(false);
  });

  it('puts no Run secret in the launch environment of a DSH SuperAgent', async () => {
    const { policies } = await launchTurn({ modelAccess, superAgentControl }, { prepareRun: prepareDshRun });
    expect(policies).toHaveLength(1);
    expect(policies[0]!.env).toMatchObject({ DSH_HOME: path.join(policies[0]!.sessionDir, '.dsh') });
    expect(JSON.stringify([ policies[0]!.env, policies[0]!.descriptor.args ])).not.toContain(modelAccess.token);
    expect(Object.keys(policies[0]!.env).filter(name => /KEY|PASSWORD|SECRET|TOKEN/iu.test(name))).toEqual([]);
  });

  it('gives a DSH worker model access but no control', async () => {
    const { policies } = await launchTurn({ modelAccess }, { prepareRun: prepareDshRun });
    expect(Object.keys(policies[0]!.env).filter(name => name.startsWith('XPOD_'))).toEqual([]);
    expect(policies[0]!.readOnlyPaths).toEqual([]);
    expect(policies[0]!.directLoopback).toBe(true);
  });

  it('prepares the private native home and allows the returned environment', async () => {
    const prepareRun = vi.fn(async () => ({ FAKE_RUN_VALUE: 'fake-value' }));
    const { policies } = await launchTurn({ modelAccess }, { prepareRun });
    expect(policies).toHaveLength(1);
    expect(prepareRun).toHaveBeenCalledWith(policies[0]!.sessionDir, modelAccess);
    expect(policies[0]!.env.FAKE_RUN_VALUE).toBe('fake-value');
    expect(policies[0]!.envAllowlist).toContain('FAKE_RUN_VALUE');
  });

  it('keeps a worker out of the native home a SuperAgent loads', async () => {
    const prepareRun = vi.fn(async (_home: string) => ({}));
    await launchTurn({ modelAccess, attemptId: 'worker' }, { prepareRun });
    await launchTurn({ modelAccess, attemptId: 'superagent', superAgentControl }, { prepareRun });
    const homes = prepareRun.mock.calls.map(([ home ]) => home);
    expect(homes).toHaveLength(2);
    expect(new Set(homes).size).toBe(2);
  });

  it('answers routine workspace commands itself and asks the owner for everything else', async () => {
    const requestPermission = vi.fn(async () => ({ outcome: 'cancelled' as const }));
    const permissionBridge = { requestPermission };
    const effect = path.join(root, 'workspace', 'fixture-approval-effect');

    await launchTurn({ permissionBridge }, {}, 'fixture-request-command:git status --short');
    expect(requestPermission).not.toHaveBeenCalled();
    expect(fs.readFileSync(effect, 'utf8')).toBe('approved once');

    fs.rmSync(effect);
    await launchTurn({ permissionBridge, attemptId: 'attempt-2' }, {}, 'fixture-request-command:git push origin HEAD');
    expect(requestPermission).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(effect)).toBe(false);
  });

  it('gives every conversation of a run-provisioned executor its own home, so their Runs can run at once', async () => {
    const prepareRun = vi.fn(async (_home: string) => ({}));
    await launchTurn({ modelAccess, attemptId: 'first' }, { prepareRun }, 'hello', 'thread-1');
    await launchTurn({ modelAccess, attemptId: 'other' }, { prepareRun }, 'hello', 'thread-2');
    await launchTurn({ modelAccess, attemptId: 'continued' }, { prepareRun }, 'hello', 'thread-1');
    const [ first, other, continued ] = prepareRun.mock.calls.map(([ home ]) => home);
    expect(other).not.toBe(first);
    // A conversation keeps its home, and with it the native session it continues.
    expect(continued).toBe(first);
  });

  it('keeps one workspace home, with its login, for an executor that does not provision Runs', async () => {
    const { policies: first } = await launchTurn({ attemptId: 'first' }, {}, 'hello', 'thread-1');
    const { policies: other } = await launchTurn({ attemptId: 'other' }, {}, 'hello', 'thread-2');
    expect(other[0]!.sessionDir).toBe(first[0]!.sessionDir);
  });

  it('does not start an executor that needs model access without it', async () => {
    const prepareRun = vi.fn(async () => ({}));
    const { policies, events } = await launchTurn({}, { prepareRun });
    expect(policies).toEqual([]);
    expect(prepareRun).not.toHaveBeenCalled();
    expect(events).toMatchObject([{ type: 'error' }]);
  });
});
