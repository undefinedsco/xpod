import { expect, it, vi } from 'vitest';
import type { TaskSummary } from '@undefineds.co/tasks';
import { createTaskDeviceBindingActions } from './task-device-binding';

const podIri = 'https://pod.test/';
const origin = 'https://xpod.test';
const pairedOrigin = 'https://mini.test';
const webId = `${podIri}profile/card#me`;
const pairing = { id: 'b0e0f9a1-4c05-4f6f-9d9a-2c9e2f4a6b71', deviceId: 'mini', confirmed: true, origin: pairedOrigin };
const task: TaskSummary = {
  id: 'index.ttl#old', instruction: 'Existing task', runner: 'pi:pi', status: 'active',
  createdAt: 1, updatedAt: 4, schedule: { kind: 'interval', intervalSeconds: 60, paused: false },
};

function fixture() {
  let pairings = [pairing];
  let scope = { webId, podIri, origin };
  let afterWrite: (() => void) | undefined;
  let bindingReply = { ...task, deviceId: 'mini', updatedAt: 5 };
  const fetch = vi.fn(async (input: URL, init?: RequestInit) => {
    if (input.pathname === '/v1/runs/device-pairings') return Response.json({ pairings, candidates: [] });
    if (input.pathname === '/api/tasks/execution') {
      return Response.json({ execution: {
        deviceId: input.origin === origin ? 'local' : 'mini',
        piWorkspace: podIri, acceptsManagedSchedules: input.origin !== origin, executors: [],
      } });
    }
    if (init?.method === 'POST') {
      afterWrite?.();
      return Response.json({ task: bindingReply });
    }
    return new Response(null, { status: 404 });
  });
  const actions = createTaskDeviceBindingActions({ current: () => ({ ...scope, fetch: fetch as unknown as typeof globalThis.fetch }) });
  return {
    actions, fetch, signal: new AbortController().signal,
    changeRoute: () => { pairings = [{ ...pairing, origin: 'https://new-mini.test' }]; },
    changeReceipt: () => { bindingReply = { ...bindingReply, deviceId: 'other' }; },
    changeOwner: () => { scope = { ...scope, webId: 'https://another.test/#me' }; },
    onWrite: (callback: () => void) => { afterWrite = callback; },
  };
}

it('binds the existing revision at the freshly confirmed device origin', async () => {
  const { actions, signal, fetch } = fixture();
  const [mini] = await actions.list(signal);
  expect(mini.label).toBe('mini');
  await expect(actions.bind(task, mini, signal)).resolves.toMatchObject({ id: task.id, deviceId: 'mini', updatedAt: 5 });
  const writes = fetch.mock.calls.filter(([, init]) => init?.method === 'POST');
  expect(writes).toHaveLength(1);
  expect(String(writes[0][0])).toBe(`${pairedOrigin}/api/tasks/execution/attach?id=index.ttl%23old`);
  expect(writes[0][1]).toMatchObject({
    headers: { 'Content-Type': 'application/json', 'X-Xpod-Pod-Url': podIri },
    redirect: 'error', credentials: 'omit',
    body: JSON.stringify({ deviceId: 'mini', expectedUpdatedAt: 4 }),
  });
});

it.each(['route', 'owner'] as const)('rejects the old selection when the %s changes', async change => {
  const run = fixture();
  const [mini] = await run.actions.list(run.signal);
  if (change === 'owner') run.changeOwner();
  else run.changeRoute();
  await expect(run.actions.bind(task, mini, run.signal)).rejects.toThrow('所选执行设备已不可用');
  expect(run.fetch.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
});

it('rejects a successful response for a different device', async () => {
  const run = fixture();
  const [mini] = await run.actions.list(run.signal);
  run.changeReceipt();
  await expect(run.actions.bind(task, mini, run.signal)).rejects.toThrow('未收到匹配的设备绑定回执');
});

it('does not surface a former owner’s late successful receipt', async () => {
  const run = fixture();
  const [mini] = await run.actions.list(run.signal);
  run.onWrite(run.changeOwner);
  await expect(run.actions.bind(task, mini, run.signal)).rejects.toThrow('登录或 Pod 已改变');
});
