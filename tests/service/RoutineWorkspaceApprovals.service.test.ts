import { link, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AcpPermissionBridge, AcpPermissionRequest } from '../../src/api/chatkit/runtime/AcpAgentRuntime';
import {
  analyzeToolCallScope,
  classifyRoutineToolCall,
  parseCommandLine,
  parseRoutineWorkspaceScope,
  ROUTINE_WORKSPACE_OPERATIONS,
  withRoutineWorkspaceApprovals,
  withWorkCopyAutonomy,
  type RoutineWorkspaceRoots,
  type PodGrantCheck,
  type RoutineWorkspaceScope,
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
      .toEqual({ routine: true, operation: 'write', rule: 'workspace-write', grants: [{ kind: 'workspaceWrite' }] });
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
      .toEqual({ routine: true, operation: 'command', rule: 'superagent-control', grants: [{ kind: 'superagentControl' }] });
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
      'xpod task dispatch --repository https://pod.example/.data/repositories/repo-1.ttl --instruction x',
      'xpod task dispatch --repository=https://pod.example/.data/repositories/repo-1.ttl --instruction x',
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

describe('owner routine scope declaration', () => {
  it('accepts only known fields and built-in entries', () => {
    expect(parseRoutineWorkspaceScope({
      workspaceWrite: true, workspaceRead: true, readCommands: [ 'ls', 'cat', 'git', 'node' ],
      testCommands: [ 'vitest run', 'tsc --noEmit' ], superagentControl: true,
    })).toEqual({
      workspaceWrite: true, workspaceRead: true, readCommands: [ 'ls', 'cat', 'git', 'node' ],
      testCommands: [ 'vitest run', 'tsc --noEmit' ], superagentControl: true,
    });
    expect(parseRoutineWorkspaceScope({})).toEqual({});
    for (const invalid of [
      { network: true },
      { readCommands: [ 'curl' ] },
      { readCommands: [ 'ls', 'ls' ] },
      { readCommands: 'ls' },
      { testCommands: [ 'bun install' ] },
      { testCommands: [ 'vitest' ] },
      { workspaceWrite: 'yes' },
      [ 'ls' ],
      null,
    ]) expect(() => parseRoutineWorkspaceScope(invalid), JSON.stringify(invalid)).toThrow();
  });
});

describe('routine approval bridge', () => {
  const options = [
    { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
  ] as AcpPermissionRequest['options'];
  const request = (toolCall: unknown, outerSandbox = true): AcpPermissionRequest =>
    ({ sessionId: 's', requestId: 1, toolCall, options, ...(outerSandbox && { outerSandbox: true as const }) });
  const full = parseRoutineWorkspaceScope({
    workspaceWrite: true, workspaceRead: true, readCommands: [ ...ROUTINE_WORKSPACE_OPERATIONS.readCommands ],
    testCommands: [ 'vitest run', 'tsc --noEmit' ], superagentControl: true,
  });
  // The owner's Pod allows every class here; these cases are about the device ceiling and the hard limits.
  const podAllowsAll: PodGrantCheck = async actions => actions.map(action => ({ grant: `grant-${action}`, action }));
  const fixture = (scope: RoutineWorkspaceScope | undefined) => {
    const inner: AcpPermissionBridge = {
      requestPermission: vi.fn(async () => ({ outcome: 'cancelled' as const })),
      responseWritten: vi.fn(),
    };
    const audit = vi.fn();
    return { inner, audit, bridge: withRoutineWorkspaceApprovals(inner, roots, scope, podAllowsAll, audit) };
  };
  const signal = new AbortController().signal;
  const allowed = { outcome: 'selected', optionId: 'allow-once' };

  it('asks for everything when the owner declared no scope', async () => {
    const f = fixture(undefined);
    expect(f.bridge).toBe(f.inner);
    for (const call of [ bash('git status'), bash('xpod superagent claim --json'), tool('write', { file_path: 'src/b.ts', content: 'x' }) ]) {
      await expect(f.bridge.requestPermission(request(call), signal)).resolves.toEqual({ outcome: 'cancelled' });
    }
    expect(f.inner.requestPermission).toHaveBeenCalledTimes(3);
  });

  it('answers declared routine requests directly with an audit entry and forwards everything else', async () => {
    const f = fixture(full);
    await expect(f.bridge.requestPermission(request(bash('git status')), signal)).resolves.toEqual(allowed);
    expect(f.audit).toHaveBeenCalledWith({ rule: 'git-read', operation: 'command', toolCallId: 'call', grants: [ 'grant-read' ] });
    expect(f.inner.requestPermission).not.toHaveBeenCalled();
    await expect(f.bridge.requestPermission(request(tool('write', { file_path: 'src/b.ts', content: 'x' })), signal)).resolves.toEqual(allowed);
    await expect(f.bridge.requestPermission(request(bash('node_modules/.bin/vitest run')), signal)).resolves.toEqual(allowed);
    await expect(f.bridge.requestPermission(request(bash('xpod report submit --task t --verdict approved')), signal)).resolves.toEqual(allowed);

    const push = request(bash('git push'));
    await expect(f.bridge.requestPermission(push, signal)).resolves.toEqual({ outcome: 'cancelled' });
    expect(f.inner.requestPermission).toHaveBeenCalledWith(push, signal);
    expect(f.audit).toHaveBeenCalledTimes(4);
    await f.bridge.responseWritten!(push, { outcome: 'cancelled' });
    expect(f.inner.responseWritten).toHaveBeenCalledWith(push, { outcome: 'cancelled' });
  });

  it('cannot widen the hard limits even with every category declared', async () => {
    const f = fixture(full);
    for (const command of [ 'curl https://example.invalid', 'bun install', 'git commit -m x', 'git push', `cat ${outside}/secret.txt`,
      'cat secret-link.txt', 'grep -R foo .' ]) {
      await expect(f.bridge.requestPermission(request(bash(command)), signal), command).resolves.toEqual({ outcome: 'cancelled' });
    }
    await f.bridge.requestPermission(request(tool('write', { file_path: path.join(outside, 'x'), content: 'x' })), signal);
    expect(f.inner.requestPermission).toHaveBeenCalledTimes(8);
    expect(f.audit).not.toHaveBeenCalled();
  });

  it('answers only the categories and commands the owner selected', async () => {
    const f = fixture(parseRoutineWorkspaceScope({ readCommands: [ 'ls', 'grep' ], testCommands: [ 'tsc --noEmit' ] }));
    await expect(f.bridge.requestPermission(request(bash('ls src | grep a')), signal)).resolves.toEqual(allowed);
    await expect(f.bridge.requestPermission(request(bash('node_modules/.bin/tsc --noEmit')), signal)).resolves.toEqual(allowed);
    for (const call of [
      bash('git status'), bash('ls src && cat src/a.ts'), bash('node_modules/.bin/vitest run'),
      bash('xpod superagent claim'), tool('write', { file_path: 'src/b.ts', content: 'x' }), tool('read', { file_path: 'src/a.ts' }),
    ]) await f.bridge.requestPermission(request(call), signal);
    expect(f.inner.requestPermission).toHaveBeenCalledTimes(6);
  });

  it('asks for everything when the outer sandbox is not certified', async () => {
    const f = fixture(full);
    await expect(f.bridge.requestPermission(request(bash('git status'), false), signal)).resolves.toEqual({ outcome: 'cancelled' });
    expect(f.inner.requestPermission).toHaveBeenCalledTimes(1);
    expect(f.audit).not.toHaveBeenCalled();
  });

  it('never answers without exactly one allow-once option', async () => {
    const f = fixture(full);
    const onlyAlways = { ...request(bash('ls')), options: [{ optionId: 'always', name: 'Always', kind: 'allow_always' }] } as AcpPermissionRequest;
    await expect(f.bridge.requestPermission(onlyAlways, signal)).resolves.toEqual({ outcome: 'cancelled' });
    expect(f.inner.requestPermission).toHaveBeenCalledTimes(1);
  });
});

describe('tool call scope analysis', () => {
  it('returns the routine decision with no limits, and every limit a refused line hits', () => {
    expect(analyzeToolCallScope(bash('git status'), roots))
      .toEqual({ decision: expect.objectContaining({ routine: true, rule: 'git-read' }), limits: [] });
    expect(analyzeToolCallScope(bash('npm install && git commit -m x && wget https://example.invalid'), roots))
      .toEqual({ decision: { routine: false }, limits: [ 'network', 'install', 'git-write' ] });
    expect(analyzeToolCallScope(bash('git branch -D old'), roots).limits).toEqual([ 'git-write' ]);
    expect(analyzeToolCallScope(bash('git ls-remote origin'), roots).limits).toEqual([ 'network' ]);
    expect(analyzeToolCallScope(bash('make'), roots).limits).toEqual([ 'unrecognized' ]);
    expect(analyzeToolCallScope({ toolCallId: 'w', kind: 'edit', title: 'write', rawInput: { file_path: '.git/config' } }, roots).limits)
      .toEqual([ 'protected-path' ]);
    expect(analyzeToolCallScope({ toolCallId: 'w', kind: 'edit', title: 'write', rawInput: { file_path: `${outside}/x` } }, roots).limits)
      .toEqual([ 'outside-workspace' ]);
    expect(analyzeToolCallScope(bash('cat escape/secret.txt'), roots).limits).toEqual([ 'link-escape' ]);
    expect(analyzeToolCallScope(bash('grep -R foo .'), roots).limits).toEqual([ 'link-escape' ]);
    expect(analyzeToolCallScope(bash('grep -R a . && grep -R b .'), roots).limits).toEqual([ 'link-escape' ]);
    expect(analyzeToolCallScope('not a tool call', roots)).toEqual({ decision: { routine: false }, limits: [ 'unrecognized' ] });
  });
});

describe('a copy made for one task', () => {
  const ask = async (toolCall: Record<string, unknown>, sandboxed = true) => {
    const asked = vi.fn(async () => ({ outcome: 'cancelled' as const }));
    const request: AcpPermissionRequest = {
      sessionId: 's', requestId: 'r', toolCall, ...(sandboxed && { outerSandbox: true as const }), options: [ { optionId: 'yes', kind: 'allow_once', name: 'Allow' } ],
    };
    await withWorkCopyAutonomy({ requestPermission: asked }, roots, () => undefined).requestPermission(request, new AbortController().signal);
    return asked.mock.calls.length === 1;
  };
  const run = (command: string) => ({ kind: 'execute', rawInput: { command } });

  it.each([ 'bun run build', 'node scripts/x.js > out.txt', 'rm -rf dist', 'git commit -m "x"', 'for f in *; do echo $f; done',
    '/bin/zsh -lc "bun run build && git status"', 'grep -rn curl src', 'git log --grep "npm install"' ])(
    'runs a command without a question: %s', async command => {
      expect(await ask(run(command))).toBe(false);
    });

  it.each([ 'curl https://example.com', 'bun install', 'npm install jsdom && npm test', 'git push origin main', 'cat ../outside/x',
    '/bin/zsh -lc "curl -s https://example.com"', 'bash -c \'cd src; npm ci\'', 'echo $(curl -s x)', 'TOKEN=1 env curl x', 'ls | xargs wget', '/usr/bin/curl x',
    'python3 -m pip install x', 'npm publish', 'gh pr merge 1', '/bin/zsh -lc \'git push\'' ])(
    'passes on what reaches past the copy: %s', async command => {
      expect(await ask(run(command))).toBe(true);
    });

  it('passes on anything without the outer sandbox, unknown tools and calls that do not say what they do', async () => {
    expect(await ask(run('ls'), false)).toBe(true);
    expect(await ask({ kind: 'fetch' })).toBe(true);
    expect(await ask({ kind: 'execute', rawInput: {} })).toBe(true);
    expect(await ask({ kind: 'edit', rawInput: { body: 'x' } })).toBe(true);
    expect(await ask({ kind: 'edit', rawInput: { file_path: path.join(outside, 'x') } })).toBe(true);
    expect(await ask({ kind: 'edit', rawInput: { file_path: path.join(roots.workspace, 'src/a.ts') } })).toBe(false);
  });
});
