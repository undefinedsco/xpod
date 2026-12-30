import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeNativeAcpReviewDocument } from '../../../src/api/runs/ApprovedNativeAcpReview';

const mocked = vi.hoisted(() => ({
  startHostSessionBridgeMock: vi.fn(),
  createCliSessionAuthHeadersMock: vi.fn(() => async () => ({ Authorization: 'Bearer fixture' })),
  bridgeStopMock: vi.fn().mockResolvedValue(undefined),
  workerOpenMock: vi.fn(),
  workerPollMock: vi.fn(),
  workerWaitMock: vi.fn(),
  workerCloseMock: vi.fn().mockResolvedValue(undefined),
  loadCredentialsMock: vi.fn(),
  getClientCredentialsMock: vi.fn(),
  discoverPodRootMock: vi.fn(),
}));

vi.mock('../../../src/runtime/host-session-bridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/runtime/host-session-bridge')>();
  return {
    ...actual,
    startHostSessionBridge: mocked.startHostSessionBridgeMock,
    createCliSessionAuthHeaders: mocked.createCliSessionAuthHeadersMock,
  };
});

vi.mock('../../../src/api/runs/AgentWorker', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/api/runs/AgentWorker')>();
  return {
    ...actual,
    AgentWorker: {
      open: mocked.workerOpenMock,
    },
  };
});

vi.mock('@undefineds.co/xpod-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@undefineds.co/xpod-client')>();
  return {
    ...actual,
    loadCredentials: mocked.loadCredentialsMock,
    getClientCredentials: mocked.getClientCredentialsMock,
    discoverPodRootFromWebId: mocked.discoverPodRootMock,
  };
});

import { runAgentWorkerCommand } from '../../../src/api/runs/AgentWorkerCommand';

describe('AgentWorkerCommand host-session bridge wiring', () => {
  let root = '';

  beforeEach(async () => {
    vi.clearAllMocks();
    root = await mkdtemp(path.join(os.tmpdir(), 'xpod-worker-cmd-test-'));
    await mkdir(root, { recursive: true });
    await writeNativeAcpReviewDocument(root, {
      schemaVersion: 1,
      deviceId: 'worker-device-test-1',
      executors: [],
      scopes: [],
    });

    mocked.loadCredentialsMock.mockReturnValue({
      url: 'https://id.example.test/',
      webId: 'https://pod.example.test/alice/profile/card#me',
      podUrl: 'https://pod.example.test/alice/',
      authType: 'client_credentials',
      secrets: { clientId: 'cid', clientSecret: 'csec' },
    });
    mocked.getClientCredentialsMock.mockReturnValue({ clientId: 'cid', clientSecret: 'csec' });
    mocked.startHostSessionBridgeMock.mockReturnValue({ stop: mocked.bridgeStopMock });
    mocked.workerPollMock.mockResolvedValue(undefined);
    mocked.workerWaitMock.mockImplementation(async () => {
      process.emit('SIGTERM');
    });
    mocked.workerOpenMock.mockResolvedValue({
      poll: mocked.workerPollMock,
      waitForTasks: mocked.workerWaitMock,
      close: mocked.workerCloseMock,
    });
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (root) {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('documents --no-sync-sessions in --help and rejects it on non-run subcommands', async () => {
    const out: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      out.push(String(chunk));
      return true;
    });
    await runAgentWorkerCommand(['--help'], root);
    expect(out.join('')).toContain('--no-sync-sessions');
    await expect(runAgentWorkerCommand(['status', '--no-sync-sessions'], root)).rejects.toThrow('Unknown command');
    await expect(runAgentWorkerCommand(['remove', root, '--no-sync-sessions'], root)).rejects.toThrow('Unknown command');
  });

  it('starts the host-session bridge with sync enabled by default and stops it on shutdown', async () => {
    await runAgentWorkerCommand([], root);

    expect(mocked.createCliSessionAuthHeadersMock).toHaveBeenCalledWith(expect.objectContaining({
      issuer: 'https://id.example.test/',
      expectedCredentialOrigin: 'https://id.example.test',
      fallbackPodIri: 'https://pod.example.test/alice/',
    }));
    expect(mocked.startHostSessionBridgeMock).toHaveBeenCalledWith(expect.objectContaining({
      gatewayUrl: 'https://pod.example.test',
      deviceId: 'worker-device-test-1',
      syncHostSessions: true,
      logPrefix: 'Worker',
    }));
    expect(mocked.bridgeStopMock).toHaveBeenCalledTimes(1);
    expect(mocked.workerCloseMock).toHaveBeenCalledTimes(1);
  });

  it('passes syncHostSessions: false when --no-sync-sessions is supplied', async () => {
    await runAgentWorkerCommand(['--no-sync-sessions'], root);

    expect(mocked.startHostSessionBridgeMock).toHaveBeenCalledWith(expect.objectContaining({
      gatewayUrl: 'https://pod.example.test',
      deviceId: 'worker-device-test-1',
      syncHostSessions: false,
    }));
    expect(mocked.bridgeStopMock).toHaveBeenCalledTimes(1);
  });

  it('tells the owner a device limit never skips a question without a grant in the Pod', async () => {
    const pin = (name: string) => ({ executable: `/opt/fixture/${name}`, sha256: 'a'.repeat(64) });
    const workspace = (directory: string, routine?: object) => ({
      uri: `https://pod.example.test/alice/${path.basename(directory)}/`, directory, executor: 'dsh' as const, ...(routine && { routine }),
    });
    await writeNativeAcpReviewDocument(root, {
      schemaVersion: 1, deviceId: 'worker-device-test-1',
      executors: [ { id: 'dsh', version: '1.0.0', node: pin('node'), entry: pin('dsh') } ],
      scopes: [ {
        webId: 'https://pod.example.test/alice/profile/card#me', podIri: 'https://pod.example.test/alice/',
        grant: { credentialRef: 'taskcred_fixture', version: 1 },
        workspaces: [
          workspace('/work/a', { workspaceRead: true, readCommands: [ 'ls' ] }),
          workspace('/work/b', { workspaceRead: true, workspaceWrite: true }),
          workspace('/work/c'),
        ],
      } ],
    });
    const out: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => { out.push(String(chunk)); return true; });
    await runAgentWorkerCommand([ 'status' ], root);
    const text = out.join('');
    expect(text).toContain('device limit at most reading in this directory; everything else is always asked');
    expect(text).toContain('device limit at most reading, editing and testing in this directory; everything else is always asked');
    expect(text).toContain('device limit none, everything is asked');
    expect(text).toContain('A device limit alone never skips a question. Tasks are asked unless a grant in your Pod also allows the same work for this workspace.');
    expect(text).not.toContain('asks before');
  });
});
