// Shared runtime adapter; implementation belongs to @undefineds.co/xpod-client.
export { Session } from '@inrupt/solid-client-authn-node';
export { authenticate, getAccessToken, authenticatedFetch } from '@undefineds.co/xpod-client';
export type { PodAuth, SolidTokenResult } from '@undefineds.co/xpod-client';
