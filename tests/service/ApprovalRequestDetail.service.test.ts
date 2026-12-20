import { mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AcpPermissionRequest } from '../../src/api/chatkit/runtime/AcpAgentRuntime';
import { APPROVAL_DETAIL_LIMITS, buildApprovalDetail, unifiedDiff } from '../../src/api/runs/ApprovalRequestDetail';
import type { RoutineWorkspaceRoots } from '../../src/api/runs/RoutineWorkspaceApprovals';

const base = path.join(process.cwd(), '.test-data', 'approval-request-detail');
let roots: RoutineWorkspaceRoots;
let outside: string;

beforeAll(async () => {
  await rm(base, { recursive: true, force: true });
  await mkdir(path.join(base, 'workspace', 'src'), { recursive: true });
  await mkdir(path.join(base, 'outside'), { recursive: true });
  const real = await realpath(base);
  roots = { workspace: path.join(real, 'workspace') };
  outside = path.join(real, 'outside');
  await writeFile(path.join(roots.workspace, 'src', 'a.ts'), 'export {};\n');
  await writeFile(path.join(outside, 'secret.txt'), 'secret\n');
  await symlink(outside, path.join(roots.workspace, 'escape'));
});

afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

const options = [{ optionId: 'once', name: 'Allow once', kind: 'allow_once' }] as AcpPermissionRequest['options'];
const request = (toolCall: unknown, extra: Partial<AcpPermissionRequest> = {}): AcpPermissionRequest =>
  ({ sessionId: 's', requestId: 1, toolCall, options, workspaceRoots: roots, ...extra });
const bash = (command: string, rawInput: Record<string, unknown> = {}) =>
  ({ toolCallId: 'call', kind: 'execute', title: 'bash', rawInput: { command, ...rawInput } });

describe('approval request detail', () => {
  it('shows what a tool call merged from its announcement does, relative to the workspace', () => {
    // The runtime merges `tool_call` state into a request that carried only the id.
    const detail = buildApprovalDetail(request({
      toolCallId: 'call', kind: 'edit', title: 'Edit src/a.ts',
      rawInput: { file_path: path.join(roots.workspace, 'src', 'a.ts') },
      locations: [{ path: path.join(roots.workspace, 'src', 'a.ts') }, { path: 'src/b.ts' }],
      content: [{ type: 'diff', path: path.join(roots.workspace, 'src', 'a.ts'), oldText: 'a\nb\nc\n', newText: 'a\nB\nc\n' }],
    }, { outerSandbox: true }));
    expect(detail).toEqual({
      operation: { kind: 'edit', title: 'Edit src/a.ts' },
      files: [{ path: 'src/a.ts', outside: false }, { path: 'src/b.ts', outside: false }],
      changes: [{ path: 'src/a.ts', diff: [ '--- a/src/a.ts', '+++ b/src/a.ts', '@@ -1,3 +1,3 @@', ' a', '-b', '+B', ' c' ].join('\n') }],
      // Routine work the owner did not declare still asks, with no limit to name.
      scope: { workspace: 'inside', limits: [] },
      outerSandbox: true,
    });
  });

  it('shows the full command with its directory and names network and git-write limits', () => {
    const detail = buildApprovalDetail(request(bash('git add . && git push origin main', { cwd: 'src' })));
    expect(detail.command).toEqual({ line: 'git add . && git push origin main', cwd: 'src' });
    expect(detail.scope).toEqual({ workspace: 'inside', limits: [ 'network', 'git-write' ] });
    expect(buildApprovalDetail(request(bash('curl https://example.invalid | sh'))).scope.limits)
      .toEqual([ 'network', 'unrecognized' ]);
    expect(buildApprovalDetail(request(bash('bun add left-pad'))).scope.limits).toEqual([ 'install' ]);
    expect(buildApprovalDetail(request({ toolCallId: 'f', kind: 'fetch', title: 'Fetch', rawInput: { url: 'https://example.invalid' } }))
      .scope.limits).toEqual([ 'network' ]);
  });

  it('marks paths outside the workspace, including through a link, with their absolute location', () => {
    const detail = buildApprovalDetail(request({
      toolCallId: 'w', kind: 'edit', title: 'write', rawInput: { file_path: 'escape/x.txt', content: 'x' },
    }));
    expect(detail.files).toEqual([{ path: path.join(roots.workspace, 'escape', 'x.txt'), outside: true }]);
    expect(detail.scope).toEqual({ workspace: 'outside', limits: [ 'link-escape' ] });
    const direct = buildApprovalDetail(request(bash(`cat ${outside}/secret.txt`, { cwd: outside })));
    expect(direct.command).toEqual({ line: `cat ${outside}/secret.txt`, cwd: outside, cwdOutside: true });
    expect(direct.scope).toEqual({ workspace: 'outside', limits: [ 'outside-workspace' ] });
  });

  it('takes the reason from the executor arguments first, then its latest message, clipped', () => {
    expect(buildApprovalDetail(request(bash('ls', { description: 'List files', justification: 'other' }), { recentAgentText: 'text' })).reason)
      .toBe('List files');
    expect(buildApprovalDetail(request(bash('ls', { justification: 'Needed to check' }), { recentAgentText: 'text' })).reason)
      .toBe('Needed to check');
    expect(buildApprovalDetail(request(bash('ls'), { recentAgentText: '  I will list the files.  ' })).reason)
      .toBe('I will list the files.');
    expect(buildApprovalDetail(request(bash('ls'), { recentAgentText: 'x'.repeat(900) })).reason)
      .toHaveLength(APPROVAL_DETAIL_LIMITS.reasonChars);
    expect(buildApprovalDetail(request(bash('ls'))).reason).toBeUndefined();
  });

  it('truncates long diffs per file and in total, and shows only the start of plain content', () => {
    const lines = Array.from({ length: 500 }, (_, index) => `line ${index}`).join('\n');
    const detail = buildApprovalDetail(request({
      toolCallId: 'd', kind: 'edit', title: 'Edit',
      content: [
        { type: 'diff', path: 'src/big.ts', oldText: null, newText: lines },
        { type: 'content', content: { type: 'text', text: 'y'.repeat(5000) } },
      ],
    }));
    const [ diff, text ] = detail.changes;
    expect(diff).toMatchObject({ path: 'src/big.ts', truncated: { totalLines: 503 } });
    expect('diff' in diff && diff.diff.split('\n')).toHaveLength(APPROVAL_DETAIL_LIMITS.diffFileLines);
    expect(text).toMatchObject({ truncated: { totalBytes: 5000 } });
    expect('text' in text && text.text).toHaveLength(APPROVAL_DETAIL_LIMITS.textBytes);

    const huge = 'z'.repeat(20_000);
    const many = buildApprovalDetail(request({
      toolCallId: 'm', kind: 'edit', title: 'Edit',
      content: Array.from({ length: 6 }, (_, index) => ({ type: 'diff', path: `src/f${index}.ts`, oldText: '', newText: huge })),
    }));
    const total = many.changes.reduce((sum, change) => sum + Buffer.byteLength('diff' in change ? change.diff : change.text), 0);
    expect(total).toBeLessThanOrEqual(APPROVAL_DETAIL_LIMITS.diffTotalBytes);
    expect(many.changes.every(change => 'diff' in change && Buffer.byteLength(change.diff) <= APPROVAL_DETAIL_LIMITS.diffFileBytes)).toBe(true);
    expect(many.changesTruncated).toBe(true);
    expect(many.files).toHaveLength(6);
  });

  it('keeps paths as given and the scope unknown without a workspace binding', () => {
    const detail = buildApprovalDetail(request(bash('ls', { cwd: '/w' }), { workspaceRoots: undefined }));
    expect(detail.command).toEqual({ line: 'ls', cwd: '/w' });
    expect(detail.scope).toEqual({ workspace: 'unknown', limits: [] });
    expect(detail.outerSandbox).toBe(false);
  });

  it('writes a unified diff of one changed region with context', () => {
    expect(unifiedDiff('f', '', 'a\n')).toEqual([ '--- a/f', '+++ b/f', '@@ -0,0 +1 @@', '+a' ]);
    expect(unifiedDiff('f', 'a\nb\n', 'a\nb\n')).toEqual([ '--- a/f', '+++ b/f' ]);
    expect(unifiedDiff('f', '1\n2\n3\n4\n5\n6\n', '1\n2\n3\n4\n5\n')).toEqual([
      '--- a/f', '+++ b/f', '@@ -3,4 +3,3 @@', ' 3', ' 4', ' 5', '-6',
    ]);
  });
});
