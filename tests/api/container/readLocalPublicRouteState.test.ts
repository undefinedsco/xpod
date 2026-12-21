import { describe, expect, it } from 'vitest';
import { readLocalPublicRouteState } from '../../../src/api/container/routes';

const ddns = (status: { allocated: boolean; mode: 'direct' | 'tunnel' | 'unknown' }) => ({
  getStatus: () => ({ ...status, tunnelProvider: 'none' }),
});

describe('readLocalPublicRouteState', () => {
  it('has no public entry without a tunnel or direct DDNS', () => {
    expect(readLocalPublicRouteState(undefined, undefined)).toEqual({ configured: false, available: false });
    expect(readLocalPublicRouteState(undefined, ddns({ allocated: false, mode: 'unknown' }))).toMatchObject({ configured: false });
    expect(readLocalPublicRouteState(undefined, ddns({ allocated: true, mode: 'tunnel' }))).toMatchObject({ configured: false });
  });

  it('counts a direct DDNS record as a public entry', () => {
    expect(readLocalPublicRouteState(undefined, ddns({ allocated: true, mode: 'direct' })))
      .toEqual({ configured: true, available: true, provider: 'ddns' });
  });

  it('reports a configured tunnel with its live state', () => {
    const provider = {
      name: 'ngrok',
      getStatus: () => ({ connected: false }),
      getEndpoint: () => 'https://tunnel.example/',
    } as any;
    expect(readLocalPublicRouteState(provider, undefined)).toEqual({
      configured: true, available: false, provider: 'ngrok', endpoint: 'https://tunnel.example/',
    });
  });
});
