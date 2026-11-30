import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  approvedClaudeAcpReference, CLAUDE_ACP_ADAPTER_PROGRAM, CLAUDE_ACP_MODULE_ID, InstalledClaudeAcpAdapter,
  type ApprovedClaudeAcpReference,
} from '../../../src/api/runs/InstalledClaudeAcpAdapter';
import type { LibraryLease, LibraryStore } from '../../../src/runtime/capability-library';

const library = vi.hoisted(() => ({
  acquire: vi.fn(),
  firstUse: vi.fn(),
}));
vi.mock('../../../src/runtime/capability-library', async importOriginal => ({
  ...await importOriginal<typeof import('../../../src/runtime/capability-library')>(),
  acquireModuleLibrary: library.acquire,
  acquireModuleLibraryFirstUse: library.firstUse,
}));

const reference: ApprovedClaudeAcpReference = {
  packageVersion: '0.1.0',
  adapterVersion: '0.112.0',
  adapterSha256: 'a'.repeat(64),
};
const adapterExecutable = '/opt/claude-acp/bin/claude-agent-acp';
const moduleExports = {
  packageVersion: reference.packageVersion,
  adapterVersion: reference.adapterVersion,
  adapterExecutable,
  // A library-supplied digest is not the authority and must never win.
  adapterSha256: 'b'.repeat(64),
} as const;
const readOnlyStore: LibraryStore = { withAdmittedModules: vi.fn() } as unknown as LibraryStore;

function lease(close = vi.fn(async () => undefined), value: unknown = moduleExports): LibraryLease<unknown> {
  return { library: value, close };
}

describe('InstalledClaudeAcpAdapter', () => {
  beforeEach(() => {
    library.acquire.mockReset();
    library.firstUse.mockReset();
  });

  it('freezes an exact approved reference and rejects latest/ranges', () => {
    expect(approvedClaudeAcpReference(reference)).toEqual(reference);
    expect(Object.isFrozen(approvedClaudeAcpReference(reference))).toBe(true);
    for (const packageVersion of ['latest', '^0.1.0', '~0.1.0', '>=0.1.0', '0.x', '0.1', '']) {
      expect(() => approvedClaudeAcpReference({ ...reference, packageVersion })).toThrow();
    }
    for (const adapterSha256 of ['A'.repeat(64), 'a'.repeat(63), `${'a'.repeat(64)}0`, '']) {
      expect(() => approvedClaudeAcpReference({ ...reference, adapterSha256 })).toThrow();
    }
  });

  it('passively reads an already verified module and never provisions', async () => {
    const admitted = lease();
    library.acquire.mockResolvedValue(admitted);
    const adapter = new InstalledClaudeAcpAdapter(reference, readOnlyStore);

    const held = await adapter.load();

    expect(library.acquire).toHaveBeenCalledWith(CLAUDE_ACP_MODULE_ID, expect.any(Function), readOnlyStore);
    expect(library.firstUse).not.toHaveBeenCalled();
    expect(held.library).toEqual({
      executable: adapterExecutable,
      sha256: reference.adapterSha256,
    });
    expect(held.library.sha256).not.toBe(moduleExports.adapterSha256);
    expect(path.basename(held.library.executable)).toBe(CLAUDE_ACP_ADAPTER_PROGRAM);
    await held.close();
    expect(admitted.close).toHaveBeenCalledTimes(1);
  });

  it('closes the existing lease when verified exports do not match the reviewed reference', async () => {
    const cases: [string, unknown][] = [
      ['package version', { ...moduleExports, packageVersion: '0.2.0' }],
      ['adapter version', { ...moduleExports, adapterVersion: '0.113.0' }],
      ['relative executable', { ...moduleExports, adapterExecutable: 'bin/claude-agent-acp' }],
      ['unnormalized executable', { ...moduleExports, adapterExecutable: '/opt/claude-acp/./bin/claude-agent-acp' }],
      ['different program', { ...moduleExports, adapterExecutable: '/opt/claude-acp/bin/claude' }],
      ['non-object exports', null],
    ];
    for (const [label, value] of cases) {
      const admitted = lease(undefined, value);
      library.acquire.mockResolvedValueOnce(admitted);
      const adapter = new InstalledClaudeAcpAdapter(reference, readOnlyStore);
      await expect(adapter.load(), label).rejects.toThrow();
      expect(admitted.close, label).toHaveBeenCalledTimes(1);
    }
  });

  it('first use requires the exact approved package version before calling the installer', async () => {
    const adapter = new InstalledClaudeAcpAdapter(reference, readOnlyStore);
    for (const packageVersion of ['latest', '^0.1.0', '~0.1.0', '>=0.1.0', '0.2.0', '']) {
      await expect(adapter.loadFirstUse({ packageVersion })).rejects.toThrow();
    }
    expect(library.firstUse).not.toHaveBeenCalled();

    const admitted = lease();
    library.firstUse.mockResolvedValue(admitted);
    const held = await adapter.loadFirstUse({ packageVersion: reference.packageVersion });
    expect(library.firstUse).toHaveBeenCalledWith(CLAUDE_ACP_MODULE_ID, expect.any(Function), {
      version: reference.packageVersion,
      store: readOnlyStore,
    });
    expect(held.library).toEqual({ executable: adapterExecutable, sha256: reference.adapterSha256 });
    await held.close();
    expect(admitted.close).toHaveBeenCalledTimes(1);
  });

  it('first use closes its lease when the provisioned exports are not approved', async () => {
    const admitted = lease(undefined, { ...moduleExports, adapterVersion: 'unreviewed' });
    library.firstUse.mockResolvedValue(admitted);
    const adapter = new InstalledClaudeAcpAdapter(reference, readOnlyStore);
    await expect(adapter.loadFirstUse({ packageVersion: reference.packageVersion }))
      .rejects.toThrow('adapter version');
    expect(admitted.close).toHaveBeenCalledTimes(1);
  });
});
