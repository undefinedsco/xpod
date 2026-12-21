import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { StoreContext } from '../../src/api/chatkit/store';
import { InstalledAcpDevices } from '../../src/api/runs/InstalledAcpDevices';

const webId = 'https://id.example.test/owner#me';
const podIri = 'https://pod.example.test/owner/';
const workspace = 'file:///work';

it('binds the same Task again when its creation is replayed, but still checks the grant each time', async () => {
  const root = resolve('.test-data/installed-acp-binding');
  mkdirSync(root, { recursive: true });
  const storageRoot = mkdtempSync(join(root, 'fixture-'));
  const context: StoreContext = { userId: webId, auth: { type: 'solid', webId, authorizedPodUrl: podIri } };
  const authorizeScheduledTask = vi.fn(async () => true);
  const installed = new InstalledAcpDevices({
    storageRoot, deviceId: 'mini', resolvePod: async () => podIri, authorizeScheduledTask,
    installation: {
      registry: { hasProbedRuntime: () => true, start: vi.fn() } as never,
      resolveContext: async () => context, verifyExecution: async () => true, authorizeTaskWorkspace: async () => true,
    },
    pod: { syncNextLocalRunProjection: vi.fn().mockResolvedValue(false), isProjectedRunCancellationRequested: vi.fn(),
      createRunApprovalSource: vi.fn(), loadTask: vi.fn() },
  });
  const task = {
    id: 'index.ttl#task_review', deviceId: 'mini', runner: 'acp:dsh', workspace,
    authBinding: { kind: 'solid-client-credentials' as const, id: 'grant', clientId: 'c', webId, status: 'active' as const, createdAt: 1 },
  };
  try {
    expect(await installed.bindTaskExecution(task as never, context)).toBe(true);
    expect(await installed.bindTaskExecution(task as never, context)).toBe(true);
    authorizeScheduledTask.mockResolvedValue(false);
    expect(await installed.bindTaskExecution(task as never, context)).toBe(false);
  } finally {
    await installed.close();
    rmSync(root, { recursive: true, force: true });
  }
});
