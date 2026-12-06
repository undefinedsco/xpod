import { loadPiSubpath } from '../ai-gateway/providers/PiRuntimeSupport';
import { PI_DURABLE_DEVICE_INTERFACE_VERSION, type PiDurableDeviceLibrary } from './PiDurableDeviceInterface';

type DeviceLibrary = PiDurableDeviceLibrary;
function validate(value: unknown, expectedVersion: string): DeviceLibrary {
  if (!value || typeof value !== 'object' || !('openPiDurableDevice' in value) ||
      typeof value.openPiDurableDevice !== 'function' || !('sdkVersion' in value) || value.sdkVersion !== expectedVersion ||
      !('deviceInterfaceVersion' in value) || value.deviceInterfaceVersion !== PI_DURABLE_DEVICE_INTERFACE_VERSION) {
    throw new Error('Incompatible Pi durable device module.');
  }
  return value as DeviceLibrary;
}

const CLOSED = 'Pi durable module has been closed';

/**
 * The Pi durable device library of one installed execution service.
 *
 * The library ships inside the API (docs/module-distribution.md): it is imported
 * once, checked against the Pi SDK this program runs, and shared by every scope.
 * Nothing is downloaded, so a first authorized use and a later load are the same.
 */
export class InstalledPiDurableModule {
  private loading?: Promise<DeviceLibrary>;
  private closed = false;

  async load(): Promise<DeviceLibrary> {
    if (this.closed) throw new Error(CLOSED);
    this.loading ??= Promise.all([
      import('./PiDurableDeviceModule'),
      loadPiSubpath('utils/version') as Promise<typeof import('@earendil-works/pi-ai/utils/version')>,
    ]).then(([library, version]) => validate(library, version.PI_AI_VERSION));
    // A failed import leaves no cached failure, so a later use retries it.
    this.loading.catch(() => { this.loading = undefined; });
    const library = await this.loading;
    if (this.closed) throw new Error(CLOSED);
    return library;
  }

  /** Kept for the device admission paths: the bundled library needs no install step. */
  loadFirstUse(): Promise<DeviceLibrary> {
    return this.load();
  }

  async close(): Promise<void> {
    this.closed = true;
    this.loading = undefined;
  }
}
