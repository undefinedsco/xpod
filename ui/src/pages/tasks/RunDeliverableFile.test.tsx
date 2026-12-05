// @vitest-environment jsdom
/**
 * The deliverable form is the only entry point that starts a Pod upload. Opening
 * it, changing the destination, or changing account/Pod/Run must not write.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { XpodSolidRuntimeValue } from '../../solid/XpodSolidRuntime';
import { RunDeliverableFile } from './RunDeliverableFile';

const WEB_ID = 'https://pod.test/alice/profile/card#me';
const POD = 'https://pod.test/alice/';
const RUN = 'task/work/2026/11/25/runs.ttl#run_one';
const BOB = 'https://pod.test/bob/profile/card#me';
const BOB_POD = 'https://pod.test/bob/';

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

function choose(text = 'reviewed result\n', name = 'review.md') {
  const input = screen.getByLabelText('本地工作区文件') as HTMLInputElement;
  const file = new File([text], name, { type: 'text/markdown' });
  Object.defineProperty(file, 'arrayBuffer', {
    value: async () => new TextEncoder().encode(text).buffer,
  });
  fireEvent.change(input, { target: { files: [file] } });
  return file;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('RunDeliverableFile', () => {
  it('does not upload when opened or when only a destination is entered', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 201 }));
    render(<RunDeliverableFile runtime={runtime({ fetch: fetchMock })} webId={WEB_ID} podIri={POD} runId={RUN} />);
    fireEvent.change(screen.getByLabelText('Pod 目标'), { target: { value: 'reports/review.md' } });
    choose();
    await screen.findByText(/所选文件：review\.md/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('saves the explicitly selected file to the exact Pod URI and shows the confirmed link', async () => {
    const target = 'https://pod.test/alice/reports/review.md';
    let stored: ArrayBuffer | undefined;
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        stored = init.body as ArrayBuffer;
        return new Response(null, { status: 201 });
      }
      return new Response(stored, { status: stored ? 200 : 404 });
    });
    render(<RunDeliverableFile runtime={runtime({ fetch: fetchMock })} webId={WEB_ID} podIri={POD} runId={RUN} />);
    choose();
    await screen.findByText(/所选文件：review\.md/);
    fireEvent.change(screen.getByLabelText('Pod 目标'), { target: { value: 'reports/review.md' } });
    fireEvent.click(screen.getByRole('button', { name: '保存所选文件到 Pod' }));

    await screen.findByText('已保存所选文件到 Pod。');
    expect(fetchMock.mock.calls.map(([url, init]) => [String(url), init?.method ?? 'GET'])).toEqual([
      [target, 'PUT'], [target, 'GET'],
    ]);
    expect(new TextDecoder().decode(stored)).toBe('reviewed result\n');
    expect(screen.getByRole('link', { name: target }).getAttribute('href')).toBe(target);
  });

  it('retries a lost receipt against the same URI and bytes rather than uploading again to another URI', async () => {
    const target = 'https://pod.test/alice/reports/review.md';
    let stored: ArrayBuffer | undefined;
    let lose = true;
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        if (stored) return new Response(null, { status: 412 });
        stored = init.body as ArrayBuffer;
        if (lose) { lose = false; throw new TypeError('connection reset after commit'); }
        return new Response(null, { status: 201 });
      }
      return new Response(stored, { status: stored ? 200 : 404 });
    });
    render(<RunDeliverableFile runtime={runtime({ fetch: fetchMock })} webId={WEB_ID} podIri={POD} runId={RUN} />);
    choose();
    await screen.findByText(/所选文件：review\.md/);
    fireEvent.change(screen.getByLabelText('Pod 目标'), { target: { value: 'reports/review.md' } });
    fireEvent.click(screen.getByRole('button', { name: '保存所选文件到 Pod' }));
    await screen.findByText(/未确认保存。重试会写入同一文件和同一目标/);
    expect(screen.getByText(new RegExp(`待确认保存：review\\.md → ${target}`))).toBeTruthy();
    expect((screen.getByLabelText('本地工作区文件') as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByLabelText('Pod 目标') as HTMLInputElement).disabled).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: '重试保存原文件' }));
    await screen.findByText('已确认同一文件保存在 Pod，未重复写入。');
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT').map(([url]) => String(url))).toEqual([target, target]);
    expect(screen.getByRole('link', { name: target }).getAttribute('href')).toBe(target);
  });

  it('does not overwrite different existing content and keeps the failure explicit', async () => {
    const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => init?.method === 'PUT'
      ? new Response(null, { status: 412 })
      : new Response(new TextEncoder().encode('owner content'), { status: 200 }));
    render(<RunDeliverableFile runtime={runtime({ fetch: fetchMock })} webId={WEB_ID} podIri={POD} runId={RUN} />);
    choose();
    await screen.findByText(/所选文件：review\.md/);
    fireEvent.change(screen.getByLabelText('Pod 目标'), { target: { value: 'reports/review.md' } });
    fireEvent.click(screen.getByRole('button', { name: '保存所选文件到 Pod' }));
    await screen.findByText(/Pod 目标已有不同内容，未覆盖/);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(1);
    expect(screen.queryByText(/待确认保存/)).toBeNull();
  });

  it('clears a selected file and pending retry when the account or Pod changes', async () => {
    const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => init?.method === 'PUT'
      ? (() => { throw new TypeError('no receipt'); })() : new Response(null, { status: 404 }));
    const { rerender } = render(<RunDeliverableFile runtime={runtime({ fetch: fetchMock })}
      webId={WEB_ID} podIri={POD} runId={RUN} />);
    choose();
    await screen.findByText(/所选文件：review\.md/);
    fireEvent.change(screen.getByLabelText('Pod 目标'), { target: { value: 'reports/review.md' } });
    fireEvent.click(screen.getByRole('button', { name: '保存所选文件到 Pod' }));
    await screen.findByText(/未确认保存/);

    const bobRuntime = runtime({
      fetch: fetchMock, webId: BOB, podUrl: BOB_POD,
      state: { status: 'authenticated', webId: BOB, podUrl: BOB_POD },
      currentPod: { webId: BOB, podUrl: BOB_POD, database: {} as never, collections: 'ready' },
    });
    rerender(<RunDeliverableFile runtime={bobRuntime} webId={BOB} podIri={BOB_POD} runId={RUN} />);
    await waitFor(() => expect(screen.queryByText(/待确认保存/)).toBeNull());
    expect((screen.getByLabelText('本地工作区文件') as HTMLInputElement).disabled).toBe(false);
    expect((screen.getByLabelText('Pod 目标') as HTMLInputElement).value).toBe('');
  });

  it('clears a pending retry when the source Run changes', async () => {
    const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => init?.method === 'PUT'
      ? (() => { throw new TypeError('no receipt'); })() : new Response(null, { status: 404 }));
    const { rerender } = render(<RunDeliverableFile runtime={runtime({ fetch: fetchMock })}
      webId={WEB_ID} podIri={POD} runId={RUN} />);
    choose();
    await screen.findByText(/所选文件：review\.md/);
    fireEvent.change(screen.getByLabelText('Pod 目标'), { target: { value: 'reports/review.md' } });
    fireEvent.click(screen.getByRole('button', { name: '保存所选文件到 Pod' }));
    await screen.findByText(/未确认保存/);

    rerender(<RunDeliverableFile runtime={runtime({ fetch: fetchMock })}
      webId={WEB_ID} podIri={POD} runId="task/work/2026/11/25/runs.ttl#run_other" />);
    await waitFor(() => expect(screen.queryByText(/待确认保存/)).toBeNull());
    expect((screen.getByLabelText('Pod 目标') as HTMLInputElement).value).toBe('');
  });

  it('renders nothing when the runtime is on a different account or Pod', () => {
    const { container } = render(<RunDeliverableFile runtime={runtime({ webId: 'https://pod.test/bob/profile/card#me' })}
      webId={WEB_ID} podIri={POD} runId={RUN} />);
    expect(container.textContent).toBe('');
  });
});
