/** Version of the Xpod host/device contract, independent of the Pi SDK version. */
export const PI_DURABLE_DEVICE_INTERFACE_VERSION = 2;

export type PiDurableDeviceLibrary = Omit<typeof import('./PiDurableDeviceModule'), 'deviceInterfaceVersion'> & {
  readonly deviceInterfaceVersion: 1 | typeof PI_DURABLE_DEVICE_INTERFACE_VERSION;
};
