import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Badge, Button } from '@undefineds.co/shared-ui';
import type { XpodSolidRuntimeValue } from '../../solid/XpodSolidRuntime';

type Limit = 'network' | 'install' | 'git-write' | 'outside-workspace' | 'protected-path' | 'link-escape' | 'unrecognized';

interface Change {
  path?: string;
  outside: boolean;
  body: string;
  kind: 'diff' | 'text';
  truncatedLines?: number;
  truncatedBytes?: number;
}

/** The documented fields only; anything else in the response is ignored. */
interface DetailView {
  kind?: string;
  title?: string;
  command?: { line: string; cwd?: string; cwdOutside: boolean };
  files: Array<{ path: string; outside: boolean }>;
  filesTruncated: boolean;
  changes: Change[];
  changesTruncated: boolean;
  reason?: string;
  workspace: 'inside' | 'outside' | 'unknown';
  limits: Limit[];
  outerSandbox: boolean;
}

type LoadState =
  | { status: 'loaded'; detail: DetailView }
  | { status: 'remote' | 'missing' | 'error' };

const LIMITS: Readonly<Record<Limit, string>> = {
  'outside-workspace': '工作区外', 'link-escape': '经链接到工作区外', 'protected-path': '受保护目录',
  network: '联网', install: '安装依赖', 'git-write': 'git 写操作', unrecognized: '未知命令',
};
const WORKSPACE: Readonly<Record<DetailView['workspace'], string>> = {
  inside: '工作区内', outside: '涉及工作区外', unknown: '工作区未知',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
const text = (value: unknown): string | undefined => typeof value === 'string' && value ? value : undefined;
const count = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
const isLimit = (value: unknown): value is Limit => typeof value === 'string' && Object.prototype.hasOwnProperty.call(LIMITS, value);

function parseChange(value: unknown): Change | undefined {
  if (!isRecord(value)) return undefined;
  const truncated = isRecord(value.truncated) ? value.truncated : {};
  const common = { path: text(value.path), outside: value.outside === true };
  if (typeof value.diff === 'string') return { ...common, kind: 'diff', body: value.diff, truncatedLines: count(truncated.totalLines) };
  if (typeof value.text === 'string') return { ...common, kind: 'text', body: value.text, truncatedBytes: count(truncated.totalBytes) };
  return undefined;
}

function parseDetail(value: unknown): DetailView | undefined {
  if (!isRecord(value) || !isRecord(value.detail)) return undefined;
  const detail = value.detail;
  const operation = isRecord(detail.operation) ? detail.operation : {};
  const command = isRecord(detail.command) && typeof detail.command.line === 'string' ? detail.command : undefined;
  const scope = isRecord(detail.scope) ? detail.scope : {};
  const workspace = scope.workspace === 'inside' || scope.workspace === 'outside' ? scope.workspace : 'unknown';
  const files = Array.isArray(detail.files) ? detail.files.flatMap(file =>
    isRecord(file) && text(file.path) ? [{ path: file.path as string, outside: file.outside === true }] : []) : [];
  const changes = Array.isArray(detail.changes)
    ? detail.changes.map(parseChange).filter((change): change is Change => change !== undefined) : [];
  return {
    kind: text(operation.kind), title: text(operation.title),
    ...(command && { command: { line: command.line as string, cwd: text(command.cwd), cwdOutside: command.cwdOutside === true } }),
    files, filesTruncated: detail.filesTruncated === true,
    changes, changesTruncated: detail.changesTruncated === true,
    reason: text(detail.reason),
    workspace, limits: Array.isArray(scope.limits) ? scope.limits.filter(isLimit) : [],
    outerSandbox: detail.outerSandbox === true,
  };
}

function currentOwner(runtime: XpodSolidRuntimeValue, webId: string, podIri: string): boolean {
  const pod = runtime.currentPod;
  return runtime.webId === webId && pod?.webId === webId && pod.podUrl === podIri;
}

/**
 * The full request, read from the execution device that holds it. Only that
 * device's own local session can read it; anywhere else the device answers
 * 403 and this shows where to look instead.
 */
export function ApprovalDetail({ runtime, webId, podIri, runId, approvalId }: {
  runtime: XpodSolidRuntimeValue;
  webId: string;
  podIri: string;
  runId: string;
  approvalId: string;
}) {
  const runtimeRef = useRef(runtime);
  useLayoutEffect(() => { runtimeRef.current = runtime; }, [runtime]);
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<LoadState>();
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => {
    request.current?.abort();
    request.current = null;
  }, []);

  const close = () => {
    request.current?.abort();
    request.current = null;
    setOpen(false);
    setState(undefined);
  };

  const load = async () => {
    request.current?.abort();
    setOpen(true);
    setState(undefined);
    const controller = new AbortController();
    request.current = controller;
    let next: LoadState = { status: 'error' };
    try {
      if (!currentOwner(runtimeRef.current, webId, podIri)) throw new Error('Run owner changed');
      const response = await runtimeRef.current.fetch(
        new URL(`/v1/runs/${encodeURIComponent(runId)}/approvals/${encodeURIComponent(approvalId)}/detail`, window.location.origin),
        {
          method: 'GET',
          headers: { 'X-Xpod-Pod-Url': podIri },
          credentials: 'omit',
          redirect: 'error',
          cache: 'no-store',
          signal: controller.signal,
        },
      );
      if (response.status === 200) {
        const detail = parseDetail(await response.json().catch(() => undefined));
        if (detail) next = { status: 'loaded', detail };
      } else {
        await response.body?.cancel();
        if (response.status === 403) next = { status: 'remote' };
        if (response.status === 404) next = { status: 'missing' };
      }
      controller.signal.throwIfAborted();
      if (!currentOwner(runtimeRef.current, webId, podIri)) next = { status: 'error' };
    } catch {
      if (controller.signal.aborted) return;
      next = { status: 'error' };
    }
    if (request.current !== controller) return;
    request.current = null;
    setState(next);
  };

  const detail = state?.status === 'loaded' ? state.detail : undefined;
  return <section aria-label="详细申请" className="space-y-2">
    <div className="flex flex-wrap items-center gap-2">
      <Button type="button" variant="outline" size="sm" aria-expanded={open} onClick={() => void load()}>查看详细申请</Button>
      {open && <Button type="button" variant="ghost" size="sm" onClick={close}>收起</Button>}
    </div>
    {open && <div className="space-y-3 rounded-md border p-3 text-sm" aria-live="polite">
      {!state && <p role="status">正在读取详细申请…</p>}
      {state?.status === 'remote' && <p>详情只保存在执行设备上，请在该设备的桌面 Xpod 打开此任务查看。</p>}
      {state?.status === 'missing' && <p className="text-muted-foreground">此申请的详情已不在执行设备上，可能已处理或过期。</p>}
      {state?.status === 'error' && <p role="alert">无法读取详细申请。</p>}
      {detail && <>
        <div className="space-y-1">
          <p className="text-xs font-medium text-muted-foreground">操作</p>
          <p className="break-words">{[ detail.kind, detail.title ].filter(Boolean).join(' · ') || '未说明'}</p>
        </div>
        {detail.command && <div className="space-y-1">
          <p className="text-xs font-medium text-muted-foreground">命令</p>
          <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded bg-muted p-2 font-mono text-xs">{detail.command.line}</pre>
          {detail.command.cwd && <p className="break-all text-xs text-muted-foreground">
            {detail.command.cwdOutside ? '目录（工作区外）：' : '目录：'}{detail.command.cwd}
          </p>}
        </div>}
        {detail.files.length > 0 && <div className="space-y-1">
          <p className="text-xs font-medium text-muted-foreground">文件</p>
          <ul className="space-y-0.5">{detail.files.map(file => <li key={file.path} className="break-all font-mono text-xs">
            {file.path}{file.outside && <span className="ml-2 font-sans text-destructive">工作区外</span>}
          </li>)}</ul>
          {detail.filesTruncated && <p className="text-xs text-muted-foreground">还有更多文件未列出。</p>}
        </div>}
        {detail.changes.length > 0 && <div className="space-y-1">
          <p className="text-xs font-medium text-muted-foreground">改动</p>
          {detail.changes.map((change, index) => <div key={index} className="space-y-1">
            {change.path && <p className="break-all font-mono text-xs">
              {change.path}{change.outside && <span className="ml-2 font-sans text-destructive">工作区外</span>}
            </p>}
            <pre className="max-h-80 overflow-auto whitespace-pre rounded bg-muted p-2 font-mono text-xs">{change.body}</pre>
            {change.truncatedLines && <p className="text-xs text-muted-foreground">已截断，共 {change.truncatedLines} 行</p>}
            {change.truncatedBytes && <p className="text-xs text-muted-foreground">只显示开头部分，共 {change.truncatedBytes} 字节</p>}
          </div>)}
          {detail.changesTruncated && <p className="text-xs text-muted-foreground">改动较多，其余部分未显示。</p>}
        </div>}
        {detail.reason && <div className="space-y-1">
          <p className="text-xs font-medium text-muted-foreground">原因（执行器自述，未核实）</p>
          <p className="whitespace-pre-wrap break-words">{detail.reason}</p>
        </div>}
        <div className="space-y-1">
          <p className="text-xs font-medium text-muted-foreground">影响范围</p>
          <div className="flex flex-wrap gap-1">
            <Badge variant="outline">{WORKSPACE[detail.workspace]}</Badge>
            {detail.limits.map(limit => <Badge key={limit} variant="outline">{LIMITS[limit]}</Badge>)}
          </div>
        </div>
        <p className="text-xs text-muted-foreground">{detail.outerSandbox
          ? '外层系统沙箱仍然有效：即使批准，也只能在沙箱允许的范围内执行。'
          : '该执行器未在已认证沙箱中运行。'}</p>
      </>}
    </div>}
  </section>;
}
