import { createConnection, createServer, type AddressInfo, type Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccessRoute, P2PSession, P2PSignalingClient, P2PTransportCandidate, RawTcpP2PConnectAttempt } from '../../src/edge/reachability';
import {
  createP2PDataPlaneFetch,
  createRawTcpHolePunchCandidates,
  createTcpP2PDataPlaneTransport,
} from '../../src/edge/reachability';
import { EdgeNodeAgent } from '../../src/edge/EdgeNodeAgent';
import { EdgeNodeCapabilityDetector } from '../../src/edge/EdgeNodeCapabilityDetector';

describe('EdgeNodeAgent P2P raw TCP route advertisement', () => {
  let agent: EdgeNodeAgent | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })));
  });

  afterEach(() => {
    agent?.stop();
    agent = undefined;
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('reports the public route state in heartbeat metadata and tolerates a failing reader', async () => {
    const publicRoute = vi.fn()
      .mockResolvedValueOnce({ configured: false, available: false })
      .mockRejectedValue(new Error('api child down'));
    agent = new EdgeNodeAgent();
    await agent.start({
      signalEndpoint: 'https://cluster.example/api/signal',
      nodeId: 'node-1',
      nodeToken: 'node-token',
      baseUrl: 'https://node-1.pods.example/',
      enableNetworkDetection: false,
      intervalMs: 1000,
      publicRoute,
    });

    await vi.waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(1);
    });
    const first = JSON.parse((fetch as any).mock.calls[0][1].body);
    expect(first.metadata.publicRoute).toEqual({ configured: false, available: false });

    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(2);
    });
    const second = JSON.parse((fetch as any).mock.calls[1][1].body);
    expect(second.metadata?.publicRoute).toBeUndefined();
  });

  it('reports validated modelGateway capabilities in heartbeat metadata and tolerates invalid/failing suppliers', async () => {
    const modelGatewaySupplier = vi.fn()
      .mockResolvedValueOnce({
        schemaVersion: '1',
        tier: 'tier1',
        nodeId: 'node-1',
        online: true,
        reportedAt: new Date().toISOString(),
        ttlSeconds: 90,
        health: { status: 'healthy', latencyMs: 12, lastCheckedAt: new Date().toISOString() },
        models: [{ id: 'whisper-small', modalities: ['stt'], isolationMode: 'external-http-sidecar' }],
      })
      .mockResolvedValueOnce({
        schemaVersion: '1',
        tier: 'tier1',
        nodeId: 'wrong-node',
        online: true,
        ttlSeconds: 90,
        health: { status: 'healthy', lastCheckedAt: new Date().toISOString() },
        models: [],
      })
      .mockRejectedValue(new Error('sidecar unreachable'));
    agent = new EdgeNodeAgent();
    await agent.start({
      signalEndpoint: 'https://cluster.example/api/signal',
      nodeId: 'node-1',
      nodeToken: 'node-token',
      baseUrl: 'https://node-1.pods.example/',
      enableNetworkDetection: false,
      intervalMs: 1000,
      modelGatewaySupplier,
    });

    await vi.waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(1);
    });
    const first = JSON.parse((fetch as any).mock.calls[0][1].body);
    expect(first.metadata.capabilities.modelGateway).toMatchObject({
      schemaVersion: '1',
      tier: 'tier1',
      nodeId: 'node-1',
      online: true,
    });

    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(2);
    });
    const second = JSON.parse((fetch as any).mock.calls[1][1].body);
    expect(second.metadata?.capabilities?.modelGateway).toBeUndefined();

    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(3);
    });
    const third = JSON.parse((fetch as any).mock.calls[2][1].body);
    expect(third.metadata?.capabilities?.modelGateway).toBeUndefined();
  });

  it('advertises a managed raw TCP p2p route in heartbeat metadata when p2p is enabled', async () => {
    const signaling: P2PSignalingClient = {
      createP2PSession: vi.fn(),
      listP2PSessions: vi.fn(async () => []),
      getP2PSession: vi.fn(),
      addP2PCandidates: vi.fn(),
    };
    agent = new EdgeNodeAgent();
    await agent.start({
      signalEndpoint: 'https://cluster.example/api/signal',
      nodeId: 'node-1',
      nodeToken: 'node-token',
      baseUrl: 'https://node-1.pods.example/',
      enableNetworkDetection: false,
      metadata: {
        routes: [
          {
            id: 'user-tunnel',
            kind: 'user-tunnel',
            targetUrl: 'https://tunnel.example/',
            priority: 50,
            requiresManagedClient: false,
            visibility: 'public',
            health: 'healthy',
          },
        ],
      },
      p2p: {
        enabled: true,
        targetBaseUrl: 'http://127.0.0.1:3000/',
        label: 'xpod-p2p-http',
        signaling,
      },
    });

    await vi.waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(1);
    });
    const [, init] = (fetch as any).mock.calls[0];
    const payload = JSON.parse(init.body);

    expect(payload.metadata.routes).toEqual([
      expect.objectContaining({ id: 'user-tunnel', kind: 'user-tunnel' }),
      expect.objectContaining({
        id: 'loopback',
        kind: 'loopback',
        targetUrl: 'http://127.0.0.1:3000/',
        priority: 10,
        requiresManagedClient: true,
        visibility: 'local-only',
        health: 'healthy',
      }),
      expect.objectContaining({
        id: 'p2p-raw-tcp',
        nodeId: 'node-1',
        canonicalUrl: 'https://node-1.pods.example/',
        kind: 'p2p',
        targetUrl: 'tcp-punch://node/node-1',
        priority: 40,
        requiresManagedClient: true,
        visibility: 'authorized-client',
        health: 'healthy',
        metadata: {
          protocols: {
            'raw-tcp-hole-punch': {
              enabled: true,
              label: 'xpod-p2p-http',
            },
          },
        },
      }),
    ]);
  });

  it('does not advertise a p2p route when p2p is explicitly disabled', async () => {
    agent = new EdgeNodeAgent();
    await agent.start({
      signalEndpoint: 'https://cluster.example/api/signal',
      nodeId: 'node-1',
      nodeToken: 'node-token',
      enableNetworkDetection: false,
      p2p: {
        enabled: 'false',
        targetBaseUrl: 'http://127.0.0.1:3000/',
      },
    });

    await vi.waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(1);
    });
    const [, init] = (fetch as any).mock.calls[0];
    const payload = JSON.parse(init.body);

    // Disabling p2p removes the p2p route; the runtime's own loopback access
    // point is a fact about this host and is still reported.
    expect(payload.metadata?.routes).toEqual([
      expect.objectContaining({
        id: 'loopback',
        kind: 'loopback',
        targetUrl: 'http://127.0.0.1:3000/',
        priority: 10,
        requiresManagedClient: true,
        visibility: 'local-only',
        health: 'healthy',
      }),
    ]);
  });

  it('advertises managed LAN HTTP routes from detected private interface addresses without marking them reachable', async () => {
    const detectNetwork = vi.spyOn(EdgeNodeCapabilityDetector.prototype, 'detectNetworkAddresses')
      .mockResolvedValue({
        ipv4: '172.19.0.6',
        ipv6: 'fd00::10',
        hasPublicIPv6: false,
      } as any);
    const signaling: P2PSignalingClient = {
      createP2PSession: vi.fn(),
      listP2PSessions: vi.fn(async () => []),
      getP2PSession: vi.fn(),
      addP2PCandidates: vi.fn(),
    };
    agent = new EdgeNodeAgent();

    try {
      await agent.start({
        signalEndpoint: 'https://cluster.example/api/signal',
        nodeId: 'node-1',
        nodeToken: 'node-token',
        baseUrl: 'https://node-1.pods.example/',
        metadata: {
          routes: [
            {
              id: 'user-tunnel',
              kind: 'user-tunnel',
              targetUrl: 'https://tunnel.example/',
              priority: 50,
              requiresManagedClient: false,
              visibility: 'public',
              health: 'healthy',
            },
            {
              id: 'lan-ipv4-http',
              kind: 'lan',
              targetUrl: 'http://172.19.0.5:16310/',
              priority: 20,
              requiresManagedClient: true,
              visibility: 'authorized-client',
              health: 'unknown',
            },
          ],
        },
        p2p: {
          enabled: true,
          targetBaseUrl: 'http://127.0.0.1:16310/',
          signaling,
        },
      });

      await vi.waitFor(() => {
        expect(fetch).toHaveBeenCalledTimes(1);
      });
      const [, init] = (fetch as any).mock.calls[0];
      const payload = JSON.parse(init.body);

      expect(payload.metadata.routes).toEqual([
        expect.objectContaining({ id: 'user-tunnel', kind: 'user-tunnel' }),
      expect.objectContaining({
        id: 'loopback',
        kind: 'loopback',
        targetUrl: 'http://127.0.0.1:16310/',
        priority: 10,
        requiresManagedClient: true,
        visibility: 'local-only',
        health: 'healthy',
      }),
        expect.objectContaining({
          id: 'lan-ipv4-http',
          kind: 'lan',
          targetUrl: 'http://172.19.0.6:16310/',
          priority: 20,
          requiresManagedClient: true,
          visibility: 'authorized-client',
          health: 'unknown',
        }),
        expect.objectContaining({
          id: 'lan-ipv6-http',
          kind: 'lan',
          targetUrl: 'http://[fd00::10]:16310/',
          priority: 20,
          requiresManagedClient: true,
          visibility: 'authorized-client',
          health: 'unknown',
        }),
        expect.objectContaining({ id: 'p2p-raw-tcp', kind: 'p2p' }),
      ]);
      expect(payload.metadata.routes).not.toContainEqual(
        expect.objectContaining({
          id: 'lan-ipv4-http',
          targetUrl: 'http://172.19.0.5:16310/',
        }),
      );
      expect(detectNetwork).toHaveBeenCalled();
    } finally {
      detectNetwork.mockRestore();
    }
  });

  it('does not advertise loopback interface addresses as managed LAN routes', async () => {
    const detectNetwork = vi.spyOn(EdgeNodeCapabilityDetector.prototype, 'detectNetworkAddresses')
      .mockResolvedValue({
        ipv4: '127.0.0.1',
        ipv6: '::1',
        hasPublicIPv6: false,
      } as any);
    const signaling: P2PSignalingClient = {
      createP2PSession: vi.fn(),
      listP2PSessions: vi.fn(async () => []),
      getP2PSession: vi.fn(),
      addP2PCandidates: vi.fn(),
    };
    agent = new EdgeNodeAgent();

    try {
      await agent.start({
        signalEndpoint: 'https://cluster.example/api/signal',
        nodeId: 'node-1',
        nodeToken: 'node-token',
        baseUrl: 'https://node-1.pods.example/',
        p2p: {
          enabled: true,
          targetBaseUrl: 'http://127.0.0.1:16310/',
          signaling,
        },
      });

      await vi.waitFor(() => {
        expect(fetch).toHaveBeenCalledTimes(1);
      });
      const [, init] = (fetch as any).mock.calls[0];
      const payload = JSON.parse(init.body);

      expect(payload.metadata.routes).toEqual([
      expect.objectContaining({
        id: 'loopback',
        kind: 'loopback',
        targetUrl: 'http://127.0.0.1:16310/',
        priority: 10,
        requiresManagedClient: true,
        visibility: 'local-only',
        health: 'healthy',
      }),
        expect.objectContaining({ id: 'p2p-raw-tcp', kind: 'p2p' }),
      ]);
    } finally {
      detectNetwork.mockRestore();
    }
  });

  it('does not advertise malformed IPv4 or IPv6 link-local addresses as managed LAN routes', async () => {
    const detectNetwork = vi.spyOn(EdgeNodeCapabilityDetector.prototype, 'detectNetworkAddresses')
      .mockResolvedValue({
        ipv4: '10oops.1.2.3',
        ipv6: 'fe80::1',
        hasPublicIPv6: false,
      } as any);
    const signaling: P2PSignalingClient = {
      createP2PSession: vi.fn(),
      listP2PSessions: vi.fn(async () => []),
      getP2PSession: vi.fn(),
      addP2PCandidates: vi.fn(),
    };
    agent = new EdgeNodeAgent();

    try {
      await agent.start({
        signalEndpoint: 'https://cluster.example/api/signal',
        nodeId: 'node-1',
        nodeToken: 'node-token',
        baseUrl: 'https://node-1.pods.example/',
        p2p: {
          enabled: true,
          targetBaseUrl: 'http://127.0.0.1:16310/',
          signaling,
        },
      });

      await vi.waitFor(() => {
        expect(fetch).toHaveBeenCalledTimes(1);
      });
      const [, init] = (fetch as any).mock.calls[0];
      const payload = JSON.parse(init.body);

      expect(payload.metadata.routes).toEqual([
      expect.objectContaining({
        id: 'loopback',
        kind: 'loopback',
        targetUrl: 'http://127.0.0.1:16310/',
        priority: 10,
        requiresManagedClient: true,
        visibility: 'local-only',
        health: 'healthy',
      }),
        expect.objectContaining({ id: 'p2p-raw-tcp', kind: 'p2p' }),
      ]);
    } finally {
      detectNetwork.mockRestore();
    }
  });

  it('refreshes generated LAN routes on later heartbeats when the detected address changes', async () => {
    const detectNetwork = vi.spyOn(EdgeNodeCapabilityDetector.prototype, 'detectNetworkAddresses')
      .mockResolvedValueOnce({
        ipv4: '172.19.0.6',
        hasPublicIPv6: false,
      } as any)
      .mockResolvedValue({
        ipv4: '172.19.0.7',
        hasPublicIPv6: false,
      } as any);
    const signaling: P2PSignalingClient = {
      createP2PSession: vi.fn(),
      listP2PSessions: vi.fn(async () => []),
      getP2PSession: vi.fn(),
      addP2PCandidates: vi.fn(),
    };
    agent = new EdgeNodeAgent();

    try {
      await agent.start({
        signalEndpoint: 'https://cluster.example/api/signal',
        nodeId: 'node-1',
        nodeToken: 'node-token',
        baseUrl: 'https://node-1.pods.example/',
        intervalMs: 1_000,
        p2p: {
          enabled: true,
          targetBaseUrl: 'http://127.0.0.1:16310/',
          signaling,
        },
      });

      await vi.waitFor(() => {
        expect(fetch).toHaveBeenCalledTimes(1);
      });
      await vi.advanceTimersByTimeAsync(61_000);
      await vi.waitFor(() => {
        expect(fetch).toHaveBeenCalledTimes(62);
      });
      const [, init] = (fetch as any).mock.calls.at(-1);
      const payload = JSON.parse(init.body);

      expect(payload.metadata.routes).toContainEqual(
        expect.objectContaining({
          id: 'lan-ipv4-http',
          targetUrl: 'http://172.19.0.7:16310/',
        }),
      );
      expect(payload.metadata.routes).not.toContainEqual(
        expect.objectContaining({
          id: 'lan-ipv4-http',
          targetUrl: 'http://172.19.0.6:16310/',
        }),
      );
    } finally {
      detectNetwork.mockRestore();
    }
  });

  it('starts a node-side raw TCP P2P accept loop when p2p is enabled', async () => {
    const signalingCalls: string[] = [];
    const signaling: P2PSignalingClient = {
      createP2PSession: vi.fn(),
      listP2PSessions: vi.fn(async () => {
        signalingCalls.push('list');
        return [];
      }),
      getP2PSession: vi.fn(),
      addP2PCandidates: vi.fn(),
    };
    agent = new EdgeNodeAgent();
    await agent.start({
      signalEndpoint: 'https://cluster.example/api/signal',
      nodeId: 'node-1',
      nodeToken: 'node-token',
      baseUrl: 'https://node-1.pods.example/',
      enableNetworkDetection: false,
      p2p: {
        enabled: true,
        targetBaseUrl: 'http://127.0.0.1:3000/',
        signaling,
        acceptIntervalMs: 1_000,
      },
    });

    await vi.waitFor(() => {
      expect(signaling.listP2PSessions).toHaveBeenCalledTimes(1);
    });
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => {
      expect(signaling.listP2PSessions).toHaveBeenCalledTimes(2);
    });

    expect(signalingCalls).toEqual(['list', 'list']);
  });

  it('does not synthesize node P2P candidate host from network detection when signal can observe the address', async () => {
    const localPort = await reserveTcpPort();
    const plan = {
      bucket: 209,
      boundary: 777,
      rendezvousTimeSeconds: 0,
      ports: [localPort],
    };
    const clientCandidates = createRawTcpHolePunchCandidates({
      role: 'client',
      sourceId: 'device-1',
      host: '127.0.0.1',
      plan,
    });
    const session: P2PSession = {
      sessionId: 'p2p_agent_observed_node_address',
      kind: 'p2p',
      nodeId: 'node-1',
      clientId: 'device-1',
      createdAt: new Date(0).toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      auditId: 'audit-agent-observed-node',
      nodeCandidates: [p2pRoute],
      signalingUrl: 'https://cluster.example/v1/signal/nodes/node-1/sessions/p2p_agent_observed_node_address',
      capabilities: ['tcp-punch'],
      candidates: clientCandidates,
    };
    let update: Parameters<P2PSignalingClient['addP2PCandidates']>[1] | undefined;
    const signaling: P2PSignalingClient = {
      createP2PSession: vi.fn(),
      listP2PSessions: vi.fn(async () => [session]),
      getP2PSession: vi.fn(),
      addP2PCandidates: vi.fn(async (_sessionIdOrUrl, request) => {
        update = request;
        return {
          ...session,
          candidates: [...clientCandidates, ...(request.candidates as P2PTransportCandidate[])],
        };
      }),
    };
    const networkInfoSpy = vi.spyOn(EdgeNodeAgent.prototype as any, 'getNetworkInfo')
      .mockResolvedValue({ ipv4: '198.51.100.30' });
    agent = new EdgeNodeAgent();

    try {
      await agent.start({
        signalEndpoint: 'https://cluster.example/api/signal',
        nodeId: 'node-1',
        nodeToken: 'node-token',
        baseUrl: 'https://node-1.pods.example/',
        enableNetworkDetection: false,
        p2p: {
          enabled: true,
          targetBaseUrl: 'http://127.0.0.1:3000/',
          signaling,
          acceptIntervalMs: 1_000,
          connectSocket: async () => {
            throw new Error('stop after candidate advertisement');
          },
        },
      });

      await vi.waitFor(() => {
        expect(signaling.addP2PCandidates).toHaveBeenCalledTimes(1);
      });
      expect(update?.candidates).toHaveLength(1);
      expect(update?.candidates[0]).toEqual(
        expect.objectContaining({
          role: 'node',
          sourceId: 'node-1',
          port: localPort,
        }),
      );
      const candidate = update?.candidates[0] as P2PTransportCandidate;
      expect(candidate.host).toBeUndefined();
      expect(candidate.address).toBeUndefined();
      expect(candidate.url).toBeUndefined();
      expect(networkInfoSpy).not.toHaveBeenCalled();
    } finally {
      networkInfoSpy.mockRestore();
    }
  });


  it('attaches accepted raw TCP P2P sockets to the configured local target base URL', async () => {
    vi.useRealTimers();
    const { clientSocket, serverSocket, close } = await createSocketPair();
    const localPort = await reserveTcpPort();
    const plan = {
      bucket: 205,
      boundary: 777,
      rendezvousTimeSeconds: 0,
      ports: [localPort],
    };
    const clientCandidates = createRawTcpHolePunchCandidates({
      role: 'client',
      sourceId: 'device-1',
      host: '127.0.0.1',
      plan,
    });
    const session: P2PSession = {
      sessionId: 'p2p_agent_loop',
      kind: 'p2p',
      nodeId: 'node-1',
      clientId: 'device-1',
      createdAt: new Date(0).toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      auditId: 'audit-agent-loop',
      nodeCandidates: [p2pRoute],
      signalingUrl: 'https://cluster.example/v1/signal/nodes/node-1/sessions/p2p_agent_loop',
      capabilities: ['tcp-punch'],
      candidates: clientCandidates,
    };
    let listed = false;
    let updatedSession: P2PSession | undefined;
    const signaling: P2PSignalingClient = {
      createP2PSession: vi.fn(),
      listP2PSessions: vi.fn(async () => {
        if (listed) {
          return [];
        }
        listed = true;
        return [session];
      }),
      getP2PSession: vi.fn(),
      addP2PCandidates: vi.fn(async (_sessionIdOrUrl, request) => {
        updatedSession = {
          ...session,
          candidates: [...clientCandidates, ...(request.candidates as P2PTransportCandidate[])],
        };
        return updatedSession;
      }),
    };
    const attempts: RawTcpP2PConnectAttempt[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url === 'https://cluster.example/api/signal') {
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url === 'http://127.0.0.1:3000/alice/agent-loop.txt') {
        return new Response('agent loop response', { status: 200, headers: { 'content-type': 'text/plain' } });
      }
      return new Response(`unexpected fetch ${url}`, { status: 500 });
    });
    vi.stubGlobal('fetch', fetchMock);
    agent = new EdgeNodeAgent();

    try {
      await agent.start({
        signalEndpoint: 'https://cluster.example/api/signal',
        nodeId: 'node-1',
        nodeToken: 'node-token',
        baseUrl: 'https://node-1.pods.example/',
        enableNetworkDetection: false,
        p2p: {
          enabled: true,
          targetBaseUrl: 'http://127.0.0.1:3000/',
          host: '127.0.0.1',
          signaling,
          acceptIntervalMs: 1_000,
          connectSocket: async (attempt) => {
            attempts.push(attempt);
            return serverSocket;
          },
        },
      });
      await vi.waitFor(() => {
        expect(signaling.addP2PCandidates).toHaveBeenCalledTimes(1);
      });
      const clientTransport = createTcpP2PDataPlaneTransport({
        remoteHost: '127.0.0.1',
        remotePort: localPort,
        socket: clientSocket,
        timeoutMs: 2_000,
      });
      const fetchViaP2P = createP2PDataPlaneFetch({ route: p2pRoute, transport: clientTransport });

      const response = await fetchViaP2P('https://node-1.pods.example/alice/agent-loop.txt');

      expect(response.status).toBe(200);
      await expect(response.text()).resolves.toBe('agent loop response');
      expect(updatedSession?.candidates.filter((candidate) => candidate.role === 'node')).toEqual([
        expect.objectContaining({ sourceId: 'node-1', host: '127.0.0.1', port: localPort }),
      ]);
      expect(attempts).toEqual([
        expect.objectContaining({
          local: expect.objectContaining({ sourceId: 'node-1', port: localPort }),
          remote: expect.objectContaining({ sourceId: 'device-1', port: localPort }),
        }),
      ]);
      expect(fetchMock).toHaveBeenCalledWith(
        'http://127.0.0.1:3000/alice/agent-loop.txt',
        expect.objectContaining({ method: 'GET' }),
      );
      clientTransport.close();
    } finally {
      await close();
    }
  });


  it('reports accepted raw TCP P2P sessions through the node-side accept callback', async () => {
    vi.useRealTimers();
    const { clientSocket, serverSocket, close } = await createSocketPair();
    const localPort = await reserveTcpPort();
    const plan = {
      bucket: 207,
      boundary: 777,
      rendezvousTimeSeconds: 0,
      ports: [localPort],
    };
    const clientCandidates = createRawTcpHolePunchCandidates({
      role: 'client',
      sourceId: 'device-1',
      host: '127.0.0.1',
      plan,
    });
    const session: P2PSession = {
      sessionId: 'p2p_agent_callback',
      kind: 'p2p',
      nodeId: 'node-1',
      clientId: 'device-1',
      createdAt: new Date(0).toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      auditId: 'audit-agent-callback',
      nodeCandidates: [p2pRoute],
      signalingUrl: 'https://cluster.example/v1/signal/nodes/node-1/sessions/p2p_agent_callback',
      capabilities: ['tcp-punch'],
      candidates: clientCandidates,
    };
    let listed = false;
    const signaling: P2PSignalingClient = {
      createP2PSession: vi.fn(),
      listP2PSessions: vi.fn(async () => {
        if (listed) {
          return [];
        }
        listed = true;
        return [session];
      }),
      getP2PSession: vi.fn(),
      addP2PCandidates: vi.fn(async (_sessionIdOrUrl, request) => ({
        ...session,
        candidates: [...clientCandidates, ...(request.candidates as P2PTransportCandidate[])],
      })),
    };
    const acceptedEvents: Array<{
      sessionId: string;
      nodeId: string;
      clientId: string;
      localCandidateCount: number;
      remoteCandidateCount: number;
      nodeAddress: string;
      clientAddress: string;
      acceptedAt: string;
    }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url === 'https://cluster.example/api/signal') {
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url === 'http://127.0.0.1:3000/alice/agent-callback.txt') {
        return new Response('agent callback response', { status: 200, headers: { 'content-type': 'text/plain' } });
      }
      return new Response(`unexpected fetch ${url}`, { status: 500 });
    });
    vi.stubGlobal('fetch', fetchMock);
    agent = new EdgeNodeAgent();

    try {
      await agent.start({
        signalEndpoint: 'https://cluster.example/api/signal',
        nodeId: 'node-1',
        nodeToken: 'node-token',
        baseUrl: 'https://node-1.pods.example/',
        enableNetworkDetection: false,
        p2p: {
          enabled: true,
          targetBaseUrl: 'http://127.0.0.1:3000/',
          host: '127.0.0.1',
          signaling,
          acceptIntervalMs: 1_000,
          connectSocket: async () => serverSocket,
          onP2PAccept: (event) => acceptedEvents.push(event),
        },
      });
      await vi.waitFor(() => {
        expect(acceptedEvents).toHaveLength(1);
      });
      const clientTransport = createTcpP2PDataPlaneTransport({
        remoteHost: '127.0.0.1',
        remotePort: localPort,
        socket: clientSocket,
        timeoutMs: 2_000,
      });
      const fetchViaP2P = createP2PDataPlaneFetch({ route: p2pRoute, transport: clientTransport });
      const response = await fetchViaP2P('https://node-1.pods.example/alice/agent-callback.txt');

      expect(response.status).toBe(200);
      await expect(response.text()).resolves.toBe('agent callback response');
      expect(acceptedEvents).toEqual([
        {
          sessionId: 'p2p_agent_callback',
          nodeId: 'node-1',
          clientId: 'device-1',
          localCandidateCount: 1,
          remoteCandidateCount: 1,
          nodeAddress: 'explicit-host',
          clientAddress: 'explicit-host',
          acceptedAt: expect.any(String),
        },
      ]);
      expect(Date.parse(acceptedEvents[0].acceptedAt)).not.toBeNaN();
      clientTransport.close();
    } finally {
      await close();
    }
  });

  it('reports signal-observed node address evidence when the accept loop submits port-only candidates', async () => {
    vi.useRealTimers();
    const { clientSocket, serverSocket, close } = await createSocketPair();
    const localPort = await reserveTcpPort();
    const plan = {
      bucket: 209,
      boundary: 777,
      rendezvousTimeSeconds: 0,
      ports: [localPort],
    };
    const clientCandidates = createRawTcpHolePunchCandidates({
      role: 'client',
      sourceId: 'device-1',
      host: '127.0.0.1',
      plan,
    });
    const session: P2PSession = {
      sessionId: 'p2p_agent_observed',
      kind: 'p2p',
      nodeId: 'node-1',
      clientId: 'device-1',
      createdAt: new Date(0).toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      auditId: 'audit-agent-observed',
      nodeCandidates: [p2pRoute],
      signalingUrl: 'https://cluster.example/v1/signal/nodes/node-1/sessions/p2p_agent_observed',
      capabilities: ['tcp-punch'],
      candidates: clientCandidates,
    };
    let listed = false;
    const signaling: P2PSignalingClient = {
      createP2PSession: vi.fn(),
      listP2PSessions: vi.fn(async () => {
        if (listed) {
          return [];
        }
        listed = true;
        return [session];
      }),
      getP2PSession: vi.fn(),
      addP2PCandidates: vi.fn(async (_sessionIdOrUrl, request) => ({
        ...session,
        candidates: [
          ...clientCandidates,
          ...(request.candidates as P2PTransportCandidate[]).map((candidate) => ({
            ...candidate,
            address: '198.51.100.77',
          })),
        ],
      })),
    };
    const acceptedEvents: Array<{
      nodeAddress?: string;
      clientAddress?: string;
    }> = [];
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })));
    agent = new EdgeNodeAgent();

    try {
      await agent.start({
        signalEndpoint: 'https://cluster.example/api/signal',
        nodeId: 'node-1',
        nodeToken: 'node-token',
        baseUrl: 'https://node-1.pods.example/',
        enableNetworkDetection: false,
        p2p: {
          enabled: true,
          targetBaseUrl: 'http://127.0.0.1:3000/',
          signaling,
          acceptIntervalMs: 1_000,
          connectSocket: async () => serverSocket,
          onP2PAccept: (event) => acceptedEvents.push(event),
        },
      });

      await vi.waitFor(() => {
        expect(acceptedEvents).toHaveLength(1);
      });
      expect(acceptedEvents[0]).toMatchObject({
        nodeAddress: 'signal-observed',
        clientAddress: 'explicit-host',
      });
      clientSocket.destroy();
    } finally {
      await close();
    }
  });

  it('does not accept the same raw TCP P2P session more than once while it remains listed', async () => {
    vi.useRealTimers();
    const socketPairs: Array<Awaited<ReturnType<typeof createSocketPair>>> = [];
    const localPort = await reserveTcpPort();
    const plan = {
      bucket: 208,
      boundary: 777,
      rendezvousTimeSeconds: 0,
      ports: [localPort],
    };
    const clientCandidates = createRawTcpHolePunchCandidates({
      role: 'client',
      sourceId: 'device-1',
      host: '127.0.0.1',
      plan,
    });
    const session: P2PSession = {
      sessionId: 'p2p_agent_duplicate',
      kind: 'p2p',
      nodeId: 'node-1',
      clientId: 'device-1',
      createdAt: new Date(0).toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      auditId: 'audit-agent-duplicate',
      nodeCandidates: [p2pRoute],
      signalingUrl: 'https://cluster.example/v1/signal/nodes/node-1/sessions/p2p_agent_duplicate',
      capabilities: ['tcp-punch'],
      candidates: clientCandidates,
    };
    let updatedSession: P2PSession | undefined;
    const signaling: P2PSignalingClient = {
      createP2PSession: vi.fn(),
      listP2PSessions: vi.fn(async () => [updatedSession ?? session]),
      getP2PSession: vi.fn(),
      addP2PCandidates: vi.fn(async (_sessionIdOrUrl, request) => {
        updatedSession = {
          ...session,
          candidates: [...clientCandidates, ...(request.candidates as P2PTransportCandidate[])],
        };
        return updatedSession;
      }),
    };
    const acceptedEvents: string[] = [];
    const attempts: RawTcpP2PConnectAttempt[] = [];
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })));
    agent = new EdgeNodeAgent();

    try {
      await agent.start({
        signalEndpoint: 'https://cluster.example/api/signal',
        nodeId: 'node-1',
        nodeToken: 'node-token',
        baseUrl: 'https://node-1.pods.example/',
        enableNetworkDetection: false,
        p2p: {
          enabled: true,
          targetBaseUrl: 'http://127.0.0.1:3000/',
          host: '127.0.0.1',
          signaling,
          acceptIntervalMs: 20,
          connectSocket: async (attempt) => {
            attempts.push(attempt);
            const pair = await createSocketPair();
            socketPairs.push(pair);
            return pair.serverSocket;
          },
          onP2PAccept: (event) => acceptedEvents.push(event.sessionId),
        },
      });

      await vi.waitFor(() => {
        expect(acceptedEvents).toEqual(['p2p_agent_duplicate']);
      });
      await sleepTest(80);

      expect(acceptedEvents).toEqual(['p2p_agent_duplicate']);
      expect(attempts).toHaveLength(1);
      expect(signaling.addP2PCandidates).toHaveBeenCalledTimes(1);
    } finally {
      for (const pair of socketPairs) {
        await pair.close();
      }
    }
  });

  it('applies the configured raw TCP winner selection window on the node-side accept loop', async () => {
    vi.useRealTimers();
    const wrongPair = await createSocketPair();
    const winnerPair = await createSocketPair();
    const wrongRemotePort = 45_000;
    const winningRemotePort = 44_000;
    const plan = {
      bucket: 206,
      boundary: 777,
      rendezvousTimeSeconds: 0,
      ports: [wrongRemotePort, winningRemotePort],
    };
    const clientCandidates = createRawTcpHolePunchCandidates({
      role: 'client',
      sourceId: 'device-1',
      host: '127.0.0.1',
      plan,
    });
    const session: P2PSession = {
      sessionId: 'p2p_agent_winner',
      kind: 'p2p',
      nodeId: 'node-1',
      clientId: 'device-1',
      createdAt: new Date(0).toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      auditId: 'audit-agent-winner',
      nodeCandidates: [p2pRoute],
      signalingUrl: 'https://cluster.example/v1/signal/nodes/node-1/sessions/p2p_agent_winner',
      capabilities: ['tcp-punch'],
      candidates: clientCandidates,
    };
    let listed = false;
    let updatedSession: P2PSession | undefined;
    const signaling: P2PSignalingClient = {
      createP2PSession: vi.fn(),
      listP2PSessions: vi.fn(async () => {
        if (listed) {
          return [];
        }
        listed = true;
        return [session];
      }),
      getP2PSession: vi.fn(),
      addP2PCandidates: vi.fn(async (_sessionIdOrUrl, request) => {
        updatedSession = {
          ...session,
          candidates: [...clientCandidates, ...(request.candidates as P2PTransportCandidate[])],
        };
        return updatedSession;
      }),
    };
    const attempts: RawTcpP2PConnectAttempt[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url === 'https://cluster.example/api/signal') {
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url === 'http://127.0.0.1:3000/alice/agent-winner.txt') {
        return new Response('node-side deterministic winner', {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        });
      }
      return new Response(`unexpected fetch ${url}`, { status: 500 });
    });
    vi.stubGlobal('fetch', fetchMock);
    agent = new EdgeNodeAgent();

    try {
      await agent.start({
        signalEndpoint: 'https://cluster.example/api/signal',
        nodeId: 'node-1',
        nodeToken: 'node-token',
        baseUrl: 'https://node-1.pods.example/',
        enableNetworkDetection: false,
        p2p: {
          enabled: true,
          targetBaseUrl: 'http://127.0.0.1:3000/',
          host: '127.0.0.1',
          signaling,
          acceptIntervalMs: 1_000,
          winnerSelectionWindowMs: 20,
          connectSocket: async (attempt) => {
            attempts.push(attempt);
            if (attempt.localPort === wrongRemotePort && attempt.remotePort === wrongRemotePort) {
              return wrongPair.serverSocket;
            }
            if (attempt.localPort === winningRemotePort && attempt.remotePort === winningRemotePort) {
              await sleepTest(5);
              return winnerPair.serverSocket;
            }
            throw new Error(`unhandled raw TCP attempt ${attempt.localPort}->${attempt.remotePort}`);
          },
        },
      });
      await vi.waitFor(() => {
        expect(signaling.addP2PCandidates).toHaveBeenCalledTimes(1);
      });
      await vi.waitFor(() => {
        expect(attempts.some((attempt) => (
          attempt.localPort === winningRemotePort && attempt.remotePort === winningRemotePort
        ))).toBe(true);
      });
      const clientTransport = createTcpP2PDataPlaneTransport({
        remoteHost: '127.0.0.1',
        remotePort: winningRemotePort,
        socket: winnerPair.clientSocket,
        timeoutMs: 2_000,
      });
      const fetchViaP2P = createP2PDataPlaneFetch({ route: p2pRoute, transport: clientTransport });

      const response = await fetchViaP2P('https://node-1.pods.example/alice/agent-winner.txt');

      expect(response.status).toBe(200);
      await expect(response.text()).resolves.toBe('node-side deterministic winner');
      expect(updatedSession?.candidates.filter((candidate) => candidate.role === 'node')).toEqual([
        expect.objectContaining({ sourceId: 'node-1', host: '127.0.0.1', port: wrongRemotePort }),
        expect.objectContaining({ sourceId: 'node-1', host: '127.0.0.1', port: winningRemotePort }),
      ]);
      expect(fetchMock).toHaveBeenCalledWith(
        'http://127.0.0.1:3000/alice/agent-winner.txt',
        expect.objectContaining({ method: 'GET' }),
      );
      clientTransport.close();
    } finally {
      await wrongPair.close();
      await winnerPair.close();
    }
  });

  it('does not retain a raw TCP socket handle when stop races with an in-flight accept', async () => {
    vi.useRealTimers();
    const pair = await createSocketPair();
    const localPort = await reserveTcpPort();
    const plan = {
      bucket: 210,
      boundary: 777,
      rendezvousTimeSeconds: 0,
      ports: [localPort],
    };
    const clientCandidates = createRawTcpHolePunchCandidates({
      role: 'client',
      sourceId: 'device-1',
      host: '127.0.0.1',
      plan,
    });
    const session: P2PSession = {
      sessionId: 'p2p_agent_stop_race',
      kind: 'p2p',
      nodeId: 'node-1',
      clientId: 'device-1',
      createdAt: new Date(0).toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      auditId: 'audit-agent-stop-race',
      nodeCandidates: [p2pRoute],
      signalingUrl: 'https://cluster.example/v1/signal/nodes/node-1/sessions/p2p_agent_stop_race',
      capabilities: ['tcp-punch'],
      candidates: clientCandidates,
    };
    let listed = false;
    const signaling: P2PSignalingClient = {
      createP2PSession: vi.fn(),
      listP2PSessions: vi.fn(async () => {
        if (listed) {
          return [];
        }
        listed = true;
        return [session];
      }),
      getP2PSession: vi.fn(),
      addP2PCandidates: vi.fn(async (_sessionIdOrUrl, request) => ({
        ...session,
        candidates: [...clientCandidates, ...(request.candidates as P2PTransportCandidate[])],
      })),
    };
    let resolveConnect!: (socket: Socket) => void;
    const connectStarted = new Promise<Socket>((resolve) => {
      resolveConnect = () => undefined as never;
      const originalResolveConnect = (socket: Socket): void => {
        resolveConnect = () => undefined as never;
        resolve(socket);
      };
      resolveConnect = originalResolveConnect;
    });
    let finishConnect!: (socket: Socket) => void;
    const connectSocket = vi.fn(() => new Promise<Socket>((resolve) => {
      finishConnect = resolve;
      resolveConnect(pair.serverSocket);
    }));
    const acceptedEvents: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })));
    agent = new EdgeNodeAgent();

    try {
      await agent.start({
        signalEndpoint: 'https://cluster.example/api/signal',
        nodeId: 'node-1',
        nodeToken: 'node-token',
        baseUrl: 'https://node-1.pods.example/',
        enableNetworkDetection: false,
        p2p: {
          enabled: true,
          targetBaseUrl: 'http://127.0.0.1:3000/',
          host: '127.0.0.1',
          signaling,
          acceptIntervalMs: 1_000,
          connectSocket,
          onP2PAccept: (event) => acceptedEvents.push(event.sessionId),
        },
      });

      await connectStarted;
      agent.stop();
      finishConnect(pair.serverSocket);
      await sleepTest(20);

      expect(acceptedEvents).toEqual([]);
      expect((agent as any).p2pSocketHandles.size).toBe(0);
    } finally {
      await pair.close();
    }
  });

});


const p2pRoute: AccessRoute = {
  id: 'p2p-raw-tcp',
  nodeId: 'node-1',
  canonicalUrl: 'https://node-1.pods.example/',
  kind: 'p2p',
  targetUrl: 'tcp-punch://node/node-1',
  priority: 40,
  requiresManagedClient: true,
  visibility: 'authorized-client',
  health: 'healthy',
  metadata: {
    protocols: {
      'raw-tcp-hole-punch': { enabled: true },
    },
  },
};

async function reserveTcpPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Expected TCP address info');
  }
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
  return address.port;
}

async function createSocketPair(): Promise<{
  clientSocket: Socket;
  serverSocket: Socket;
  close: () => Promise<void>;
}> {
  const server = createServer();
  const serverSocketPromise = new Promise<Socket>((resolve) => {
    server.once('connection', resolve);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address() as AddressInfo;
  const clientSocket = await new Promise<Socket>((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port: address.port });
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
  });
  const serverSocket = await serverSocketPromise;
  return {
    clientSocket,
    serverSocket,
    async close(): Promise<void> {
      clientSocket.destroy();
      serverSocket.destroy();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    },
  };
}

function sleepTest(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
