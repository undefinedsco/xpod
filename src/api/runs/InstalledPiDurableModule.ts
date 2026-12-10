import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadPiSubpath, nativeImport } from '../ai-gateway/providers/PiRuntimeSupport';
import { PI_DURABLE_DEVICE_INTERFACE_VERSION, type PiDurableDeviceLibrary } from './PiDurableDeviceInterface';

// Bundled hosts (the API module, the desktop) define this and bundle the source.
declare const __XPOD_PACKAGED_CAPABILITIES__: boolean;

/**
 * The device library's Pi packages are ESM-only. Source runs and bundled hosts
 * import the module itself; tsc's CommonJS output cannot require those packages,
 * so it loads the ESM build that build:ts writes beside it.
 */
function importDeviceLibrary(): Promise<unknown> {
  const bundled = typeof __XPOD_PACKAGED_CAPABILITIES__ !== 'undefined' && __XPOD_PACKAGED_CAPABILITIES__;
  const source = typeof __filename === 'string' && __filename.endsWith('.ts');
  if (bundled || source) return import('./PiDurableDeviceModule');
  return nativeImport(pathToFileURL(path.join(__dirname, 'pi-durable-device.mjs')).href);
}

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
      importDeviceLibrary(),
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
