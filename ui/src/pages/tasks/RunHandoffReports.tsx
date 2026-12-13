import { useEffect, useRef, useState } from 'react';
import { Button } from '@undefineds.co/shared-ui';
import type { XpodSolidRuntimeValue } from '../../solid/XpodSolidRuntime';
import { listHandoffReports, readHandoffDraft, saveHandoffReport, type HandoffReport, type HandoffReportDraft } from './run-handoff-reports';
import { RunDeliverableFile } from './RunDeliverableFile';

interface Props {
  runtime: XpodSolidRuntimeValue;
  webId: string;
  podIri: string;
  runId: string;
  summary?: string;
  onSelect?: (report: HandoffReport) => void;
  onSelectArtifact?: (uri: string) => void;
}

export function RunHandoffReports({ runtime, webId, podIri, runId, summary, onSelect, onSelectArtifact }: Props) {
  const key = JSON.stringify(['xpod.handoff-report', webId, podIri, runId]);
  const [reports, setReports] = useState<HandoffReport[]>();
  const [pending, setPending] = useState<HandoffReportDraft | undefined>(() => {
    try { return readHandoffDraft(sessionStorage, key); } catch { return undefined; }
  });
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const activeRequest = useRef(false);
  const scope = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    const controller = new AbortController();
    scope.current = controller;
    return () => controller.abort();
  }, [key]);
  const pod = runtime.currentPod;
  if (pod?.podUrl !== podIri || pod.webId !== webId || runtime.webId !== webId) return null;
  async function perform(save: boolean) {
    const signal = scope.current?.signal;
    if (activeRequest.current || !signal || signal.aborted || !pod) return;
    activeRequest.current = true;
    setBusy(true);
    setMessage('');
    setError('');
    try {
      if (save) {
        const selected = summary?.trim();
        let draft = readHandoffDraft(sessionStorage, key);
        if (!draft) {
          if (!selected) return;
          draft = { key: crypto.randomUUID(), createdAt: Date.now(), summary: selected };
          sessionStorage.setItem(key, JSON.stringify(draft));
          setPending(draft);
        }
        const saved = await saveHandoffReport(pod.database, podIri, webId, runId, draft);
        signal.throwIfAborted();
        sessionStorage.removeItem(key);
        setPending(undefined);
        setReports(previous => [...(previous ?? []).filter(item => item.iri !== saved.iri), saved]);
        setMessage('已保存到 Pod。');
      } else {
        const stored = await listHandoffReports(pod.database, podIri, runId);
        signal.throwIfAborted();
        setReports(stored);
      }
    } catch {
      if (!signal.aborted) setError(save ? '未确认保存。重试会写入同一份摘要。' : '暂时无法读取已保存的摘要。');
    } finally {
      activeRequest.current = false;
      if (!signal.aborted) setBusy(false);
    }
  }
  return <section aria-label="运行交接记录" className="space-y-2">
    <div className="flex flex-wrap gap-2">
      <Button type="button" variant="outline" disabled={busy} onClick={() => void perform(false)}>查看已存摘要</Button>
      {(summary !== undefined || pending) && <Button type="button" variant="outline" disabled={busy || (!pending && !summary?.trim())}
        onClick={() => void perform(true)}>{pending ? '重试保存原摘要' : '将摘要保存到 Pod'}</Button>}
    </div>
    {pending && <p className="whitespace-pre-wrap text-sm">待确认保存的摘要：{pending.summary}</p>}
    {message && <p role="status">{message}</p>}
    {error && <p role="alert">{error}</p>}
    {reports && !reports.length && <p className="text-sm">此运行还没有已保存的交接摘要。</p>}
    {reports && reports.length > 0 && <ul>{reports.map(report => <li key={report.iri} className="space-y-1">
      <p className="whitespace-pre-wrap">{report.summary}</p>
      {onSelect && <Button type="button" variant="ghost" onClick={() => onSelect(report)}>使用这份摘要</Button>}
    </li>)}</ul>}
    <RunDeliverableFile runtime={runtime} webId={webId} podIri={podIri} runId={runId} onSelectArtifact={onSelectArtifact} />
  </section>;
}
