import { expect, it } from 'vitest';
import { confirmedRunDeviceOrigin } from '../../../src/api/runs/RunDevicePairing';

it('only routes to the current registered origin of the exact confirmed owner, Pod and device', () => {
  const scope = { webId: 'https://id.example/alice#me', podIri: 'https://pod.example/alice/', deviceId: 'mini' };
  const origin = 'https://mini.example';
  const registered = { nodeId: 'mini', publicUrl: `${origin}/` };
  const confirmed = { ...scope, id: 'pairing', confirmed: true, origin, expiresAt: 1 };
  expect(confirmedRunDeviceOrigin(scope, ['mini'], registered, [confirmed])).toBe(origin);
  expect(confirmedRunDeviceOrigin(scope, [], registered, [confirmed])).toBeUndefined();
  expect(confirmedRunDeviceOrigin(scope, ['mini'], { ...registered, publicUrl: 'https://new.example/' }, [confirmed])).toBeUndefined();
  expect(confirmedRunDeviceOrigin(scope, ['mini'], registered, [confirmed, { ...confirmed, id: 'second' }])).toBeUndefined();
  expect(confirmedRunDeviceOrigin(scope, ['mini'], registered, [{ ...confirmed, confirmed: false }])).toBeUndefined();
  expect(confirmedRunDeviceOrigin(scope, ['mini'], registered, [{ ...confirmed, podIri: 'https://pod.example/other/' }])).toBeUndefined();
});
