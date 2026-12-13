import { beforeEach, describe, expect, it, vi } from 'vitest';
import { InstalledPiDurableModule } from '../../../src/api/runs/InstalledPiDurableModule';
import { PI_DURABLE_DEVICE_INTERFACE_VERSION } from '../../../src/api/runs/PiDurableDeviceInterface';

const bundled = vi.hoisted(() => ({
  sdkVersion: '1.6.0' as string,
  deviceInterfaceVersion: 0 as number,
  imports: 0,
}));
vi.mock('../../../src/api/runs/PiDurableDeviceModule', () => {
  bundled.imports += 1;
  return {
    get sdkVersion() { return bundled.sdkVersion; },
    get deviceInterfaceVersion() { return bundled.deviceInterfaceVersion; },
    openPiDurableDevice: () => 'opened',
  };
});
vi.mock('../../../src/api/ai-gateway/providers/PiRuntimeSupport', () => ({
  loadPiSubpath: async () => ({ PI_AI_VERSION: '1.6.0' }),
}));

describe('InstalledPiDurableModule', () => {
  beforeEach(() => {
    bundled.sdkVersion = '1.6.0';
    bundled.deviceInterfaceVersion = PI_DURABLE_DEVICE_INTERFACE_VERSION;
  });

  it('loads the device library that ships inside the API once and shares it', async () => {
    const module = new InstalledPiDurableModule();
    const [first, second] = await Promise.all([module.load(), module.load()]);
    expect(first).toBe(second);
    expect(await module.loadFirstUse()).toBe(first);
    expect(first.openPiDurableDevice({} as never)).toBe('opened');
    expect(bundled.imports).toBe(1);
  });

  it('refuses a library built against another Pi SDK or device interface', async () => {
    bundled.sdkVersion = '1.5.0';
    await expect(new InstalledPiDurableModule().load()).rejects.toThrow('Incompatible Pi durable device module.');
    bundled.sdkVersion = '1.6.0';
    bundled.deviceInterfaceVersion = 1;
    await expect(new InstalledPiDurableModule().load()).rejects.toThrow('Incompatible Pi durable device module.');
  });

  it('retries after a failed load instead of caching the failure', async () => {
    const module = new InstalledPiDurableModule();
    bundled.sdkVersion = '1.5.0';
    await expect(module.load()).rejects.toThrow('Incompatible');
    bundled.sdkVersion = '1.6.0';
    await expect(module.load()).resolves.toMatchObject({ sdkVersion: '1.6.0' });
  });

  it('refuses to load after close', async () => {
    const module = new InstalledPiDurableModule();
    await module.load();
    await module.close();
    await expect(module.load()).rejects.toThrow('Pi durable module has been closed');
    await expect(module.loadFirstUse()).rejects.toThrow('Pi durable module has been closed');
  });
});
