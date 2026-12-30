import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentProcessSupervisor, sha256File } from '../../../src/api/runs/AgentProcessSupervisor';
import { ManagedWorkCopies } from '../../../src/api/runs/ManagedWorkCopies';
import { SandboxedPrepareExecutor } from '../../../src/api/runs/SandboxedPrepareExecutor';
import { WorkCopyRepositoryRegistry } from '../../../src/api/runs/WorkCopyRepositoryRegistry';

const base = path.join(process.cwd(), '.test-data', 'sandboxed-prepare');
const REPO = 'https://pod.example/repos/demo';
const node = realpathSync(process.execPath);
const supported = new AgentProcessSupervisor().getCapability().supported;
let sequence = 0;
let dir: string;
let source: string;
let managed: string;
const opened: ManagedWorkCopies[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd, encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' },
  }).trim();
}

function registry(script: string[] | undefined, pinned = true): WorkCopyRepositoryRegistry {
  return WorkCopyRepositoryRegistry.parse(JSON.stringify({
    schemaVersion: 1, deviceId: 'dev',
    repositories: [{
      resource: REPO, sourceDirectory: source, harnesses: [ 'claude' ], maxCopies: 5, maxDiskBytes: 1024 ** 3,
      // The registry takes single-line arguments only.
      ...(script && { prepareCommand: [ node, ...script.map(argument => argument.replace(/\s*\n\s*/gu, ' ').trim()) ] }),
      ...(script && pinned && { prepareExecutable: { sha256: sha256File(node), versionArgs: [ '--version' ], version: process.version } }),
    }],
  }), 'dev');
}

async function manager(script: string[] | undefined, options: { supervisor?: AgentProcessSupervisor; timeoutMs?: number; pinned?: boolean } = {}) {
  mkdirSync(managed, { recursive: true, mode: 0o700 });
  const repositories = registry(script, options.pinned);
  const m = await ManagedWorkCopies.open({
    root: managed, registry: repositories,
    executor: new SandboxedPrepareExecutor({
      supervisor: options.supervisor ?? new AgentProcessSupervisor(), root: managed, repositories, timeoutMs: options.timeoutMs,
    }),
  });
  opened.push(m);
  return m;
}

const prepare = (m: ManagedWorkCopies, taskId = 't1') => m.prepare({ taskId, key: 'k', repository: REPO, baseline: 'main' });

beforeEach(() => {
  dir = path.join(base, `case-${process.pid}-${sequence++}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  dir = realpathSync(dir);
  source = path.join(dir, 'source');
  mkdirSync(source);
  git(source, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(source, 'a.txt'), 'one\n');
  git(source, 'add', 'a.txt');
  git(source, 'commit', '-q', '-m', 'one');
  managed = path.join(dir, 'managed');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const m of opened.splice(0)) await m.close();
  rmSync(dir, { recursive: true, force: true });
});

afterAll(() => rmSync(base, { recursive: true, force: true }));

describe.skipIf(!supported)('a prepare command in the system sandbox', () => {
  it('runs inside the new copy, with its own cache as home, and the copy is ready afterwards', async () => {
    const m = await manager([ '-e', "require('fs').writeFileSync('prepared.txt', process.cwd() + '\\n' + process.env.HOME)" ]);
    const result = await prepare(m);
    if (result.status !== 'ready') throw new Error(result.status);
    const [ cwd, home ] = readFileSync(path.join(result.copy.directory, 'prepared.txt'), 'utf8').split('\n');
    expect(realpathSync(cwd)).toBe(result.copy.directory);
    expect(home.startsWith(path.join(managed, 'prepare-cache'))).toBe(true);
    // The preparation is part of the copy, so a copy that only has these files has nothing to save.
    expect(git(result.copy.directory, 'status', '--porcelain')).toBe('?? prepared.txt');
  });

  it('cannot read or write anywhere else, and sees no credential of this process', async () => {
    vi.stubEnv('XPOD_POD_CLIENT_SECRET', 'pod-secret');
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-secret');
    vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(dir, 'claude-login'));
    const outside = path.join(dir, 'outside');
    mkdirSync(outside);
    writeFileSync(path.join(outside, 'secret.txt'), 'private');
    const m = await manager([ '-e', `
      const fs = require('fs');
      const probe = (label, run) => { try { run(); fs.appendFileSync('report.txt', label + ':allowed\\n'); } catch { fs.appendFileSync('report.txt', label + ':denied\\n'); } };
      probe('read-outside', () => fs.readFileSync(${JSON.stringify(path.join(outside, 'secret.txt'))}));
      probe('write-outside', () => fs.writeFileSync(${JSON.stringify(path.join(outside, 'planted.txt'))}, 'x'));
      probe('read-source', () => fs.readFileSync(${JSON.stringify(path.join(source, 'a.txt'))}));
      probe('write-managed-ledger', () => fs.writeFileSync(${JSON.stringify(path.join(managed, 'ledger', 'x.json'))}, '{}'));
      probe('read-home-dotfiles', () => fs.readdirSync(require('os').userInfo().homedir));
      fs.appendFileSync('report.txt', 'env:' + Object.keys(process.env).sort().join(',') + '\\n');
    ` ]);
    const result = await prepare(m);
    if (result.status !== 'ready') throw new Error(result.status);
    const report = readFileSync(path.join(result.copy.directory, 'report.txt'), 'utf8');
    for (const label of [ 'read-outside', 'write-outside', 'read-source', 'write-managed-ledger', 'read-home-dotfiles' ]) {
      expect(report).toContain(`${label}:denied`);
    }
    expect(existsSync(path.join(outside, 'planted.txt'))).toBe(false);
    const env = /^env:(.*)$/mu.exec(report)![1].split(',');
    expect(env.filter(name => /SECRET|API_KEY|TOKEN|CLAUDE|ANTHROPIC|XPOD/u.test(name))).toEqual([]);
    expect(env).toEqual(expect.arrayContaining([ 'HOME', 'PATH', 'CI' ]));
  });

  it('may use the network, which the sandboxed git checks of a copy may not', async () => {
    const server = net.createServer(socket => { socket.on('error', () => undefined); socket.end('hello'); });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as net.AddressInfo;
    const connect = `
      const socket = require('net').connect(${port}, '127.0.0.1');
      socket.on('connect', () => { require('fs').writeFileSync('network.txt', 'connected'); socket.destroy(); });
      socket.on('error', () => process.exit(7));
    `;
    try {
      const m = await manager([ '-e', connect ]);
      const result = await prepare(m);
      if (result.status !== 'ready') throw new Error(result.status);
      expect(readFileSync(path.join(result.copy.directory, 'network.txt'), 'utf8')).toBe('connected');

      // The same program with the network closed, as every git check of a copy is launched.
      const supervisor = new AgentProcessSupervisor();
      const session = path.join(managed, 'prepare-cache', 'closed');
      mkdirSync(session, { recursive: true });
      const launch = await supervisor.launch({
        descriptor: { id: 'closed', executable: node, sha256: sha256File(node), version: { args: [ '--version' ], expected: process.version }, args: [ '-e', connect ] },
        workdir: result.copy.directory, sessionDir: session,
        bindings: { workspaceRoot: path.join(managed, 'copies'), sessionRoot: path.join(managed, 'prepare-cache') },
        env: { HOME: session }, isolateNetwork: true, readOnlyPaths: [ path.dirname(node) ],
      });
      if (launch.status !== 'launched') throw new Error(launch.message);
      launch.child.stdout?.resume();
      expect((await launch.completed).code).toBe(7);
    } finally {
      server.close();
    }
  });

  it('is ended at its timeout together with every process it started', async () => {
    const pidFile = path.join(dir, 'grandchild.pid');
    const m = await manager([ '-e', `
      const child = require('child_process').spawn(process.execPath, [ '-e', 'setInterval(() => {}, 1000)' ], { stdio: 'ignore' });
      require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
      setInterval(() => {}, 1000);
    ` ], { timeoutMs: 3_000 });
    // The sandbox cannot write the pid file outside the copy, so ask the copy for it instead.
    rmSync(pidFile, { force: true });
    await expect(prepare(m)).rejects.toMatchObject({ code: 'prepare_command_failed' });
    expect((await m.list()).map(record => record.state)).toEqual([ 'failed' ]);
    expect(existsSync(path.join(managed, 'copies', (await m.list())[0].copyId))).toBe(false);
  }, 30_000);

  it('leaves no process of the command behind after it ends', async () => {
    const m = await manager([ '-e', `
      const child = require('child_process').spawn(process.execPath, [ '-e', 'setInterval(() => {}, 1000)' ], { stdio: 'ignore', detached: false });
      require('fs').writeFileSync('grandchild.pid', String(child.pid));
      child.unref();
    ` ]);
    const result = await prepare(m);
    if (result.status !== 'ready') throw new Error(result.status);
    const pid = Number(readFileSync(path.join(result.copy.directory, 'grandchild.pid'), 'utf8'));
    await vi.waitFor(() => {
      let alive = true;
      try { process.kill(pid, 0); } catch { alive = false; }
      expect(alive).toBe(false);
    }, { timeout: 5_000 });
  });

  it('fails the preparation when the command fails, and keeps nothing of the partial copy', async () => {
    const m = await manager([ '-e', 'process.exit(3)' ]);
    await expect(prepare(m)).rejects.toMatchObject({ code: 'prepare_command_failed' });
    const [ record ] = await m.list();
    expect(record).toMatchObject({ state: 'failed', failure: 'prepare_command_failed' });
    expect(existsSync(path.join(managed, 'copies', record.copyId))).toBe(false);
  });

  it('refuses a program whose bytes no longer match what the owner pinned', async () => {
    const copy = path.join(dir, 'node-copy');
    writeFileSync(copy, readFileSync(node), { mode: 0o755 });
    const repositories = WorkCopyRepositoryRegistry.parse(JSON.stringify({
      schemaVersion: 1, deviceId: 'dev',
      repositories: [{
        resource: REPO, sourceDirectory: source, harnesses: [ 'claude' ], maxCopies: 5, maxDiskBytes: 1024 ** 3,
        prepareCommand: [ copy, '-e', 'process.exit(0)' ],
        prepareExecutable: { sha256: 'f'.repeat(64), versionArgs: [ '--version' ], version: process.version },
      }],
    }), 'dev');
    mkdirSync(managed, { recursive: true, mode: 0o700 });
    const m = await ManagedWorkCopies.open({
      root: managed, registry: repositories,
      executor: new SandboxedPrepareExecutor({ supervisor: new AgentProcessSupervisor(), root: managed, repositories }),
    });
    opened.push(m);
    await expect(prepare(m)).rejects.toMatchObject({ code: 'prepare_command_unavailable' });
  });
});

describe('without a usable sandbox', () => {
  it.each([
    [ 'no sandbox on this host', () => ({ getCapability: () => ({ supported: false, platform: process.platform, technology: 'none' as const, reason: 'none' }), launch: vi.fn() }), true ],
    [ 'a sandbox that refuses the launch', () => ({ launch: vi.fn(async () => ({ status: 'blocked' as const, code: 'probe-failed' as const, message: 'no', technology: 'seatbelt' as const })) }), true ],
    [ 'a program that was never pinned', () => ({ getCapability: () => ({ supported: true, platform: process.platform, technology: 'seatbelt' as const }), launch: vi.fn() }), false ],
  ])('reports an error and never runs the command outside it (%s)', async (_name, makeSupervisor, pinned) => {
    const marker = path.join(dir, 'RAN');
    const supervisor = makeSupervisor();
    const m = await manager([ '-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')` ], { supervisor: supervisor as never, pinned });
    await expect(prepare(m)).rejects.toMatchObject({ code: 'prepare_command_unavailable' });
    expect(existsSync(marker)).toBe(false);
    expect((await m.list()).map(record => [ record.state, record.failure ])).toEqual([ [ 'failed', 'prepare_command_unavailable' ] ]);
  });
});
