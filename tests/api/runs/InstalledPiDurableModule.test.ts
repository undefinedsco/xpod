import { beforeEach, describe, expect, it, vi } from 'vitest';
import { InstalledPiDurableModule } from '../../../src/api/runs/InstalledPiDurableModule';
import { PI_DURABLE_DEVICE_INTERFACE_VERSION } from '../../../src/api/runs/PiDurableDeviceInterface';
import type { LibraryLease, LibraryModuleStore } from '../../../src/runtime/capability-library';

const library = vi.hoisted(() => ({
  acquire: vi.fn(),
  firstUse: vi.fn(),
}));
vi.mock('../../../src/runtime/capability-library', () => ({
  acquireModuleLibrary: library.acquire,
  acquireModuleLibraryFirstUse: library.firstUse,
}));
vi.mock('../../../src/api/ai-gateway/providers/PiRuntimeSupport', () => ({
  loadPiSubpath: async () => ({ PI_AI_VERSION: '1.6.0' }),
}));

const device = {
  sdkVersion: '1.6.0',
  deviceInterfaceVersion: PI_DURABLE_DEVICE_INTERFACE_VERSION,
  openPiDurableDevice: () => 'opened',
} as const;
type Device = Omit<typeof device, 'deviceInterfaceVersion'> & { deviceInterfaceVersion: 1 | typeof PI_DURABLE_DEVICE_INTERFACE_VERSION };
const readOnlyStore: LibraryModuleStore = { withAdmittedModules: vi.fn() } as unknown as LibraryModuleStore;

function lease(close = vi.fn(async () => undefined), value: Device = device): LibraryLease<Device> {
  return { library: value, close };
}

describe('InstalledPiDurableModule admission ownership', () => {
  beforeEach(() => {
    library.acquire.mockReset();
    library.firstUse.mockReset();
  });

  it('normal load admits once and never provisions', async () => {
    const admitted = lease();
    library.acquire.mockResolvedValue(admitted);
    const module = new InstalledPiDurableModule(readOnlyStore);
    await expect(module.load()).resolves.toBe(device);
    await expect(module.load()).resolves.toBe(device);
    expect(library.acquire).toHaveBeenCalledTimes(1);
    expect(library.firstUse).not.toHaveBeenCalled();
    await module.close();
    expect(admitted.close).toHaveBeenCalledTimes(1);
  });

  it('accepts an already staged version 1 module with the same SDK', async () => {
    const legacy: Device = { ...device, deviceInterfaceVersion: 1 };
    library.acquire.mockImplementation(async (_id, readExports: (value: unknown) => Device) =>
      lease(undefined, readExports(legacy)));
    const module = new InstalledPiDurableModule(readOnlyStore);
    try {
      await expect(module.load()).resolves.toBe(legacy);
      expect(library.firstUse).not.toHaveBeenCalled();
    } finally {
      await module.close();
    }
  });

  it.each([undefined, 3])('rejects unsupported device interface %s with a matching SDK', async deviceInterfaceVersion => {
    const incompatible = { sdkVersion: device.sdkVersion, deviceInterfaceVersion, openPiDurableDevice: vi.fn() };
    library.acquire.mockImplementation(async (_id, readExports: (value: unknown) => Device) =>
      lease(undefined, readExports(incompatible)));
    const module = new InstalledPiDurableModule(readOnlyStore);
    try {
      const passive = module.load();
      const firstUse = module.loadFirstUse();
      await expect(passive).rejects.toThrow('Install the module for this Xpod version');
      await expect(firstUse).rejects.toThrow('Install the module for this Xpod version');
      expect(library.firstUse).not.toHaveBeenCalled();
      expect(incompatible.openPiDurableDevice).not.toHaveBeenCalled();
    } finally {
      await module.close();
    }
  });

  it('first use after a live admission reuses it instead of taking the lock again', async () => {
    library.acquire.mockResolvedValue(lease());
    const module = new InstalledPiDurableModule(readOnlyStore);
    await module.load();
    await expect(module.loadFirstUse()).resolves.toBe(device);
    expect(library.firstUse).not.toHaveBeenCalled();
    expect(library.acquire).toHaveBeenCalledTimes(1);
    await module.close();
  });

  it('first use during an in-flight passive lookup awaits that ONE admission', async () => {
    let resolve!: (value: LibraryLease<Device>) => void;
    library.acquire.mockReturnValue(new Promise<LibraryLease<Device>>(resolvePromise => { resolve = resolvePromise; }));
    const allowed = lease();
    const module = new InstalledPiDurableModule(readOnlyStore);
    const passive = module.load();
    const firstUse = module.loadFirstUse();
    resolve(allowed);
    await expect(passive).resolves.toBe(device);
    await expect(firstUse).resolves.toBe(device);
    expect(library.acquire).toHaveBeenCalledTimes(1);
    // The passive lookup is strict: first use never raced a second admission.
    expect(library.firstUse).not.toHaveBeenCalled();
    await module.close();
    expect(allowed.close).toHaveBeenCalledTimes(1);
  });

  it('first use upgrades an in-flight passive absence but never a passive corruption', async () => {
    let rejectAbsence!: (cause: Error) => void;
    library.acquire.mockReturnValueOnce(new Promise<LibraryLease<Device>>((_, rejectPromise) => { rejectAbsence = rejectPromise; }));
    const installed = lease();
    library.firstUse.mockResolvedValue(installed);
    const module = new InstalledPiDurableModule(readOnlyStore);
    const passive = module.load();
    const firstUse = module.loadFirstUse();
    rejectAbsence(Object.assign(new Error('absent'), { code: 'module_not_staged' }));
    await expect(passive).rejects.toMatchObject({ code: 'module_not_staged' });
    // The SAME absence the passive lookup observed is upgraded once.
    await expect(firstUse).resolves.toBe(device);
    expect(library.firstUse).toHaveBeenCalledTimes(1);
    await module.close();

    // A corrupt passive record is NOT absence: first use must not download over it.
    library.acquire.mockReset();
    library.firstUse.mockReset();
    let rejectCorrupt!: (cause: Error) => void;
    library.acquire.mockReturnValueOnce(new Promise<LibraryLease<Device>>((_, rejectPromise) => { rejectCorrupt = rejectPromise; }));
    const second = new InstalledPiDurableModule(readOnlyStore);
    const passiveCorrupt = second.load();
    const attempt = second.loadFirstUse();
    rejectCorrupt(Object.assign(new Error('changed'), { code: 'module_file_changed' }));
    await expect(passiveCorrupt).rejects.toMatchObject({ code: 'module_file_changed' });
    await expect(attempt).rejects.toMatchObject({ code: 'module_file_changed' });
    expect(library.firstUse).not.toHaveBeenCalled();
    await second.close();
  });

  it('a genuine passive absence is upgraded by one authorized first use and stays cached', async () => {
    const absence = Object.assign(new Error('Module pi-durable is not staged for this offline runtime.'), { code: 'module_not_staged' });
    library.acquire.mockRejectedValue(absence);
    const installed = lease();
    library.firstUse.mockResolvedValue(installed);
    const module = new InstalledPiDurableModule(readOnlyStore);
    await expect(module.load()).rejects.toMatchObject({ code: 'module_not_staged' });
    await expect(module.loadFirstUse({ version: '0.0.0-preview.1' })).resolves.toBe(device);
    // No caller-supplied root: the injected store's own root is authoritative.
    expect(library.firstUse).toHaveBeenCalledWith('pi-durable', expect.any(Function), {
      version: '0.0.0-preview.1',
      store: readOnlyStore,
    });
    await expect(module.load()).resolves.toBe(device);
    expect(library.acquire).toHaveBeenCalledTimes(1);
    expect(library.firstUse).toHaveBeenCalledTimes(1);
    await module.close();
    expect(installed.close).toHaveBeenCalledTimes(1);
  });

  it('a failed first use is retryable and never poisons the instance', async () => {
    library.firstUse.mockRejectedValueOnce(new Error('temporary registry outage')).mockResolvedValueOnce(lease());
    const module = new InstalledPiDurableModule(readOnlyStore);
    await expect(module.loadFirstUse()).rejects.toThrow('temporary registry outage');
    await expect(module.loadFirstUse()).resolves.toBe(device);
    expect(library.firstUse).toHaveBeenCalledTimes(2);
    await module.close();
  });

  it('a passive failure is not cached, so a later authorized first use can upgrade it', async () => {
    const absence = Object.assign(new Error('absent'), { code: 'module_not_staged' });
    library.acquire.mockRejectedValueOnce(absence).mockResolvedValueOnce(lease());
    library.firstUse.mockResolvedValue(lease());
    const module = new InstalledPiDurableModule(readOnlyStore);
    await expect(module.load()).rejects.toMatchObject({ code: 'module_not_staged' });
    await expect(module.loadFirstUse()).resolves.toBe(device);
    expect(library.acquire).toHaveBeenCalledTimes(1);
    expect(library.firstUse).toHaveBeenCalledTimes(1);
    await module.close();
  });

  it('refuses to load after close', async () => {
    library.acquire.mockResolvedValue(lease());
    const module = new InstalledPiDurableModule(readOnlyStore);
    await module.load();
    await module.close();
    await expect(module.load()).rejects.toThrow('has been closed');
    await expect(module.loadFirstUse()).rejects.toThrow('has been closed');
  });

  it('concurrent authorized consumers of one absence upgrade once and keep one lease', async () => {
    const absence = Object.assign(new Error('absent'), { code: 'module_not_staged' });
    let rejectAbsence!: (cause: Error) => void;
    library.acquire.mockReturnValueOnce(new Promise<LibraryLease<Device>>((_, reject) => { rejectAbsence = reject; }));
    const installed = lease();
    library.firstUse.mockResolvedValue(installed);
    const module = new InstalledPiDurableModule(readOnlyStore);
    const passive = module.load().catch((error: unknown) => error);
    const consumers = [module.loadFirstUse(), module.loadFirstUse()];
    rejectAbsence(absence);
    expect(await passive).toMatchObject({ code: 'module_not_staged' });
    await expect(Promise.all(consumers)).resolves.toEqual([device, device]);
    expect(library.acquire).toHaveBeenCalledTimes(1);
    expect(library.firstUse).toHaveBeenCalledTimes(1);
    await module.close();
    expect(installed.close).toHaveBeenCalledTimes(1);
  });

  it('concurrent close during a pending passive absence forbids a late acquisition', async () => {
    let rejectAbsence!: (cause: Error) => void;
    library.acquire.mockReturnValueOnce(new Promise<LibraryLease<Device>>((_, reject) => { rejectAbsence = reject; }));
    const installed = lease();
    library.firstUse.mockResolvedValue(installed);
    const module = new InstalledPiDurableModule(readOnlyStore);
    const passive = module.load().catch((error: unknown) => error);
    const authorized = module.loadFirstUse().then(() => 'late admission', (error: Error) => error.message);
    // Concurrent closes share one teardown; the upgrade must never start.
    const closes = Promise.all([module.close(), module.close()]);
    rejectAbsence(Object.assign(new Error('absent'), { code: 'module_not_staged' }));
    expect(await passive).toMatchObject({ code: 'module_not_staged' });
    await closes;
    await expect(authorized).resolves.toMatch(/closed/iu);
    expect(library.firstUse).not.toHaveBeenCalled();
    expect(installed.close).not.toHaveBeenCalled();
    await expect(module.loadFirstUse()).rejects.toThrow('has been closed');
  });
});
