import { expect, it, vi } from 'vitest';
import { createLocalPiDeviceAccess } from '../../src/api/runs/LocalPiDeviceAccess';
import type { StoreContext } from '../../src/api/chatkit/store';

it('refreshes only the device’s confirmed Pod and exact grant version', async () => {
  const podIri = 'https://pod.example/alice/';
  const webId = `${podIri}profile/card#me`;
  let root: string | undefined = podIri;
  let version = 3;
  const resolvePod = vi.fn(async () => root);
  const forRef = vi.fn(async () => ({ credentialRef: 'test-grant', version, clientId: 'fixture-id', clientSecret: 'fixture-secret' }));
  const issue = vi.fn(async (_context: StoreContext) => ({ baseUrl: 'https://gateway.example/v1', apiKey: 'fixture-invocation' }));
  const access = createLocalPiDeviceAccess({
    scope: { webId, podIri, deviceId: 'mini' }, grant: { credentialRef: 'test-grant', version: 3 },
    taskCredentials: { forRef }, resolvePod, invocationKeys: { issue },
  });
  const controller = new AbortController();
  await expect(access.resolveInvocation(controller.signal)).resolves.toMatchObject({ apiKey: 'fixture-invocation' });
  expect(resolvePod).toHaveBeenCalledWith(webId, podIri);
  expect(forRef).toHaveBeenCalledWith({ ownerWebId: webId, credentialRef: 'test-grant', version: 3 });
  expect(issue).toHaveBeenCalledWith(expect.objectContaining({
    userId: webId, auth: expect.objectContaining({ webId, authorizedPodUrl: podIri, viaApiKey: true }),
    taskCredential: { credentialRef: 'test-grant', version: 3 },
  }));

  version += 1;
  await expect(access.resolveInvocation(controller.signal)).resolves.toBeUndefined();
  root = 'https://pod.example/another/';
  await expect(access.resolvePodContext(controller.signal)).resolves.toBeUndefined();
  controller.abort();
  await expect(access.resolvePodContext(controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(issue).toHaveBeenCalledTimes(1);
  expect(forRef).toHaveBeenCalledTimes(2);
  expect(resolvePod).toHaveBeenCalledTimes(3);
});
