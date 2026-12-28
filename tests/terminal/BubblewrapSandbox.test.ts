import { beforeEach, describe, expect, it, vi } from 'vitest';

const spawnMock = vi.fn();
const spawnSyncMock = vi.fn();
const loggerMock = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
};

vi.mock('child_process', () => ({
  spawn: (...args: unknown[]) => spawnMock(...args),
  spawnSync: (...args: unknown[]) => spawnSyncMock(...args),
}));

vi.mock('fs', () => ({
  existsSync: vi.fn((p: string) => ['/usr', '/lib', '/bin', '/etc/resolv.conf'].includes(p)),
  statSync: vi.fn(() => ({ isDirectory: () => true })),
}));

vi.mock('global-logger-factory', () => ({
  getLoggerFor: () => loggerMock,
}));

async function loadFreshBubblewrapSandbox() {
  vi.resetModules();
  const mod = await import('../../src/terminal/sandbox/BubblewrapSandbox');
  return mod.BubblewrapSandbox;
}

describe('BubblewrapSandbox', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    spawnMock.mockReturnValue({
      pid: 12345,
      stdin: { write: vi.fn(), end: vi.fn() },
      stdout: { on: vi.fn() },
      stderr: { on: vi.fn() },
      on: vi.fn(),
    });
  });

  describe('isAvailable', () => {
    it('returns true when the bwrap namespace probe exits with status 0', async () => {
      spawnSyncMock.mockReturnValue({
        status: 0,
        signal: null,
        stdout: '',
        stderr: '',
      });

      const BubblewrapSandbox = await loadFreshBubblewrapSandbox();
      const sandbox = new BubblewrapSandbox();

      expect(sandbox.isAvailable()).toBe(true);
      expect(spawnSyncMock).toHaveBeenCalledTimes(1);
      expect(spawnSyncMock).toHaveBeenCalledWith(
        'bwrap',
        [
          '--unshare-user',
          '--unshare-pid',
          '--unshare-uts',
          '--unshare-ipc',
          '--unshare-cgroup-try',
          '--ro-bind',
          '/',
          '/',
          '/bin/true',
        ],
        expect.objectContaining({
          timeout: 3_000,
          encoding: 'utf8',
          stdio: ['ignore', 'ignore', 'pipe'],
        }),
      );
    });

    it('returns false when bwrap fails with No permissions to create new namespace', async () => {
      spawnSyncMock.mockReturnValue({
        status: 1,
        signal: null,
        stdout: '',
        stderr: 'bwrap: No permissions to create new namespace\n',
      });

      const BubblewrapSandbox = await loadFreshBubblewrapSandbox();
      const sandbox = new BubblewrapSandbox();

      expect(sandbox.isAvailable()).toBe(false);
      expect(spawnSyncMock).toHaveBeenCalledTimes(1);
      expect(loggerMock.warn).toHaveBeenCalledWith(
        expect.stringContaining('No permissions to create new namespace'),
      );
    });

    it('returns false when spawnSync reports an error or times out', async () => {
      spawnSyncMock.mockReturnValue({
        status: null,
        signal: 'SIGTERM',
        stdout: '',
        stderr: '',
        error: Object.assign(new Error('spawnSync bwrap ETIMEDOUT'), { code: 'ETIMEDOUT' }),
      });

      const BubblewrapSandbox = await loadFreshBubblewrapSandbox();
      const sandbox = new BubblewrapSandbox();

      expect(sandbox.isAvailable()).toBe(false);
      expect(spawnSyncMock).toHaveBeenCalledTimes(1);
    });

    it('returns false when spawnSync throws unexpectedly', async () => {
      spawnSyncMock.mockImplementation(() => {
        throw new Error('ENOENT');
      });

      const BubblewrapSandbox = await loadFreshBubblewrapSandbox();
      const sandbox = new BubblewrapSandbox();

      expect(sandbox.isAvailable()).toBe(false);
      expect(spawnSyncMock).toHaveBeenCalledTimes(1);
    });

    it('caches successful probe results across repeated calls and instances', async () => {
      spawnSyncMock.mockReturnValue({
        status: 0,
        signal: null,
        stdout: '',
        stderr: '',
      });

      const BubblewrapSandbox = await loadFreshBubblewrapSandbox();
      const first = new BubblewrapSandbox();
      const second = new BubblewrapSandbox();

      expect(first.isAvailable()).toBe(true);
      expect(first.isAvailable()).toBe(true);
      expect(second.isAvailable()).toBe(true);
      expect(spawnSyncMock).toHaveBeenCalledTimes(1);
    });

    it('caches failed probe results across repeated calls and instances', async () => {
      spawnSyncMock.mockReturnValue({
        status: 1,
        signal: null,
        stdout: '',
        stderr: 'bwrap: No permissions to create new namespace\n',
      });

      const BubblewrapSandbox = await loadFreshBubblewrapSandbox();
      const first = new BubblewrapSandbox();
      const second = new BubblewrapSandbox();

      expect(first.isAvailable()).toBe(false);
      expect(first.isAvailable()).toBe(false);
      expect(second.isAvailable()).toBe(false);
      expect(spawnSyncMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('launch / buildArgs', () => {
    it('passes --unshare-cgroup-try instead of --unshare-cgroup and keeps --unshare-user', async () => {
      const BubblewrapSandbox = await loadFreshBubblewrapSandbox();
      const sandbox = new BubblewrapSandbox();

      sandbox.launch({
        workdir: '/home/user/workspace',
        command: '/bin/sh',
        args: ['-c', 'echo ok'],
        env: { FOO: 'bar' },
      });

      expect(spawnMock).toHaveBeenCalledTimes(1);
      const [cmd, args] = spawnMock.mock.calls[0] as [string, string[]];
      expect(cmd).toBe('bwrap');
      expect(args).toContain('--unshare-user');
      expect(args).toContain('--unshare-pid');
      expect(args).toContain('--unshare-uts');
      expect(args).toContain('--unshare-ipc');
      expect(args).toContain('--unshare-cgroup-try');
      expect(args).not.toContain('--unshare-cgroup');
    });
  });
});
