import { expect, test } from 'bun:test';
import {
  formatExecutionDevice, listExecutionDevices, scheduleTaskOnDevice, startPiSessionOnDevice, type TaskApiRequest,
} from '../src/commands/task-execution';

const POD = 'https://pod.example/alice/';

function recording(responses: Record<string, () => Response>) {
  const calls: Array<{ path: string; method?: string; body?: unknown }> = [];
  const request: TaskApiRequest = async (path, init = {}) => {
    calls.push({ path, method: init.method, body: init.body });
    return responses[path]!();
  };
  return { calls, request };
}

test('lists the cloud execution location by its declared hosting, with its reason when unavailable', async () => {
  const enrolled = recording({ '/api/tasks/execution': () => Response.json({ execution: {
    deviceId: 'xpod-cloud', hosting: 'cloud', piWorkspace: POD, acceptsManagedSchedules: true, executors: [] } }) });
  const [available] = await listExecutionDevices(enrolled.request);
  expect(available).toEqual({ deviceId: 'xpod-cloud', hosting: 'cloud', available: true, piWorkspace: POD, acceptsManagedSchedules: true });
  expect(formatExecutionDevice(available!)).toContain('session content is stored in your Pod');

  const other = recording({ '/api/tasks/execution': () => Response.json({ execution: {
    deviceId: 'xpod-cloud', hosting: 'cloud', unavailable: { code: 'entitlement-required' }, executors: [] } }) });
  const [refused] = await listExecutionDevices(other.request);
  expect(refused).toMatchObject({ hosting: 'cloud', available: false, reason: 'entitlement-required' });
  expect(formatExecutionDevice(refused!)).toBe('xpod-cloud\tcloud\tunavailable (entitlement-required)');
});

test('schedules a Pi task on exactly the named device', async () => {
  const { calls, request } = recording({ '/api/tasks': () => Response.json({ task: { id: 't', deviceId: 'xpod-cloud' } }) });
  await expect(scheduleTaskOnDevice(request, { deviceId: 'xpod-cloud', prompt: 'daily', workspace: POD, intervalSeconds: 3600 }))
    .resolves.toEqual({ task: { id: 't', deviceId: 'xpod-cloud' } });
  expect(calls).toEqual([{ path: '/api/tasks', method: 'POST', body: {
    kind: 'interval', prompt: 'daily', workspace: POD, runner: 'pi:pi', deviceId: 'xpod-cloud', intervalSeconds: 3600 } }]);
  await expect(scheduleTaskOnDevice(request, { deviceId: 'xpod-cloud', prompt: 'x', workspace: POD })).rejects.toThrow('exactly one');
});

test('starts a Pi session on the named device and surfaces a refusal', async () => {
  const sse = (events: object[]) => () => new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
  const ok = recording({ '/v1/chatkit': sse([{ type: 'thread.created', thread: { id: 'thread-1' } }]) });
  await expect(startPiSessionOnDevice(ok.request, { deviceId: 'xpod-cloud', prompt: 'hi', workspace: POD }))
    .resolves.toEqual({ threadId: 'thread-1' });
  expect(ok.calls[0]?.body).toEqual({
    type: 'threads.create', metadata: { runtime: { runner: { type: 'pi', protocol: 'pi' } } },
    params: { workspace: POD, execution_device_id: 'xpod-cloud', input: { content: [{ type: 'input_text', text: 'hi' }] } },
  });
  const refused = recording({ '/v1/chatkit': sse([{ type: 'error', error: { message: 'The selected execution device is unavailable' } }]) });
  await expect(startPiSessionOnDevice(refused.request, { deviceId: 'xpod-cloud', prompt: 'hi', workspace: POD }))
    .rejects.toThrow('selected execution device is unavailable');
});
