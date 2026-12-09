import type { TaskBindingDevice, TaskDeviceBindingActions } from '@undefineds.co/tasks';
import {
  classifyBoundRunRoute, discoverPairedRunDevices, parseApprovedRunDevice, withScopedTimeout,
} from './paired-run-devices';

const BIND_PATH = '/api/tasks/execution/attach';
const PI_RUNNER = 'pi:pi';
const DEVICE_UNAVAILABLE = '所选执行设备已不可用，请重新选择。';

export function createTaskDeviceBindingActions(dependencies: {
  current(): { webId: string; podIri: string; origin: string; fetch: typeof fetch } | undefined;
}): TaskDeviceBindingActions {
  const start = (signal: AbortSignal) => {
    const initial = dependencies.current();
    if (!initial) throw new Error('请选择登录账号和 Pod。');
    const assertCurrent = () => {
      signal.throwIfAborted();
      const current = dependencies.current();
      if (current?.webId !== initial.webId || current.podIri !== initial.podIri || current.origin !== initial.origin) {
        throw new Error('登录或 Pod 已改变，请重新选择执行设备。');
      }
      return current;
    };
    const request: typeof fetch = (url, init) => assertCurrent().fetch(url, init);
    const discover = async () => {
      const found = await discoverPairedRunDevices({
        origin: initial.origin, podIri: initial.podIri, fetch: request, signal, remembered: [], parseDevice: parseApprovedRunDevice,
      });
      assertCurrent();
      return found.devices.flatMap(device => {
        if (!device.acceptsManagedSchedules || !device.workspaces.some(choice =>
          choice.runner === PI_RUNNER && choice.workspace === initial.podIri)) return [];
        const route = classifyBoundRunRoute(found, { deviceId: device.deviceId, runner: PI_RUNNER, localOrigin: initial.origin });
        if (route.state !== 'reachable') return [];
        return [{
          id: JSON.stringify([initial.webId, initial.podIri, device.deviceId, device.pairing?.id, route.origin]),
          label: device.deviceId,
          deviceId: device.deviceId,
          origin: route.origin,
        }];
      });
    };
    return { assertCurrent, discover, podIri: initial.podIri };
  };

  return {
    async list(signal) {
      return (await start(signal).discover()).map(({ id, label }): TaskBindingDevice => ({ id, label }));
    },
    async bind(task, selected, signal) {
      if (task.deviceId || task.runner !== PI_RUNNER ||
          (task.schedule?.kind !== 'interval' && task.schedule?.kind !== 'cron') ||
          (task.status !== 'active' && task.status !== 'blocked') ||
          !Number.isSafeInteger(task.updatedAt) || task.updatedAt <= 0) {
        throw new Error('此任务当前无法绑定 Pi 执行设备。');
      }
      const operation = start(signal);
      const device = (await operation.discover()).find(candidate => candidate.id === selected.id);
      if (!device) throw new Error(DEVICE_UNAVAILABLE);
      const url = new URL(BIND_PATH, device.origin);
      if (url.origin !== device.origin) throw new Error(DEVICE_UNAVAILABLE);
      url.searchParams.set('id', task.id);
      const response = await operation.assertCurrent().fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Xpod-Pod-Url': operation.podIri },
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        body: JSON.stringify({ deviceId: device.deviceId, expectedUpdatedAt: task.updatedAt }),
        signal: withScopedTimeout(signal, 15_000),
      });
      const result = await response.json().catch(() => undefined) as {
        task?: typeof task;
        error?: string;
      } | undefined;
      operation.assertCurrent();
      if (!response.ok) {
        if (result?.error === 'Task binding was not confirmed: occurrence-in-progress') {
          throw new Error('当前回合正在处理，完成后可重试绑定。');
        }
        if (result?.error === 'Task revision changed' || result?.error === 'Task binding was not confirmed: revision-changed') {
          throw new Error('任务已更新，请刷新后重新绑定。');
        }
        throw new Error('暂时无法绑定执行设备，请检查连接后重试。');
      }
      if (result?.task?.id !== task.id || result.task.deviceId !== device.deviceId || result.task.runner !== task.runner ||
          !Number.isSafeInteger(result.task.updatedAt) || result.task.updatedAt < task.updatedAt) {
        throw new Error('未收到匹配的设备绑定回执，请刷新任务后重试。');
      }
      return { ...task, ...result.task };
    },
  };
}
