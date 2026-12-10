import { registerSolidAuthnSdkLoader } from '@undefineds.co/xpod-client';

// The legacy service CLI supplies its own admitted SDK through the shared client interface.
registerSolidAuthnSdkLoader(() => import('@inrupt/solid-client-authn-node'));
