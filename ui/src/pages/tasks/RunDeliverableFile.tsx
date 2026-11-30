import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Button, FormField, Input } from '@undefineds.co/shared-ui';
import type { XpodSolidRuntimeValue } from '../../solid/XpodSolidRuntime';
import {
  DeliverableContentConflictError,
  DeliverableDestinationError,
  DeliverableWriteRejectedError,
  DeliverableWriteUnconfirmedError,
  resolveDeliverableDestination,
  saveSelectedDeliverable,
  type DeliverableFileDraft,
  type SavedDeliverable,
} from './run-deliverable-file';

interface Props {
  runtime: XpodSolidRuntimeValue;
  webId: string;
  podIri: string;
  runId: string;
  onSelectArtifact?: (uri: string) => void;
}

function describeFailure(error: unknown): string {
  if (error instanceof DeliverableDestinationError) return '请选择当前 Pod 下的普通文件地址。权限和元数据资源不能用来保存文件。';
  if (error instanceof DeliverableContentConflictError) return 'Pod 目标已有不同内容，未覆盖。请选择其他目标或文件。';
  if (error instanceof DeliverableWriteRejectedError) return `Pod 拒绝了保存（HTTP ${error.status}）。请检查目标父容器和权限后重试。`;
  if (error instanceof DeliverableWriteUnconfirmedError) return '未确认保存。重试会写入同一文件和同一目标。';
  return '保存未完成。请重试。';
}

/** Explicitly saves one local workspace file to a user-selected Pod resource. */
export function RunDeliverableFile({ runtime, webId, podIri, runId, onSelectArtifact }: Props) {
  const pod = runtime.currentPod;
  if (runtime.webId !== webId || pod?.webId !== webId || pod.podUrl !== podIri) return null;
  // Remounting by identity is the reset boundary: no account, Pod, or Run
  // change can inherit another selection, pending retry, or confirmation.
  const identity = JSON.stringify([webId, podIri, runId]);
  return <DeliverableFileForm key={identity} runtime={runtime} webId={webId} podIri={podIri} runId={runId} onSelectArtifact={onSelectArtifact} />;
}

function DeliverableFileForm({ runtime, webId, podIri, runId, onSelectArtifact }: Props) {
  const [selected, setSelected] = useState<File>();
  const [destination, setDestination] = useState('');
  const [pending, setPending] = useState<DeliverableFileDraft>();
  const [saved, setSaved] = useState<SavedDeliverable>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const activeRequest = useRef(false);
  const scope = useRef<AbortController | undefined>(undefined);
  const runtimeRef = useRef(runtime);
  useLayoutEffect(() => { runtimeRef.current = runtime; }, [runtime]);
  useLayoutEffect(() => {
    const controller = new AbortController();
    scope.current = controller;
    return () => {
      controller.abort();
      activeRequest.current = false;
      if (scope.current === controller) scope.current = undefined;
    };
  }, []);

  const stillCurrent = (signal: AbortSignal) => {
    const current = runtimeRef.current;
    return !signal.aborted && current.webId === webId && current.currentPod?.webId === webId && current.currentPod.podUrl === podIri;
  };

  const save = async () => {
    const signal = scope.current?.signal;
    if (activeRequest.current || !signal || !stillCurrent(signal) || (!pending && !selected)) return;
    activeRequest.current = true;
    setBusy(true);
    setMessage('');
    setError('');
    try {
      let draft = pending;
      if (!draft && selected) {
        const target = resolveDeliverableDestination(podIri, destination, selected.name);
        const bytes = new Uint8Array(await selected.arrayBuffer());
        if (!stillCurrent(signal)) return;
        draft = { fileName: selected.name, bytes, destination: target };
        setPending(draft);
      }
      if (!draft) return;
      const result = await saveSelectedDeliverable({ fetch: runtime.fetch, scope: { webId, podIri, runId }, draft, signal });
      if (!stillCurrent(signal)) return;
      setPending(undefined);
      setSaved(result);
      setMessage(result.confirmedExisting ? '已确认同一文件保存在 Pod，未重复写入。' : '已保存所选文件到 Pod。');
    } catch (failure) {
      if (!stillCurrent(signal)) return;
      // A definite rejection or different existing content is not a lost
      // receipt; let the user explicitly choose another target or file.
      if (failure instanceof DeliverableWriteRejectedError || failure instanceof DeliverableContentConflictError) {
        setPending(undefined);
      }
      setError(describeFailure(failure));
    } finally {
      activeRequest.current = false;
      if (stillCurrent(signal)) setBusy(false);
    }
  };

  const discard = () => {
    if (activeRequest.current || busy) return;
    setPending(undefined);
    setError('');
    setMessage('');
  };

  const blockSubmit = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') event.preventDefault();
  };

  return <section aria-label="保存所选交付物" className="space-y-2 border-t pt-3">
    <p className="text-sm font-medium">保存所选交付物到 Pod</p>
    <FormField label="本地工作区文件">
      {({ id }) => <Input id={id} type="file" disabled={busy || Boolean(pending)}
        onChange={event => {
          setSelected(event.target.files?.[0]);
          setSaved(undefined);
          setMessage('');
          setError('');
        }} />}
    </FormField>
    <FormField label="Pod 目标" hint="当前 Pod 下的精确资源；以 / 结尾时使用所选文件名。">
      {({ id, ...control }) => <Input {...control} id={id} value={destination} disabled={busy || Boolean(pending)}
        placeholder="例如 project/notes.md 或完整 Pod 资源 URI"
        onKeyDown={blockSubmit} onChange={event => { setDestination(event.target.value); setSaved(undefined); setMessage(''); }} />}
    </FormField>
    {pending && <p className="break-all text-sm">待确认保存：{pending.fileName} → {pending.destination}</p>}
    {!pending && selected && <p className="break-all text-sm">所选文件：{selected.name}（{selected.size} 字节）</p>}
    <div className="flex flex-wrap gap-2">
      <Button type="button" variant="outline" disabled={busy || (!pending && (!selected || !destination.trim()))}
        onClick={() => void save()}>{pending ? '重试保存原文件' : '保存所选文件到 Pod'}</Button>
      {pending && <Button type="button" variant="ghost" disabled={busy} onClick={discard}>放弃待确认保存</Button>}
    </div>
    {message && <p role="status">{message}</p>}
    {saved && <p className="break-all text-sm">已确认资源：<a className="underline" href={saved.uri} target="_blank" rel="noreferrer">{saved.uri}</a></p>}
    {saved && onSelectArtifact && <Button type="button" variant="ghost" onClick={() => onSelectArtifact(saved.uri)}>
      将文件加入这次交接
    </Button>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
