import { describe, expect, it, vi } from 'vitest';

describe('dev/test-only PGlite driver', () => {
  it('fails clearly when no PGlite factory is registered', async () => {
    vi.resetModules();
    const { openPglite } = await import('../../../src/storage/database/pglite');
    await expect(openPglite()).rejects.toThrow("Driver 'pglite' is for tests and local tools only");
  });

  it('opens the registered PGlite and waits until it is ready', async () => {
    vi.resetModules();
    const { openPglite, registerPgliteFactory } = await import('../../../src/storage/database/pglite');
    const waitReady = Promise.resolve();
    const db = { waitReady } as never;
    const factory = vi.fn(() => db);
    registerPgliteFactory(factory);
    await expect(openPglite('/tmp/data')).resolves.toBe(db);
    expect(factory).toHaveBeenCalledWith('/tmp/data');
  });
});
