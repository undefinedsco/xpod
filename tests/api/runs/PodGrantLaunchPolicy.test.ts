import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkerAction } from '@undefineds.co/models';
import type { AgentProcessPolicy } from '../../../src/api/runs/AgentProcessSupervisor';
import type { AcpRunnerType } from '../../../src/api/runs/AgentRuntimeTypes';
import { createReviewedAcpInstallation } from '../../../src/api/runs/createReviewedAcpInstallation';
import type { AcpPermissionRequest } from '../../../src/api/chatkit/runtime/AcpAgentRuntime';
import { parseRoutineWorkspaceScope, type RoutineWorkspaceScope } from '../../../src/api/runs/RoutineWorkspaceApprovals';
import { launchFixture, reviewedClaudeFixture } from '../../helpers/fixtureAcpLaunch';

const testData = path.join(process.cwd(), '.test-data', 'pod-grant-launch-policy');
const scope = { webId: 'https://example.test/owner#me', podIri: 'https://example.test/pod/', deviceId: 'mini' };
const workspaceIri = `${scope.podIri}work/`;
const context = { auth: { type: 'solid', webId: scope.webId, authorizedPodUrl: scope.podIri } };
const HARNESSES: readonly AcpRunnerType[] = [ 'agy', 'claude', 'codex', 'dsh' ];

const grant = (patch: Record<string, unknown> = {}) => ({
  iri: `${scope.podIri}settings/autonomy/grants/g1.ttl`, target: workspaceIri, action: WorkerAction.READ,
  effect: 'allow', decisionBy: scope.webId, decisionRole: 'human', riskCeiling: 'low', revokedAt: null, ...patch,
});

describe.skipIf(process.platform === 'win32').each(HARNESSES)('Pod grants and the device ceiling in an ACP launch of %s', harness => {
  let root: string;

  beforeEach(() => {
    fs.mkdirSync(testData, { recursive: true });
    root = fs.mkdtempSync(path.join(testData, 'run-'));
  });
  afterEach(() => {
    fs.rmSync(testData, { recursive: true, force: true });
  });

  /** One turn that asks to run `command`; reports whether the owner was asked and whether the command ran. */
  async function turn(input: {
    command: string; routine?: RoutineWorkspaceScope; repository?: string; rows?: unknown[] | Error | 'hang'; uncertified?: boolean; withGrantStore?: boolean;
  }) {
    const workdir = path.join(root, 'workspace');
    fs.mkdirSync(workdir, { recursive: true });
    const launch = vi.fn(async (policy: AgentProcessPolicy) => {
      const launched = await launchFixture({ ...policy, env: { ...policy.env, HOME: policy.sessionDir } });
      return input.uncertified ? { ...launched, evidence: { ...launched.evidence, canaryReadDenied: false as unknown as true } } : launched;
    });
    const requestPermission = vi.fn(async (_request: AcpPermissionRequest) => ({ outcome: 'cancelled' as const }));
    const fixture = reviewedClaudeFixture(root).reviewed;
    const listAutonomyGrants = vi.fn(async (..._args: unknown[]) => {
      if (input.rows instanceof Error) throw input.rows;
      if (input.rows === 'hang') return new Promise<never>(() => undefined);
      return input.rows ?? [];
    });
    const installed = await createReviewedAcpInstallation({
      storageRoot: path.join(root, 'private'),
      // The same reviewed fixture client stands in for each harness: the policy must not care which one it is.
      executors: [{ ...fixture, id: harness, probe: async (...args) => ({ ...(await fixture.probe(...args)), id: harness }) }],
      resolveWorkspace: async () => ({ workdir, ...(input.routine && { routine: input.routine }), ...(input.repository && { repository: input.repository }) }),
      resolveContext: async () => context,
      supervisor: { launch },
      ...(input.withGrantStore === false ? {} : { podGrants: { listAutonomyGrants } }),
    });
    try {
      expect(installed.registry.hasProbedRuntime(harness)).toBe(true);
      for await (const _event of installed.registry.start({
        runId: 'run-1', threadId: 'thread-1', prompt: `fixture-request-command:${input.command}`, conversation: [], context,
        config: { workspace: workspaceIri, runner: { type: harness, protocol: 'acp' } },
        localExecution: { scope, requestId: 'request-1', attemptId: 'attempt-1', permissionBridge: { requestPermission } },
      })) { /* drain */ }
      return {
        asked: requestPermission.mock.calls.length,
        ran: fs.existsSync(path.join(workdir, 'fixture-approval-effect')),
        reads: listAutonomyGrants.mock.calls.length,
      };
    } finally {
      await installed.close?.();
    }
  }

  const routine = parseRoutineWorkspaceScope({ readCommands: [ 'git' ] });
  const status = 'git status --short';

  it('answers without asking only when the device ceiling and a Pod grant both allow it', async () => {
    expect(await turn({ command: status, routine, rows: [ grant() ] })).toMatchObject({ asked: 0, ran: true, reads: 1 });
  });

  it('asks when the owner declared a device ceiling but the Pod holds no grant', async () => {
    expect(await turn({ command: status, routine, rows: [] })).toMatchObject({ asked: 1, ran: false });
  });

  const repository = `${scope.podIri}.data/repositories/repo-1.ttl`;

  it('judges a task of a repository by the grant for the repository', async () => {
    expect(await turn({ command: status, routine, repository, rows: [ grant({ target: repository }) ] })).toMatchObject({ asked: 0, ran: true, reads: 1 });
  });

  it('does not take a grant for the workspace of a copy as a grant for its repository', async () => {
    expect(await turn({ command: status, routine, repository, rows: [ grant() ] })).toMatchObject({ asked: 1, ran: false });
  });

  it('asks when the repository holds a deny beside the allow', async () => {
    const rows = [ grant({ target: repository }), grant({ iri: 'g2', target: repository, effect: 'deny' }) ];
    expect(await turn({ command: status, routine, repository, rows })).toMatchObject({ asked: 1, ran: false });
  });

  it('asks when the Pod grants it but the device declared no ceiling', async () => {
    expect(await turn({ command: status, rows: [ grant() ] })).toMatchObject({ asked: 1, ran: false, reads: 0 });
  });

  it('asks when no Pod grant source was given at all', async () => {
    expect(await turn({ command: status, routine, rows: [ grant() ], withGrantStore: false })).toMatchObject({ asked: 1, ran: false });
  });

  it('asks outside the program hard boundary even with both allowing everything', async () => {
    const wide = parseRoutineWorkspaceScope({ readCommands: [ 'git' ], workspaceWrite: true });
    const rows = [ grant(), grant({ action: WorkerAction.EDIT, riskCeiling: 'high' }) ];
    expect(await turn({ command: 'git push origin HEAD', routine: wide, rows })).toMatchObject({ asked: 1, ran: false });
  });

  it('asks when the sandbox was not proven for this launch', async () => {
    expect(await turn({ command: status, routine, rows: [ grant() ], uncertified: true })).toMatchObject({ asked: 1, ran: false });
  });

  it.each([
    ['a deny beside the allow', [ grant(), grant({ iri: 'g2', effect: 'deny' }) ]],
    ['a revoked grant', [ grant({ revokedAt: new Date() }) ]],
    ['a grant for another target', [ grant({ target: `${scope.podIri}other/` }) ]],
    ['a grant decided by someone else', [ grant({ decisionBy: 'https://example.test/other#me' }) ]],
    ['a secretary decision', [ grant({ decisionRole: 'secretary' }) ]],
    ['a document that cannot be parsed', [ grant({ target: undefined }) ]],
  ])('asks with %s', async (_label, rows) => {
    expect(await turn({ command: status, routine, rows })).toMatchObject({ asked: 1, ran: false });
  });

  it('asks when the Pod cannot be read or does not answer in time', async () => {
    expect(await turn({ command: status, routine, rows: new Error('Pod unreachable') })).toMatchObject({ asked: 1, ran: false });
  }, 30_000);
});
