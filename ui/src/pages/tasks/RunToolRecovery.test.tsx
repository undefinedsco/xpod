// @vitest-environment jsdom
/**
 * The local Pi recovery surface is the only place a parked local tool decision is
 * submitted. It must never fire on mount, never decide without an exact live
 * reference and the selected Pod, and never let a reply from a previous
 * Run/owner/Pod scope move the current one.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { XpodSolidRuntimeValue } from '../../solid/XpodSolidRuntime';
import { RunToolRecovery } from './RunToolRecovery';

const WEB_ID = 'https://pod.test/alice/profile/card#me';
const POD = 'https://pod.test/alice/';
const RUN = 'task/work/2026/11/26/runs.ttl#run_one';
const OTHER_RUN = 'task/work/2026/11/26/runs.ttl#run_two';
const REFERENCE = 'tool_recovery_0123456789abcdef0123456789abcdef';
const OTHER_REFERENCE = 'tool_recovery_fedcba9876543210fedcba9876543210';

function runtime(overrides: Partial<XpodSolidRuntimeValue> = {}): XpodSolidRuntimeValue {
  return {
    session: {} as XpodSolidRuntimeValue['session'],
    pod: {} as XpodSolidRuntimeValue['pod'],
    fetch,
    state: { status: 'authenticated', webId: WEB_ID, podUrl: POD },
    webId: WEB_ID,
    podUrl: POD,
    currentPod: { webId: WEB_ID, podUrl: POD, database: {} as never, collections: 'ready' },
    login: async () => undefined,
    logout: async () => undefined,
    ...overrides,
  };
}

type Call = { url: string; method: string; headers: Record<string, string>; body?: unknown };

/** A fetch double that records every request and answers by method/status queue. */
function transport(handler: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
    };
    calls.push(call);
    return handler(call);
  });
  return { calls, fetchMock };
}

const list = (...references: string[]) => Response.json({ recoveries: references.map(reference => ({ reference, status: 'live' })) });
const posts = (calls: Call[]) => calls.filter(call => call.method === 'POST');

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('RunToolRecovery', () => {
  it('reads the relative Run id with the selected Pod header and never posts on mount', async () => {
    const { calls, fetchMock } = transport(() => list(REFERENCE));
    render(<RunToolRecovery runtime={runtime({ fetch: fetchMock })} webId={WEB_ID} podIri={POD} runId={RUN} />);
    await screen.findByRole('button', { name: '确认该操作已完成' });

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      url: new URL(`/v1/runs/${encodeURIComponent(RUN)}/tool-recovery`, window.location.origin).href,
      method: 'GET',
      headers: { 'x-xpod-pod-url': POD },
    });
    expect(calls[0].url).not.toContain('https://pod.test/alice/.data');
    expect(calls[0].body).toBeUndefined();
    expect(posts(calls)).toHaveLength(0);
  });

  it('treats a 404 read as no local recovery entry without offering a decision', async () => {
    const { calls, fetchMock } = transport(() => Response.json({ error: 'No writable local execution is open for this Run' }, { status: 404 }));
    render(<RunToolRecovery runtime={runtime({ fetch: fetchMock })} webId={WEB_ID} podIri={POD} runId={RUN} />);
    await screen.findByText(/本机没有可处理的恢复操作/);
    expect(screen.queryByRole('button', { name: '确认该操作已完成' })).toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('GET');
  });

  it('renders no decision buttons without an exact live reference', async () => {
    // A well-formed reply that is not the declared live status is simply not actionable.
    const nonLive = transport(() => Response.json({ recoveries: [{ reference: REFERENCE, status: 'parked' }] }));
    const first = render(<RunToolRecovery runtime={runtime({ fetch: nonLive.fetchMock })} webId={WEB_ID} podIri={POD} runId={RUN} />);
    await screen.findByText(/本机暂时没有可处理的操作/);
    expect(screen.queryByRole('button', { name: '确认该操作已完成' })).toBeNull();
    expect(screen.queryByText(REFERENCE)).toBeNull();
    first.unmount();

    // Malformed or unknown references are untrusted and never become buttons.
    for (const body of [
      { recoveries: [{ reference: 'task/secret', status: 'live' }] },
      { recoveries: [{ reference: REFERENCE, status: 'live', taskId: '42' }] },
      { recoveries: [{ reference: REFERENCE }] },
      { recoveries: 'nope' },
      {},
    ]) {
      const { fetchMock } = transport(() => Response.json(body));
      const { unmount } = render(<RunToolRecovery runtime={runtime({ fetch: fetchMock })} webId={WEB_ID} podIri={POD} runId={RUN} />);
      await screen.findByRole('alert');
      expect(screen.queryByRole('button', { name: '确认该操作已完成' })).toBeNull();
      expect(screen.queryByText(REFERENCE)).toBeNull();
      unmount();
    }
  });

  it('submits one explicit decision with only the opaque reference, disables while in flight, and refreshes', async () => {
    const decisions: Call[] = [];
    let release: (() => void) | undefined;
    const { calls, fetchMock } = transport(call => {
      if (call.method === 'GET') return list(REFERENCE);
      decisions.push(call);
      return new Promise<Response>(resolve => {
        release = () => resolve(Response.json({ status: 'delivered' }));
      });
    });
    render(<RunToolRecovery runtime={runtime({ fetch: fetchMock })} webId={WEB_ID} podIri={POD} runId={RUN} />);
    fireEvent.click(await screen.findByRole('button', { name: '重试并再次执行该操作' }));

    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    expect(decisions[0]).toMatchObject({
      url: new URL(`/v1/runs/${encodeURIComponent(RUN)}/tool-recovery`, window.location.origin).href,
      headers: { 'x-xpod-pod-url': POD, 'content-type': 'application/json' },
      body: { reference: REFERENCE, action: 'retry' },
    });
    expect(Object.keys(decisions[0].body as object).sort()).toEqual(['action', 'reference']);
    expect((screen.getByRole('button', { name: '确认该操作已完成' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: '重试并再次执行该操作' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: '放弃该操作' }) as HTMLButtonElement).disabled).toBe(true);

    release!();
    await screen.findByText('决定已提交，运行已继续。');
    await waitFor(() => expect(calls.filter(call => call.method === 'GET')).toHaveLength(2));
    expect(posts(calls)).toHaveLength(1);
  });

  it('reports a delivered decision and refreshes the current surface exactly once', async () => {
    const onApplied = vi.fn();
    let gets = 0;
    const { fetchMock } = transport(call => {
      if (call.method === 'POST') return Response.json({ status: 'delivered' });
      gets += 1;
      return gets === 1 ? list(REFERENCE) : Response.json({ recoveries: [] });
    });
    render(<RunToolRecovery runtime={runtime({ fetch: fetchMock })} webId={WEB_ID} podIri={POD} runId={RUN} onApplied={onApplied} />);
    fireEvent.click(await screen.findByRole('button', { name: '确认该操作已完成' }));
    await screen.findByText('决定已提交，运行已继续。');
    expect(onApplied).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: '确认该操作已完成' })).toBeNull();
    // The post-decision refresh is a GET, never another POST.
    await waitFor(() => expect(fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'GET')).toHaveLength(2));
  });

  it('treats duplicate as applied but never as a second decision', async () => {
    const onApplied = vi.fn();
    const { calls, fetchMock } = transport(call => call.method === 'POST' ? Response.json({ status: 'duplicate' }) : list(REFERENCE));
    render(<RunToolRecovery runtime={runtime({ fetch: fetchMock })} webId={WEB_ID} podIri={POD} runId={RUN} onApplied={onApplied} />);
    fireEvent.click(await screen.findByRole('button', { name: '放弃该操作' }));
    await screen.findByText('已确认此前的决定，运行已继续。');
    expect(onApplied).toHaveBeenCalledTimes(1);
    expect(posts(calls)).toHaveLength(1);
  });

  it('does not claim a decision on 409 and removes the dead reference', async () => {
    for (const [status, message] of [['closed', '该操作已经结束，无需再决定。'], ['stale', '这次恢复已失效，请重新查看运行。']] as const) {
      const { fetchMock } = transport(call => call.method === 'POST'
        ? Response.json({ status }, { status: 409 }) : list(REFERENCE));
      const { unmount } = render(<RunToolRecovery runtime={runtime({ fetch: fetchMock })} webId={WEB_ID} podIri={POD} runId={RUN} />);
      fireEvent.click(await screen.findByRole('button', { name: '确认该操作已完成' }));
      await screen.findByText(message);
      expect(screen.queryByText('决定已提交，运行已继续。')).toBeNull();
      expect(screen.queryByRole('button', { name: '确认该操作已完成' })).toBeNull();
      unmount();
    }
  });

  it('treats a 404 local writer as unavailable without claiming the decision was applied', async () => {
    const { fetchMock } = transport(call => call.method === 'POST'
      ? Response.json({ error: 'No writable local execution is open for this Run' }, { status: 404 }) : list(REFERENCE));
    render(<RunToolRecovery runtime={runtime({ fetch: fetchMock })} webId={WEB_ID} podIri={POD} runId={RUN} />);
    fireEvent.click(await screen.findByRole('button', { name: '确认该操作已完成' }));
    await screen.findByText(/本机没有可处理的恢复操作/);
    expect(screen.queryByText('决定已提交，运行已继续。')).toBeNull();
    expect(screen.queryByRole('button', { name: '确认该操作已完成' })).toBeNull();
  });

  it('drops a late reply from the previous Run scope and never posts against the new one', async () => {
    let releaseRead: ((response: Response) => void) | undefined;
    const { calls, fetchMock } = transport(call => {
      if (call.url.includes(encodeURIComponent(RUN)) && call.method === 'GET') {
        return new Promise<Response>(resolve => { releaseRead = resolve; });
      }
      return list(OTHER_REFERENCE);
    });
    const { rerender } = render(<RunToolRecovery runtime={runtime({ fetch: fetchMock })} webId={WEB_ID} podIri={POD} runId={RUN} />);
    expect(screen.getByText('正在读取本机恢复入口…')).toBeTruthy();

    rerender(<RunToolRecovery runtime={runtime({ fetch: fetchMock })} webId={WEB_ID} podIri={POD} runId={OTHER_RUN} />);
    await screen.findByRole('button', { name: '确认该操作已完成' });
    const before = calls.length;

    releaseRead!(list(REFERENCE));
    await waitFor(() => expect(screen.queryByText('正在读取本机恢复入口…')).toBeNull());
    // The stale reply is ignored: the current Run still offers exactly its own reference.
    expect(calls.length).toBe(before);
    fireEvent.click(screen.getByRole('button', { name: '确认该操作已完成' }));
    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    expect(posts(calls)[0].url).toContain(encodeURIComponent(OTHER_RUN));
    expect(posts(calls)[0].body).toEqual({ reference: OTHER_REFERENCE, action: 'confirm' });
  });

  it('drops a late read reply after the owner changes instead of applying it to the new scope', async () => {
    const bob = 'https://pod.test/bob/profile/card#me';
    const bobPod = 'https://pod.test/bob/';
    let releaseRead: ((response: Response) => void) | undefined;
    const { fetchMock } = transport(call => {
      if (call.headers['x-xpod-pod-url'] === POD) {
        return new Promise<Response>(resolve => { releaseRead = resolve; });
      }
      return Response.json({ recoveries: [] });
    });
    const { rerender } = render(<RunToolRecovery runtime={runtime({ fetch: fetchMock })} webId={WEB_ID} podIri={POD} runId={RUN} />);
    expect(screen.getByText('正在读取本机恢复入口…')).toBeTruthy();

    rerender(<RunToolRecovery runtime={runtime({ fetch: fetchMock, webId: bob,
      currentPod: { webId: bob, podUrl: bobPod, database: {} as never, collections: 'ready' } })}
      webId={bob} podIri={bobPod} runId={RUN} />);
    await screen.findByText(/本机暂时没有可处理的操作/);

    releaseRead!(list(REFERENCE));
    await waitFor(() => expect(screen.queryByText('正在读取本机恢复入口…')).toBeNull());
    expect(screen.queryByRole('button', { name: '确认该操作已完成' })).toBeNull();
    expect(screen.queryByText(REFERENCE)).toBeNull();
  });

  it('drops a late POST reply after the Pod changes instead of applying it to the new scope', async () => {
    const bob = 'https://pod.test/bob/';
    let releasePost: ((response: Response) => void) | undefined;
    const { fetchMock } = transport(call => {
      if (call.method === 'POST') return new Promise<Response>(resolve => { releasePost = resolve; });
      return list(REFERENCE);
    });
    const { rerender } = render(<RunToolRecovery runtime={runtime({ fetch: fetchMock })} webId={WEB_ID} podIri={POD} runId={RUN} />);
    fireEvent.click(await screen.findByRole('button', { name: '确认该操作已完成' }));
    await waitFor(() => expect(releasePost).toBeDefined());

    rerender(<RunToolRecovery runtime={runtime({ fetch: fetchMock, webId: WEB_ID, currentPod: { webId: WEB_ID, podUrl: bob, database: {} as never, collections: 'ready' } })}
      webId={WEB_ID} podIri={bob} runId={RUN} />);
    releasePost!(Response.json({ status: 'delivered' }));
    await waitFor(() => expect(screen.queryByText('决定已提交，运行已继续。')).toBeNull());
    expect(screen.queryByText('正在读取本机恢复入口…')).toBeNull();
  });

  it('does not apply a decision whose JSON body resolves after the Run scope changes', async () => {
    const onApplied = vi.fn();
    let jsonStarted = false;
    let resolveJson: ((value: unknown) => void) | undefined;
    const { calls, fetchMock } = transport(call => {
      if (call.method === 'GET') return list(REFERENCE);
      // The Response itself arrives while the original scope is current; only its
      // body parsing straddles the switch.
      const response = Response.json({ status: 'delivered' });
      Object.defineProperty(response, 'json', {
        value: () => new Promise<unknown>(resolve => { jsonStarted = true; resolveJson = resolve; }),
      });
      return response;
    });
    const oldGet = () => calls.filter(call => call.method === 'GET' && call.url.includes(encodeURIComponent(RUN))).length;
    const { rerender } = render(<RunToolRecovery runtime={runtime({ fetch: fetchMock })} webId={WEB_ID} podIri={POD} runId={RUN} onApplied={onApplied} />);
    fireEvent.click(await screen.findByRole('button', { name: '确认该操作已完成' }));
    await waitFor(() => expect(jsonStarted).toBe(true));
    expect(oldGet()).toBe(1);

    rerender(<RunToolRecovery runtime={runtime({ fetch: fetchMock })} webId={WEB_ID} podIri={POD} runId={OTHER_RUN} />);
    await screen.findByRole('button', { name: '确认该操作已完成' });
    resolveJson!({ status: 'delivered' });
    // Let the parsed body and every queued continuation run against the new scope.
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(onApplied).not.toHaveBeenCalled();
    expect(oldGet()).toBe(1);
    expect(screen.queryByText('决定已提交，运行已继续。')).toBeNull();
    expect(screen.getByRole('button', { name: '确认该操作已完成' })).toBeTruthy();
  });

  it('keeps retry unemphasized and explains its consequence once', async () => {
    const { fetchMock } = transport(() => list(REFERENCE));
    render(<RunToolRecovery runtime={runtime({ fetch: fetchMock })} webId={WEB_ID} podIri={POD} runId={RUN} />);
    const retry = await screen.findByRole('button', { name: '重试并再次执行该操作' });
    expect(retry.className).toContain('border-input');
    expect(retry.className).not.toContain('bg-primary');
    expect(screen.getAllByText('重试会再次执行同一操作，可能产生重复结果或副作用；确认不会再次执行。')).toHaveLength(1);
    expect(screen.queryByText('只有你点击按钮才会提交决定，不会自动重试或重复提交。')).toBeNull();
  });

  it('renders nothing when the runtime belongs to another owner or Pod', () => {
    const { container } = render(<RunToolRecovery runtime={runtime({ webId: 'https://pod.test/bob/profile/card#me' })}
      webId={WEB_ID} podIri={POD} runId={RUN} />);
    expect(container.textContent).toBe('');
  });

  it('never posts a non-canonical Run resource id, even if the route is requested', async () => {
    const { calls, fetchMock } = transport(() => list(REFERENCE));
    render(<RunToolRecovery runtime={runtime({ fetch: fetchMock })} webId={WEB_ID} podIri={POD} runId="https://pod.test/alice/.data/task/x/runs.ttl#run" />);
    await screen.findByText(/本机没有可处理的恢复操作/);
    expect(calls).toHaveLength(0);
  });
});
