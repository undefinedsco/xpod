import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button } from '@undefineds.co/shared-ui';
import type { XpodSolidRuntimeValue } from '../../solid/XpodSolidRuntime';

type HistoryStatus = 'complete' | 'truncated' | 'unsupported' | 'missing' | 'unavailable';

type ToolKind = 'read' | 'edit' | 'delete' | 'move' | 'search' | 'execute' | 'think' | 'fetch' | 'switch_mode' | 'other';
type ToolStatus = 'pending' | 'in_progress' | 'completed' | 'failed';

type HistoryItem =
  | { kind: 'user_text' | 'agent_text'; text: string }
  | { kind: 'tool'; toolKind?: ToolKind; status?: ToolStatus };

interface HistoryView {
  status: HistoryStatus;
  items: HistoryItem[];
  needsSignIn: boolean;
}

const STATUSES = new Set<HistoryStatus>(['complete', 'truncated', 'unsupported', 'missing', 'unavailable']);
const TOOL_KINDS: Readonly<Record<ToolKind, string>> = {
  read: '读取', edit: '编辑', delete: '删除', move: '移动', search: '搜索',
  execute: '执行', think: '思考', fetch: '获取', switch_mode: '切换模式', other: '其他',
};
const TOOL_STATUSES: Readonly<Record<ToolStatus, string>> = {
  pending: '等待', in_progress: '进行中', completed: '已完成', failed: '失败',
};
const MAX_ITEMS = 512;
const MAX_TEXT_LENGTH = 32 * 1024;

function toolKind(value: unknown): ToolKind | undefined {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(TOOL_KINDS, value) ? value as ToolKind : undefined;
}

function toolStatus(value: unknown): ToolStatus | undefined {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(TOOL_STATUSES, value) ? value as ToolStatus : undefined;
}

function clipText(value: string): string {
  if (value.length <= MAX_TEXT_LENGTH) return value;
  const clipped = value.slice(0, MAX_TEXT_LENGTH);
  // Never leave a lone high surrogate at the cut.
  return /[\uD800-\uDBFF]$/u.test(clipped) ? clipped.slice(0, -1) : clipped;
}

function parseItem(value: unknown): HistoryItem | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const item = value as { kind?: unknown; text?: unknown };
  if (item.kind === 'user_text' || item.kind === 'agent_text') {
    if (typeof item.text !== 'string' || !item.text) return undefined;
    const text = clipText(item.text);
    return text ? { kind: item.kind, text } : undefined;
  }
  if (item.kind === 'tool') {
    const kind = toolKind((value as { toolKind?: unknown }).toolKind);
    const status = toolStatus((value as { status?: unknown }).status);
    return { kind: 'tool', ...(kind && { toolKind: kind }), ...(status && { status }) };
  }
  return undefined;
}

/**
 * Read only the documented display fields and the fixed sign-in notice.
 * Raw reasons, tool details and session identifiers stay out of component state.
 */
function parseHistory(value: unknown, allowFailureReason: boolean): HistoryView | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const response = value as { status?: unknown; items?: unknown; failureReason?: unknown };
  if (typeof response.status !== 'string' || !STATUSES.has(response.status as HistoryStatus)) return undefined;
  const status = response.status as HistoryStatus;
  const needsSignIn = allowFailureReason && response.failureReason === 'sign-in-required';
  if (status !== 'complete' && status !== 'truncated') return { status, items: [], needsSignIn };
  if (!Array.isArray(response.items)) return undefined;
  const items: HistoryItem[] = [];
  for (const raw of response.items.slice(0, MAX_ITEMS)) {
    const item = parseItem(raw);
    if (!item) return undefined;
    items.push(item);
  }
  return { status: response.items.length > MAX_ITEMS ? 'truncated' : status, items, needsSignIn };
}

function statusMessage(status: HistoryStatus): string | undefined {
  if (status === 'truncated') return '本机历史较长，仅显示部分记录。';
  if (status === 'unsupported') return '当前执行器不支持读取本机历史。';
  if (status === 'missing') return '此设备上没有对应的本机会话记录。';
  if (status === 'unavailable') return '本机历史暂时不可用。';
  return undefined;
}

function currentOwner(runtime: XpodSolidRuntimeValue, webId: string, podIri: string): boolean {
  const pod = runtime.currentPod;
  return runtime.webId === webId && pod?.webId === webId && pod.podUrl === podIri;
}

export function NativeRunHistory({ runtime, webId, podIri, runId }: {
  runtime: XpodSolidRuntimeValue;
  webId: string;
  podIri: string;
  runId: string;
}) {
  const runtimeRef = useRef(runtime);
  useLayoutEffect(() => { runtimeRef.current = runtime; }, [runtime]);
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<HistoryView>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => {
    request.current?.abort();
    request.current = null;
  }, []);

  const close = () => {
    request.current?.abort();
    request.current = null;
    setOpen(false);
    setView(undefined);
    setBusy(false);
    setError('');
  };

  const load = async () => {
    request.current?.abort();
    setOpen(true);
    setView(undefined);
    setError('');
    setBusy(true);
    const controller = new AbortController();
    request.current = controller;
    try {
      if (!currentOwner(runtimeRef.current, webId, podIri)) throw new Error('Run owner changed');
      const response = await runtimeRef.current.fetch(
        new URL(`/v1/runs/${encodeURIComponent(runId)}/native-history`, window.location.origin),
        {
          method: 'GET',
          headers: { 'X-Xpod-Pod-Url': podIri },
          credentials: 'omit',
          redirect: 'error',
          cache: 'no-store',
          signal: controller.signal,
        },
      );
      if (response.status !== 200 && response.status !== 404) {
        await response.body?.cancel();
        throw new Error('Native history is unavailable');
      }
      let history = parseHistory(await response.json().catch(() => undefined), response.status === 200);
      if (response.status === 404 && history?.status !== 'missing' && history?.status !== 'unavailable') {
        history = { status: 'unsupported', items: [], needsSignIn: false };
      }
      if (!history) throw new Error('Invalid native history response');
      controller.signal.throwIfAborted();
      if (request.current !== controller) return;
      if (!currentOwner(runtimeRef.current, webId, podIri)) throw new Error('Run owner changed');
      setView(history);
    } catch {
      if (!controller.signal.aborted && request.current === controller) {
        setView(undefined);
        setError('无法读取本机历史。');
      }
    } finally {
      if (request.current === controller) {
        request.current = null;
        setBusy(false);
      }
    }
  };

  const message = view && statusMessage(view.status);
  return <section aria-label="本机运行历史" className="space-y-2">
    <div className="flex flex-wrap items-center gap-2">
      <Button type="button" variant="outline" size="sm" aria-expanded={open}
        onClick={() => void load()}>查看本机历史</Button>
      {open && <Button type="button" variant="ghost" size="sm" onClick={close}>关闭本机历史</Button>}
    </div>
    {open && <div className="rounded-md border p-3 text-sm" aria-live="polite">
      {busy && <p role="status">正在读取本机历史…</p>}
      {error && <p role="alert">{error}</p>}
      {view?.needsSignIn && <p role="alert">执行此回合时需要登录。请在执行设备上用官方客户端登录，再发起新的回合。</p>}
      {message && <p className={view?.status === 'truncated' ? 'text-muted-foreground' : undefined}>{message}</p>}
      {view?.status === 'complete' && view.items.length === 0 &&
        <p className="text-muted-foreground">此本机会话还没有可显示的记录。</p>}
      {view && view.items.length > 0 && <ol className="space-y-2">
        {view.items.map((item, index) => <li key={index} className="space-y-1">
          {item.kind === 'tool'
            ? <p className="text-muted-foreground">{[
              '工具调用',
              ...(item.toolKind ? [TOOL_KINDS[item.toolKind]] : []),
              ...(item.status ? [TOOL_STATUSES[item.status]] : []),
            ].join(' · ')}</p>
            : <>
              <p className="text-xs font-medium text-muted-foreground">{item.kind === 'user_text' ? '你' : '执行器'}</p>
              <p className="whitespace-pre-wrap break-words">{item.text}</p>
            </>}
        </li>)}
      </ol>}
    </div>}
  </section>;
}
