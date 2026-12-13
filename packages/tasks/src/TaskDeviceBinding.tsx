import { Button, NativeSelect } from '@undefineds.co/shared-ui';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { TaskSummary } from './client';

export interface TaskBindingDevice {
  id: string;
  label: string;
}

export interface TaskDeviceBindingActions {
  list(signal: AbortSignal): Promise<TaskBindingDevice[]>;
  bind(task: TaskSummary, device: TaskBindingDevice, signal: AbortSignal): Promise<TaskSummary>;
}

export function TaskDeviceBinding({ actions, task, busy, onBound }: {
  actions: TaskDeviceBindingActions;
  task: TaskSummary;
  busy: boolean;
  onBound(task: TaskSummary): void;
}) {
  const [open, setOpen] = useState(false);
  const [devices, setDevices] = useState<TaskBindingDevice[]>();
  const [selected, setSelected] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const lifetime = useRef<AbortController | undefined>(undefined);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    lifetime.current = controller;
    void actions.list(controller.signal).then(found => {
      if (!controller.signal.aborted) setDevices(found);
    }).catch(() => {
      if (!controller.signal.aborted) {
        setDevices([]);
        setError('无法读取已验证的执行设备，请重试。');
      }
    });
    return () => controller.abort();
  }, [open, actions]);

  const bind = async (event: FormEvent) => {
    event.preventDefault();
    const device = devices?.find(candidate => candidate.id === selected);
    const signal = lifetime.current?.signal;
    if (!device || !signal || signal.aborted || busy || submitting) return;
    setSubmitting(true);
    setError('');
    try {
      const updated = await actions.bind(task, device, signal);
      if (!signal.aborted) onBound(updated);
    } catch (failure) {
      if (!signal.aborted) setError(failure instanceof Error ? failure.message : '暂时无法绑定执行设备，请重试。');
    } finally {
      if (!signal.aborted) setSubmitting(false);
    }
  };

  if (!open) return <Button size="sm" variant="outline" type="button" disabled={busy} onClick={() => {
    setDevices(undefined);
    setSelected('');
    setError('');
    setOpen(true);
  }}>绑定执行设备</Button>;

  return <form onSubmit={event => void bind(event)}>
    {!devices && <p role="status">正在读取执行设备…</p>}
    {devices?.length === 0 && !error && <p>当前没有可用于此 Pod 的已验证 Pi 设备。</p>}
    {!!devices?.length && <label>执行设备<NativeSelect value={selected} disabled={busy || submitting} onChange={event => setSelected(event.target.value)}>
      <option value="">请选择设备</option>
      {devices.map(device => <option key={device.id} value={device.id}>{device.label}</option>)}
    </NativeSelect></label>}
    {error && <p role="alert">{error}</p>}
    <Button size="sm" type="submit" disabled={!selected || busy || submitting}>确认绑定</Button>
    <Button size="sm" variant="ghost" type="button" disabled={submitting} onClick={() => setOpen(false)}>取消</Button>
  </form>;
}
