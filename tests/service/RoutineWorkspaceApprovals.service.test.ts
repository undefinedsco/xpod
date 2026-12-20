import { link, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AcpPermissionBridge, AcpPermissionRequest } from '../../src/api/chatkit/runtime/AcpAgentRuntime';
import {
  classifyRoutineToolCall,
  parseCommandLine,
  withRoutineWorkspaceApprovals,
  type RoutineWorkspaceRoots,
} from '../../src/api/runs/RoutineWorkspaceApprovals';

const base = path.join(process.cwd(), '.test-data', 'routine-workspace-approvals');
let roots: RoutineWorkspaceRoots;
let outside: string;

beforeAll(async () => {
  await rm(base, { recursive: true, force: true });
  await mkdir(path.join(base, 'workspace', 'src'), { recursive: true });
  await mkdir(path.join(base, 'workspace', 'node_modules', '.bin'), { recursive: true });
  await mkdir(path.join(base, 'workspace', '.git'), { recursive: true });
  await mkdir(path.join(base, 'home', 'tmp'), { recursive: true });
  await mkdir(path.join(base, 'outside'), { recursive: true });
  const real = await realpath(base);
  roots = { workspace: path.join(real, 'workspace'), scratch: path.join(real, 'home', 'tmp') };
  outside = path.join(real, 'outside');
  await writeFile(path.join(roots.workspace, 'src', 'a.ts'), 'export {};\n');
  await writeFile(path.join(roots.workspace, 'node_modules', '.bin', 'vitest'), '');
  await writeFile(path.join(roots.workspace, 'node_modules', '.bin', 'tsc'), '');
  await writeFile(path.join(outside, 'secret.txt'), 'secret\n');
  await symlink(outside, path.join(roots.workspace, 'escape'));
  await symlink(path.join(outside, 'secret.txt'), path.join(roots.workspace, 'secret-link.txt'));
  await link(path.join(outside, 'secret.txt'), path.join(roots.workspace, 'hard-link.txt'));
});

afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

const bash = (command: string, extra: Record<string, unknown> = {}) =>
  ({ toolCallId: 'call', title: 'bash', kind: 'other', rawInput: { description: 'd', command, ...extra } });
const tool = (title: string, rawInput: Record<string, unknown>, kind = 'other') =>
  ({ toolCallId: 'call', title, kind, rawInput });
const routine = (toolCall: unknown) => classifyRoutineToolCall(toolCall, roots).routine;

describe('routine workspace operations', () => {
  it('allows writes inside the workspace without links', () => {
    expect(routine(tool('edit', { file_path: path.join(roots.workspace, 'src', 'a.ts'), old_string: 'a', new_string: 'b' }))).toBe(true);
    expect(routine(tool('write', { file_path: 'src/new/b.ts', content: 'x' }))).toBe(true);
    expect(classifyRoutineToolCall(tool('write', { file_path: 'src/b.ts', content: 'x' }), roots))
      .toEqual({ routine: true, operation: 'write', rule: 'workspace-write' });
  });

  it('asks for writes outside, into protected parts, or through links', () => {
    expect(routine(tool('write', { file_path: path.join(outside, 'x.txt'), content: 'x' }))).toBe(false);
    expect(routine(tool('write', { file_path: '../outside/x.txt', content: 'x' }))).toBe(false);
    expect(routine(tool('write', { file_path: 'escape/x.txt', content: 'x' }))).toBe(false);
    expect(routine(tool('edit', { file_path: 'secret-link.txt', old_string: 'a', new_string: 'b' }))).toBe(false);
    expect(routine(tool('edit', { file_path: 'hard-link.txt', old_string: 'a', new_string: 'b' }))).toBe(false);
    expect(routine(tool('write', { file_path: '.git/config', content: 'x' }))).toBe(false);
    expect(routine(tool('write', { file_path: 'node_modules/.bin/vitest', content: 'x' }))).toBe(false);
    expect(routine(tool('write', { content: 'x' }))).toBe(false);
  });

  it('allows reads inside the workspace and the executor scratch area only', () => {
    expect(routine(tool('read', { file_path: 'src/a.ts' }))).toBe(true);
    expect(routine(tool('grep', { pattern: '/api/', path: 'src' }))).toBe(true);
    expect(routine(tool('read', { file_path: path.join(roots.scratch!, 'spill.txt') }))).toBe(true);
    expect(routine(tool('read', { file_path: 'secret-link.txt' }))).toBe(false);
    expect(routine(tool('read', { file_path: path.join(outside, 'secret.txt') }))).toBe(false);
    expect(routine(tool('glob', { pattern: `${outside}/*` }))).toBe(false);
  });

  it('allows read-only commands, test runs and type checks inside the workspace', () => {
    for (const command of [
      'ls src && echo --- && grep -n export src/a.ts | head -5',
      'sed -n 1,40p src/a.ts',
      'git status --short',
      'git --no-pager diff --stat',
      '/usr/bin/git log --oneline -5 2>&1',
      'cd src && cat a.ts',
      'rg -n "foo bar" src 2>/dev/null',
      'node_modules/.bin/vitest run tests/service/x.test.ts',
      `${roots.workspace}/node_modules/.bin/tsc --noEmit -p tsconfig.test.json`,
      'node --version',
      'grep -rL foo src',
      'cd src && grep -n export a.ts | head -1',
    ]) expect(routine(bash(command)), command).toBe(true);
    expect(routine(bash('cat a.ts', { workdir: 'src', timeoutMs: 5_000 }))).toBe(true);
  });

  it('allows the SuperAgent claim, dispatch and report commands', () => {
    expect(routine(bash('xpod superagent claim --json'))).toBe(true);
    expect(routine(bash("xpod task dispatch --title 'Fix ../x' --instruction 'read .test-data/web-1.md' --target-agent worker --json")))
      .toBe(true);
    expect(routine(bash("xpod report submit --task t --run r --verdict approved --summary 'ok'"))).toBe(true);
    expect(classifyRoutineToolCall(bash('xpod superagent claim --json'), roots))
      .toEqual({ routine: true, operation: 'command', rule: 'superagent-control' });
  });

  it('asks for network, installs, git writes, shell features and paths outside the workspace', () => {
    for (const command of [
      'bun install',
      'npm install left-pad',
      'curl https://example.invalid',
      'git push origin HEAD',
      'git commit -m x',
      'git fetch',
      'git -C /tmp status',
      'git -c core.pager=sh log',
      'git diff --output=/tmp/x',
      'echo x > src/a.ts',
      'cat src/a.ts > copy.ts',
      'cat $(echo src/a.ts)',
      'cat `echo a`',
      'cat ~/.ssh/id_rsa',
      `cat ${outside}/secret.txt`,
      'cat ../outside/secret.txt',
      'cat secret-link.txt',
      'cat escape/secret.txt',
      'cd .. && ls',
      'find . -delete',
      'find . -exec rm {} ;',
      'sed -i s/a/b/ src/a.ts',
      'sort -o out.txt src/a.ts',
      'rm -rf src',
      'ls src/*.ts',
      'node -e "1"',
      'vitest run',
      'node_modules/.bin/vitest',
      'node_modules/.bin/tsc -p tsconfig.json',
      'xpod task dispatch --url https://example.invalid/ --title x',
      'xpod task cancel t',
      'xpod rdf sparql "DELETE WHERE { ?s ?p ?o }"',
      'ls &&',
      'FOO=1 ls',
      // cd must leave the computed directory equal to the shell's real one.
      'cd - && cat .ssh/id_rsa',
      'cd -P src && cat a.ts',
      'cd -L',
      'cd missing && cat ../outside/secret.txt',
      'cd src || cat ../outside/secret.txt',
      'cd src ; cat a.ts',
      'cd src | cat ../outside/secret.txt',
      // Recursive reads that follow links can leave through one no argument names.
      'grep -R foo .',
      'grep -nR foo .',
      'grep --dereference-recursive foo .',
      'rg -L foo',
      'rg --follow foo',
      'find -L . -name x',
      'find -H .',
      'find . -follow',
      'diff -r src src',
      'ls -RL src',
    ]) expect(routine(bash(command)), command).toBe(false);
    expect(routine(bash('ls', { workdir: outside }))).toBe(false);
    expect(routine(bash('ls', { workdir: 'escape' }))).toBe(false);
  });

  it('asks for unknown tools, other kinds, and contradictory reports', () => {
    expect(routine(tool('web_fetch', { url: 'https://example.invalid' }))).toBe(false);
    expect(routine(tool('anything', { query: 'x' }, 'fetch'))).toBe(false);
    expect(routine(tool('anything', { query: 'x' }, 'search'))).toBe(false);
    expect(routine(tool('anything', { file_path: 'src/a.ts' }, 'delete'))).toBe(false);
    expect(routine(tool('bash', { command: 'rm -rf src' }, 'read'))).toBe(false);
    expect(routine(tool('read', { file_path: 'src/a.ts', command: 'rm -rf src' }))).toBe(false);
    expect(routine({ toolCallId: 'call' })).toBe(false);
    expect(routine('bash')).toBe(false);
  });

  it('judges ACP standard kinds by what they do, not by who sent them', () => {
    expect(routine({ toolCallId: 'c', kind: 'execute', title: '`git status`', rawInput: { command: 'git status' } })).toBe(true);
    expect(routine({ toolCallId: 'c', kind: 'edit', title: 'Edit a.ts', locations: [{ path: path.join(roots.workspace, 'src', 'a.ts') }] }))
      .toBe(true);
    expect(routine({ toolCallId: 'c', kind: 'edit', title: 'Edit', locations: [{ path: path.join(outside, 'x') }] })).toBe(false);
  });

  it('parses only plain command lines', () => {
    expect(parseCommandLine('ls -la && echo "a b" | wc -l')).toEqual([[ 'ls', '-la' ], [ 'echo', 'a b' ], [ 'wc', '-l' ]]);
    expect(parseCommandLine('echo "$HOME"')).toBeUndefined();
    expect(parseCommandLine('cat <<EOF')).toBeUndefined();
    expect(parseCommandLine('ls &')).toBeUndefined();
  });
});

describe('routine approval bridge', () => {
  const options = [
    { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
  ] as AcpPermissionRequest['options'];
  const request = (toolCall: unknown): AcpPermissionRequest => ({ sessionId: 's', requestId: 1, toolCall, options });

  it('answers routine requests directly with an audit entry and forwards everything else', async () => {
    const inner: AcpPermissionBridge = {
      requestPermission: vi.fn(async () => ({ outcome: 'cancelled' as const })),
      responseWritten: vi.fn(),
    };
    const audit = vi.fn();
    const bridge = withRoutineWorkspaceApprovals(inner, roots, audit);
    const signal = new AbortController().signal;

    await expect(bridge.requestPermission(request(bash('git status')), signal))
      .resolves.toEqual({ outcome: 'selected', optionId: 'allow-once' });
    expect(audit).toHaveBeenCalledWith({ rule: 'git-read', operation: 'command', toolCallId: 'call' });
    expect(inner.requestPermission).not.toHaveBeenCalled();

    const push = request(bash('git push'));
    await expect(bridge.requestPermission(push, signal)).resolves.toEqual({ outcome: 'cancelled' });
    expect(inner.requestPermission).toHaveBeenCalledWith(push, signal);
    expect(audit).toHaveBeenCalledTimes(1);

    await bridge.responseWritten!(push, { outcome: 'cancelled' });
    expect(inner.responseWritten).toHaveBeenCalledWith(push, { outcome: 'cancelled' });
  });

  it('never answers without exactly one allow-once option', async () => {
    const inner: AcpPermissionBridge = { requestPermission: vi.fn(async () => ({ outcome: 'cancelled' as const })) };
    const bridge = withRoutineWorkspaceApprovals(inner, roots, vi.fn());
    const onlyAlways = { ...request(bash('ls')), options: [{ optionId: 'always', name: 'Always', kind: 'allow_always' }] } as AcpPermissionRequest;
    await expect(bridge.requestPermission(onlyAlways, new AbortController().signal)).resolves.toEqual({ outcome: 'cancelled' });
    expect(inner.requestPermission).toHaveBeenCalledTimes(1);
  });
});
