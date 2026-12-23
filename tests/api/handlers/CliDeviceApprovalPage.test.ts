// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { renderDeviceApprovalPage } from '../../../src/api/handlers/CliDeviceAuthHandler';

const cloud = 'https://id.example/cloud/';
const mini = 'https://node.example/mini/';
const identity = (name: string) => 'https://id.example/' + name + '/profile/card#me';

it.each([true, false])('binds only the confirmed identity and Pod (multiple %s)', async multiple => {
  const html = renderDeviceApprovalPage({ serviceHost: 'id.example', initialUserCode: 'ABCD-EFGH' });
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const ids = multiple ? [identity('mini'), identity('cloud')] : [identity('cloud')];
  const pods = multiple ? [mini, cloud] : [cloud];
  const post: Record<string, string>[] = [];
  const request = async (path: string, options: RequestInit) => {
    if (path === '/.account/') return Response.json({
      controls: { account: { clientCredentials: '/mint' } },
      webIds: Object.fromEntries(ids.map(id => [id, {}])),
      pods: Object.fromEntries(pods.map(id => [id, {}])),
    });
    if (path.startsWith('/v1/auth/device/info')) return Response.json({ userCode: 'ABCD-EFGH', deviceName: 'book' });
    post.push(JSON.parse(String(options.body)));
    return Response.json(path === '/mint' ? { id: 'fixture', secret: 'fixture' } : {});
  };
  new Function('document', 'fetch', doc.querySelector('script')!.textContent!)(doc, request);
  const approve = doc.querySelector<HTMLButtonElement>('#btn-approve')!;
  const webId = doc.querySelector<HTMLSelectElement>('#webid-select')!;
  const pod = doc.querySelector<HTMLSelectElement>('#pod-select')!;
  await vi.waitFor(() => expect(approve.classList.contains('hidden')).toBe(false));
  if (multiple) {
    pod.value = cloud;
    approve.click();
    expect(post).toHaveLength(0);
    webId.value = identity('cloud');
    pod.value = '';
    approve.click();
    expect(post).toHaveLength(0);
    pod.value = cloud;
  }
  approve.click();
  pod.value = mini;
  await vi.waitFor(() => expect(post).toHaveLength(2));
  expect(post[0].webId).toBe(identity('cloud'));
  expect(post[1]).toMatchObject({ webId: identity('cloud'), podUrl: cloud });
});
