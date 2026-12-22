import type { Server } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { LoopbackServerInitializer } from '../../src/http/LoopbackServerInitializer';

function fakeServer(): Server {
  return {
    listen: vi.fn(),
    address: vi.fn(() => null),
    close: vi.fn((cb: (error?: Error) => void) => cb()),
  } as unknown as Server;
}

describe('LoopbackServerInitializer', () => {
  it('listens on the loopback address only', async() => {
    const server = fakeServer();
    const initializer = new LoopbackServerInitializer({ createServer: async() => server } as never, 4199);

    await initializer.handle();

    expect(server.listen).toHaveBeenCalledWith(4199, '127.0.0.1');
    await initializer.finalize();
    expect(server.close).toHaveBeenCalledOnce();
  });

  it('keeps socket-path mode unchanged', async() => {
    const server = fakeServer();
    const initializer = new LoopbackServerInitializer({ createServer: async() => server } as never, undefined, '/tmp/xpod-test.sock');

    await initializer.handle();

    expect(server.listen).toHaveBeenCalledWith('/tmp/xpod-test.sock');
  });

  it('requires a port or a socket path', () => {
    expect(() => new LoopbackServerInitializer({} as never)).toThrow('Either Port or Socket');
  });
});
