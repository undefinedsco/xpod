import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AcpPermissionBridge, AcpPermissionRequest } from '../../src/api/chatkit/runtime/AcpAgentRuntime';
import {
  describeRoutineApproval,
  parseRoutineWorkspaceScope,
  routineGrantActions,
  withOwnedPathsPolicy,
  withReadOnlyWorkerPolicy,
  withRoutineWorkspaceApprovals,
  type PodGrantCheck,
  type RoutineGrant,
  type RoutineWorkspaceRoots,
  type RoutineWorkspaceScope,
} from '../../src/api/runs/RoutineWorkspaceApprovals';

let base: string;
let roots: RoutineWorkspaceRoots;

beforeAll(async () => {
  await mkdir(path.join(process.cwd(), '.test-data'), { recursive: true });
  base = await realpath(await mkdtemp(path.join(process.cwd(), '.test-data', 'pod-grant-bridge-')));
  await mkdir(path.join(base, 'workspace', 'src'), { recursive: true });
  await mkdir(path.join(base, 'workspace', 'node_modules', '.bin'), { recursive: true });
  await mkdir(path.join(base, 'home', 'tmp'), { recursive: true });
  await writeFile(path.join(base, 'workspace', 'src', 'a.ts'), 'export {};\n');
  await writeFile(path.join(base, 'workspace', 'node_modules', '.bin', 'vitest'), '');
  roots = { workspace: path.join(base, 'workspace'), scratch: path.join(base, 'home', 'tmp') };
});

afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

const options = [
  { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
] as AcpPermissionRequest['options'];
const request = (toolCall: unknown, outerSandbox = true): AcpPermissionRequest =>
  ({ sessionId: 's', requestId: 1, toolCall, options, ...(outerSandbox && { outerSandbox: true as const }) });
const bash = (command: string) => ({ toolCallId: 'call-1', title: 'bash', kind: 'other', rawInput: { description: 'd', command } });
const write = () => ({ toolCallId: 'call-2', title: 'write', kind: 'other', rawInput: { file_path: 'src/b.ts', content: 'x' } });
const read = () => ({ toolCallId: 'call-3', title: 'read', kind: 'other', rawInput: { file_path: 'src/a.ts' } });
const test = () => bash('node_modules/.bin/vitest run');

const everything = parseRoutineWorkspaceScope({
  workspaceWrite: true, workspaceRead: true, readCommands: [ 'ls', 'git' ], testCommands: [ 'vitest run' ], superagentControl: true,
});
const allowed = { outcome: 'selected', optionId: 'allow-once' };
const asked = { outcome: 'cancelled' };
const signal = new AbortController().signal;

const grantsFor = (...allowedActions: ('read' | 'edit' | 'test')[]): PodGrantCheck => async actions =>
  actions.every(action => allowedActions.includes(action)) ? actions.map(action => ({ grant: `grant-${action}`, action })) : undefined;

function build(scope: RoutineWorkspaceScope | undefined, podGrants: PodGrantCheck | undefined) {
  const inner: AcpPermissionBridge = { requestPermission: vi.fn(async () => asked as never) };
  const audit = vi.fn();
  return { inner, audit, bridge: withRoutineWorkspaceApprovals(inner, roots, scope, podGrants, audit) };
}

describe('free of questions only while the device ceiling and the Pod grant both allow it', () => {
  it('asks when the path starts leading outside while the Pod is being read', async () => {
    const target = path.join(base, 'workspace', 'swap');
    await mkdir(target);
    try {
      const f = build(everything, async actions => {
        await rm(target, { recursive: true });
        await symlink(path.join(base, 'home'), target);
        return actions.map(action => ({ grant: 'g', action }));
      });
      const call = { toolCallId: 'call-4', title: 'write', kind: 'other', rawInput: { file_path: 'swap/x.ts', content: 'x' } };
      await expect(f.bridge.requestPermission(request(call), signal)).resolves.toEqual(asked);
      expect(f.audit).not.toHaveBeenCalled();
    } finally {
      await rm(target, { recursive: true, force: true });
    }
  });

  it('answers when every condition holds', async () => {
    const check = vi.fn(grantsFor('read', 'edit', 'test'));
    const f = build(everything, check);
    await expect(f.bridge.requestPermission(request(write()), signal)).resolves.toEqual(allowed);
    await expect(f.bridge.requestPermission(request(read()), signal)).resolves.toEqual(allowed);
    await expect(f.bridge.requestPermission(request(test()), signal)).resolves.toEqual(allowed);
    expect(check.mock.calls.map(([ actions ]) => actions)).toEqual([ [ 'edit' ], [ 'read' ], [ 'test' ] ]);
    expect(f.audit.mock.calls.map(([ entry ]) => entry.grants)).toEqual([ [ 'grant-edit' ], [ 'grant-read' ], [ 'grant-test' ] ]);
    expect(f.inner.requestPermission).not.toHaveBeenCalled();
  });

  it('asks when the program hard boundary is not met, whatever else is granted', async () => {
    const check = vi.fn(grantsFor('read', 'edit', 'test'));
    const f = build(everything, check);
    for (const command of [ 'git push', 'git commit -m x', 'curl https://example.invalid', 'bun install', 'cat /etc/hosts' ]) {
      await expect(f.bridge.requestPermission(request(bash(command)), signal), command).resolves.toEqual(asked);
    }
    expect(check).not.toHaveBeenCalled();
    expect(f.audit).not.toHaveBeenCalled();
  });

  it('asks when the device ceiling does not cover the operation, even with a Pod grant', async () => {
    const check = vi.fn(grantsFor('read', 'edit', 'test'));
    const f = build(parseRoutineWorkspaceScope({ workspaceRead: true }), check);
    await expect(f.bridge.requestPermission(request(read()), signal)).resolves.toEqual(allowed);
    await expect(f.bridge.requestPermission(request(write()), signal)).resolves.toEqual(asked);
    await expect(f.bridge.requestPermission(request(test()), signal)).resolves.toEqual(asked);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('asks when the Pod does not grant the operation, even with a device ceiling', async () => {
    const f = build(everything, grantsFor('read'));
    await expect(f.bridge.requestPermission(request(read()), signal)).resolves.toEqual(allowed);
    await expect(f.bridge.requestPermission(request(write()), signal)).resolves.toEqual(asked);
    await expect(f.bridge.requestPermission(request(test()), signal)).resolves.toEqual(asked);
    // Every class of one command line needs its own grant.
    await expect(f.bridge.requestPermission(request(bash('ls src && node_modules/.bin/vitest run')), signal)).resolves.toEqual(asked);
    expect(f.audit).toHaveBeenCalledTimes(1);
  });

  it('keeps asking when the device ceiling is declared but no Pod grant source exists', async () => {
    const f = build(everything, undefined);
    for (const call of [ read(), write(), test(), bash('git status') ]) {
      await expect(f.bridge.requestPermission(request(call), signal)).resolves.toEqual(asked);
    }
    expect(f.audit).not.toHaveBeenCalled();
  });

  it('asks when the sandbox is not proven for this launch, without reading the Pod', async () => {
    const check = vi.fn(grantsFor('read', 'edit', 'test'));
    const f = build(everything, check);
    await expect(f.bridge.requestPermission(request(read(), false), signal)).resolves.toEqual(asked);
    expect(check).not.toHaveBeenCalled();
  });

  it('lets the task limits narrow what the Pod and the device allow', async () => {
    const check = vi.fn(grantsFor('read', 'edit', 'test'));
    const f = build(everything, check);
    const owned = withOwnedPathsPolicy(f.bridge, roots.workspace, [ 'docs/' ]);
    const readOnly = withReadOnlyWorkerPolicy(f.bridge);
    const rejected = { outcome: 'selected', optionId: 'reject-once' };
    await expect(owned.requestPermission(request(write()), signal)).resolves.toEqual(rejected);
    await expect(readOnly.requestPermission(request(write()), signal)).resolves.toEqual(rejected);
    await expect(readOnly.requestPermission(request(read()), signal)).resolves.toEqual(allowed);
    expect(check).toHaveBeenCalledTimes(1);
    expect(f.audit).toHaveBeenCalledTimes(1);
  });

  it('treats a failing or throwing Pod check, or an abort while waiting, as no grant', async () => {
    const boom = build(everything, async () => { throw new Error('Pod down'); });
    await expect(boom.bridge.requestPermission(request(read()), signal)).resolves.toEqual(asked);
    const aborted = new AbortController();
    const slow = build(everything, async actions => { aborted.abort(); return actions.map(action => ({ grant: 'g', action })); });
    await expect(slow.bridge.requestPermission(request(read()), aborted.signal)).resolves.toEqual(asked);
    expect(slow.audit).not.toHaveBeenCalled();
  });

  it('answers the SuperAgent control commands on the device ceiling alone, since they are not a read, edit or test', async () => {
    const check = vi.fn(grantsFor());
    const f = build(everything, check);
    await expect(f.bridge.requestPermission(request(bash('xpod superagent claim --json')), signal)).resolves.toEqual(allowed);
    expect(check).not.toHaveBeenCalled();
    expect(f.audit).toHaveBeenCalledWith(expect.objectContaining({ rule: 'superagent-control', grants: [] }));
    // Mixed with a read, the read still needs its Pod grant.
    await expect(f.bridge.requestPermission(request(bash('ls src && xpod superagent claim')), signal)).resolves.toEqual(asked);
    const without = build(parseRoutineWorkspaceScope({ workspaceRead: true }), check);
    await expect(without.bridge.requestPermission(request(bash('xpod superagent claim')), signal)).resolves.toEqual(asked);
  });
});

describe('what a routine grant needs from the Pod', () => {
  it('maps every device declaration onto the three Pod action classes', () => {
    const grants: Record<string, RoutineGrant[]> = {
      read: [ { kind: 'workspaceRead' }, { kind: 'readCommand', name: 'ls' } ],
      edit: [ { kind: 'workspaceWrite' } ],
      test: [ { kind: 'testCommand', name: 'vitest run' } ],
    };
    for (const [ action, list ] of Object.entries(grants)) expect(routineGrantActions(list)).toEqual([ action ]);
    expect(routineGrantActions([ { kind: 'readCommand', name: 'ls' }, { kind: 'testCommand', name: 'vitest run' } ])).toEqual([ 'read', 'test' ]);
    expect(routineGrantActions([ { kind: 'superagentControl' } ])).toEqual([]);
    expect(routineGrantActions([ { kind: 'superagentControl' }, { kind: 'workspaceWrite' } ])).toEqual([ 'edit' ]);
    // A kind this program cannot place is never allowed.
    expect(routineGrantActions([ { kind: 'networkAccess' } as unknown as RoutineGrant ])).toBeUndefined();
  });

  it('writes an audit line with the rule, grant IRIs and tool call id, and nothing of the call or the machine', () => {
    const line = describeRoutineApproval({
      rule: 'workspace-write', operation: 'write', toolCallId: 'call-2', grants: [ 'https://pod.example/alice/settings/autonomy/grants/g1.ttl' ],
    });
    expect(line).toContain('rule=workspace-write');
    expect(line).toContain('grant=https://pod.example/alice/settings/autonomy/grants/g1.ttl');
    expect(line).toContain('toolCall=call-2');
    expect(line).not.toMatch(/src\/b\.ts|\/Users\/|\/tmp\/|content/u);
    expect(describeRoutineApproval({ rule: 'superagent-control', operation: 'command', grants: [] })).toContain('grant=none');
  });
});
