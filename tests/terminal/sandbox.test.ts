import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock child_process
vi.mock('child_process', () => ({
  spawn: vi.fn(() => ({
    pid: 12345,
    stdin: { write: vi.fn(), end: vi.fn() },
    stdout: { on: vi.fn() },
    stderr: { on: vi.fn() },
    on: vi.fn(),
  })),
  execSync: vi.fn(),
}));

// Mock fs
vi.mock('fs', () => ({
  existsSync: vi.fn((path: string) => {
    const existingPaths = ['/usr', '/lib', '/bin', '/etc/resolv.conf'];
    return existingPaths.includes(path);
  }),
  realpathSync: vi.fn((p: string) => p),
  statSync: vi.fn(() => ({ isDirectory: () => true })),
  writeFileSync: vi.fn(),
  unlinkSync: vi.fn(),
}));

// Mock the logger
vi.mock('@solid/community-server', () => ({
  getLoggerFor: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

import { SandboxFactory, BubblewrapSandbox, MacOSSandbox } from '../../src/terminal/sandbox';
import { parseProcNetDevInterfaces } from '../../src/terminal/sandbox/BubblewrapSandbox';
import type { SandboxConfig } from '../../src/terminal/sandbox';
import { spawn, execSync } from 'child_process';
import { writeFileSync, existsSync, realpathSync, statSync } from 'fs';

describe('Sandbox', () => {
  const defaultConfig: SandboxConfig = {
    workdir: '/home/user/workspace',
    command: '/bin/sh',
    args: [],
    env: { MY_VAR: 'test' },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    (existsSync as unknown as ReturnType<typeof vi.fn>).mockImplementation((p: string) =>
      ['/usr', '/lib', '/bin', '/etc/resolv.conf'].includes(p));
    (realpathSync as unknown as ReturnType<typeof vi.fn>).mockImplementation((p: string) => p);
    (statSync as unknown as ReturnType<typeof vi.fn>).mockImplementation(() => ({ isDirectory: () => true }));
  });

  describe('BubblewrapSandbox', () => {
    it('should check bwrap availability', () => {
      const sandbox = new BubblewrapSandbox();
      
      (execSync as unknown as ReturnType<typeof vi.fn>).mockReturnValue('/usr/bin/bwrap');
      
      // Reset cached value by creating new instance would be needed in real scenario
      expect(typeof sandbox.isAvailable()).toBe('boolean');
    });

    it('should build correct bwrap arguments', () => {
      const sandbox = new BubblewrapSandbox();
      
      // Mock bwrap available
      (execSync as unknown as ReturnType<typeof vi.fn>).mockReturnValue('/usr/bin/bwrap');
      
      sandbox.launch(defaultConfig);
      
      expect(spawn).toHaveBeenCalled();
      const call = (spawn as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(call[0]).toBe('bwrap');
      
      const args = call[1] as string[];
      // Should have namespace isolation
      expect(args).toContain('--unshare-pid');
      // Should bind workdir
      expect(args).toContain('--bind');
      expect(args).toContain('/home/user/workspace');
    });

    it('should add --unshare-net when isolateNetwork is true', () => {
      const sandbox = new BubblewrapSandbox();
      
      sandbox.launch({
        ...defaultConfig,
        isolateNetwork: true,
      });
      
      const call = (spawn as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
      const args = call[1] as string[];
      expect(args).toContain('--unshare-net');
    });

    it('applies CPU, memory and file-size ceilings inside the namespace before the command', () => {
      const sandbox = new BubblewrapSandbox();
      sandbox.launch({
        ...defaultConfig, command: '/usr/bin/node', args: ['worker.js'], isolateNetwork: true,
        limits: { cpuSeconds: 60, memoryBytes: 1024 * 1024 * 1024, fileSizeBytes: 1024 * 1024 },
      });
      const args = (spawn as unknown as ReturnType<typeof vi.fn>).mock.calls[0][1] as string[];
      expect(args).toContain('--unshare-net');
      expect(args.slice(-5)).toEqual([
        '/bin/sh', '-c', 'ulimit -t 60 && ulimit -f 2048 && ulimit -d 1048576 && exec "$0" "$@"', '/usr/bin/node', 'worker.js',
      ]);
    });

    it('treats only a loopback-only namespace as isolated', () => {
      const header = 'Inter-|   Receive\n face |bytes\n';
      expect(parseProcNetDevInterfaces(`${header}    lo: 0 0\n`)).toEqual(['lo']);
      expect(parseProcNetDevInterfaces(`${header}    lo: 0 0\n  eth0: 1 2\n`)).toEqual(['lo', 'eth0']);
    });

    it('should mount workdir read-only and mask directory denyReadPaths with tmpfs and file denyReadPaths with /dev/null', () => {
      const sandbox = new BubblewrapSandbox();
      (existsSync as unknown as ReturnType<typeof vi.fn>).mockImplementation((p: string) =>
        ['/usr', '/lib', '/bin', '/etc/resolv.conf', '/home/user/.ssh', '/home/user/.netrc'].includes(p));
      (statSync as unknown as ReturnType<typeof vi.fn>).mockImplementation((p: string) => ({
        isDirectory: () => p !== '/home/user/.netrc',
      }));

      sandbox.launch({
        ...defaultConfig,
        readOnlyWorkdir: true,
        denyReadPaths: ['/home/user/.ssh', '/home/user/.netrc'],
      });

      const call = (spawn as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
      const args = call[1] as string[];
      expect(args).not.toContain('--bind');
      expect(args.join(' ')).toContain('--ro-bind /home/user/workspace /home/user/workspace');
      expect(args.join(' ')).toContain('--tmpfs /home/user/.ssh --remount-ro /home/user/.ssh');
      expect(args.join(' ')).toContain('--ro-bind /dev/null /home/user/.netrc');
      expect(args.join(' ')).not.toContain('--tmpfs /home/user/.netrc');
    });
  });

  describe('MacOSSandbox', () => {
    it('should check sandbox-exec availability', () => {
      const sandbox = new MacOSSandbox();
      
      // Mock darwin platform
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      (execSync as unknown as ReturnType<typeof vi.fn>).mockReturnValue('/usr/bin/sandbox-exec');
      
      expect(typeof sandbox.isAvailable()).toBe('boolean');
      
      Object.defineProperty(process, 'platform', { value: originalPlatform });
    });

    it('should create sandbox profile and launch', () => {
      const sandbox = new MacOSSandbox();
      
      // Force available
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      (execSync as unknown as ReturnType<typeof vi.fn>).mockReturnValue('/usr/bin/sandbox-exec');
      
      const result = sandbox.launch(defaultConfig);
      
      expect(spawn).toHaveBeenCalled();
      expect(result.technology).toBe('sandbox-exec');
    });

    it('denies network but keeps listed Unix sockets reachable, without a data-segment limit', () => {
      const sandbox = new MacOSSandbox();
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      sandbox.launch({
        ...defaultConfig, isolateNetwork: true, allowUnixSockets: ['/tmp/xpod-gw-1/gateway.sock'],
        limits: { cpuSeconds: 60, memoryBytes: 1024, fileSizeBytes: 512 },
      });
      const profile = String((writeFileSync as unknown as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[1]);
      expect(profile).toContain('(deny network*)');
      expect(profile).toContain('(allow network-outbound (remote unix-socket (path-literal "/tmp/xpod-gw-1/gateway.sock")))');
      expect(profile).toContain('(allow network-outbound (remote unix-socket (path-literal "/private/tmp/xpod-gw-1/gateway.sock")))');
      const args = (spawn as unknown as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[1] as string[];
      expect(args.slice(2, 5)).toEqual(['/bin/sh', '-c', 'ulimit -t 60 && ulimit -f 1 && exec "$0" "$@"']);
    });

    it('should not leak host process.env secrets into sandboxed child environment', () => {
      const sandbox = new MacOSSandbox();
      const prevSecret = process.env.XPOD_SECRET_CELL_KEY;
      const prevDb = process.env.DATABASE_URL;
      process.env.XPOD_SECRET_CELL_KEY = 'host-secret-must-not-leak';
      process.env.DATABASE_URL = 'postgres://host-db-secret';
      try {
        sandbox.launch({
          ...defaultConfig,
          env: { PATH: '/usr/bin', XPOD_AGENT_LOOP_WORKER: '1' },
        });
        const call = (spawn as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
        const spawnOptions = call[2] as { env: Record<string, string> };
        expect(spawnOptions.env).toEqual({
          TERM: 'xterm-256color',
          PATH: '/usr/bin',
          XPOD_AGENT_LOOP_WORKER: '1',
        });
        expect(spawnOptions.env).not.toHaveProperty('XPOD_SECRET_CELL_KEY');
        expect(spawnOptions.env).not.toHaveProperty('DATABASE_URL');
      } finally {
        if (prevSecret === undefined) delete process.env.XPOD_SECRET_CELL_KEY;
        else process.env.XPOD_SECRET_CELL_KEY = prevSecret;
        if (prevDb === undefined) delete process.env.DATABASE_URL;
        else process.env.DATABASE_URL = prevDb;
      }
    });

    it('should omit workdir write allow rule, add explicit deny rules for readOnlyWorkdir and denyReadPaths, and escape Seatbelt quotes', () => {
      const sandbox = new MacOSSandbox();
      sandbox.launch({
        ...defaultConfig,
        workdir: '/Users/alice/ws "quoted"\\dir',
        readOnlyWorkdir: true,
        denyReadPaths: ['/Users/alice/.ssh', '/Users/alice/.aws'],
      });

      const writeCall = (writeFileSync as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
      const profile = String(writeCall[1]);
      expect(profile).not.toContain('(allow file-write* (subpath "/Users/alice/ws');
      expect(profile).toContain('(deny file-write* (subpath "/Users/alice/ws \\"quoted\\"\\\\dir"))');
      expect(profile).toContain('(deny file-read* (subpath "/Users/alice/.ssh"))');
      expect(profile).toContain('(deny file-read* (subpath "/Users/alice/.aws"))');
    });

    it('should expand symlink realpaths for both readOnlyWorkdir and denyReadPaths in Seatbelt profiles', () => {
      const sandbox = new MacOSSandbox();
      (existsSync as unknown as ReturnType<typeof vi.fn>).mockImplementation((p: string) =>
        p === '/Users/alice/ws-link' || p === '/Users/alice/.ssh-link');
      (realpathSync as unknown as ReturnType<typeof vi.fn>).mockImplementation((p: string) => {
        if (p === '/Users/alice/ws-link') return '/Volumes/Data/real-ws';
        if (p === '/Users/alice/.ssh-link') return '/Volumes/Secrets/real-ssh';
        return p;
      });

      sandbox.launch({
        ...defaultConfig,
        workdir: '/Users/alice/ws-link',
        readOnlyWorkdir: true,
        denyReadPaths: ['/Users/alice/.ssh-link'],
      });

      const writeCall = (writeFileSync as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
      const profile = String(writeCall[1]);
      expect(profile).toContain('(deny file-write* (subpath "/Users/alice/ws-link"))');
      expect(profile).toContain('(deny file-write* (subpath "/Volumes/Data/real-ws"))');
      expect(profile).toContain('(deny file-read* (subpath "/Users/alice/.ssh-link"))');
      expect(profile).toContain('(deny file-read* (subpath "/Volumes/Secrets/real-ssh"))');
    });

    it('should deny writes to readonlyPaths residing inside temp directories while skipping Unix sockets', () => {
      const sandbox = new MacOSSandbox();
      sandbox.launch({
        ...defaultConfig,
        readonlyPaths: ['/tmp/xpod-cli-shim-abc123', '/tmp/xpod-gateway.sock'],
      });

      const writeCall = (writeFileSync as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
      const profile = String(writeCall[1]);
      expect(profile).toContain('(deny file-write* (subpath "/tmp/xpod-cli-shim-abc123"))');
      expect(profile).toContain('(deny file-write* (subpath "/private/tmp/xpod-cli-shim-abc123"))');
      expect(profile).not.toContain('(deny file-write* (subpath "/tmp/xpod-gateway.sock"))');
    });
  });

  describe('SandboxFactory', () => {
    it('should return sandbox technology name', () => {
      const tech = SandboxFactory.getTechnology();
      expect(['bubblewrap', 'sandbox-exec', 'none']).toContain(tech);
    });

    it('should launch process', () => {
      const result = SandboxFactory.launch(defaultConfig);
      
      expect(result).toHaveProperty('process');
      expect(result).toHaveProperty('sandboxed');
      expect(result).toHaveProperty('technology');
    });

    it('should check availability', () => {
      expect(typeof SandboxFactory.isAvailable()).toBe('boolean');
    });
  });
});
