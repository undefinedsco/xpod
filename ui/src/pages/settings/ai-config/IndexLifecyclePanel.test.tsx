import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { AiConfigRebuildJob } from '../../../api/ai-config';

const runtime = vi.hoisted(() => {
  const webId = 'https://id.example/alice/profile/card#me';
  return {
    fetch: vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>(),
    webId,
    currentPod: { podUrl: 'https://id.example/alice/', webId, database: {} },
  };
});
vi.mock('../../../solid/useXpodSolidRuntime', () => ({ useXpodSolidRuntime: () => runtime }));
vi.mock('../../../extensions/XpodAiConnectionsPodStore', () => ({
  createXpodAiConnectionsPodStore: () => ({ listModels: async () => [] }),
}));
vi.mock('./BackgroundPodAccess', () => ({ BackgroundPodAccess: () => null }));

import { AiConfigProvider } from './AiConfigContext';
import { IndexLifecyclePanel } from './IndexLifecyclePanel';

afterEach(cleanup);

it('shows the queued vector rebuild reason and retry time on the next status read', async () => {
  const job: AiConfigRebuildJob = {
    id: 'vector-job', target: 'vector', status: 'queued', createdAt: '2026-11-25T00:00:00.000Z',
  };
  const retryAt = '2026-11-25T00:01:00.000Z';
  const submitted = vi.fn();
  runtime.fetch.mockImplementation(async (input, options) => {
    const pathname = new URL(String(input), window.location.origin).pathname;
    if (pathname === '/api/ai/config/rebuild' && options?.method === 'POST') {
      submitted(options.body);
      return Response.json({ job });
    }
    if (pathname === '/api/ai/config' && options?.method === 'GET') {
      const recent = submitted.mock.calls.length ? [{ ...job, error: 'embedding_connection_unavailable', retryAt }] : [];
      return Response.json({
        config: { models: {}, lifecycle: {
          automaticIndexing: true, refreshAfterSourceUpdate: true, removeAfterSourceDeletion: true,
        } },
        capabilities: { rebuildSupported: true, rebuildTargets: ['vector'] },
        lifecycle: { pending: recent.length, recent },
      });
    }
    return Response.json({ data: [] });
  });

  render(<AiConfigProvider><IndexLifecyclePanel /></AiConfigProvider>);
  fireEvent.click(await screen.findByRole('button', { name: 'Rebuild VECTOR' }));
  expect(await screen.findByText('VECTOR · queued')).toBeTruthy();
  expect(screen.queryByText(/Waiting for an eligible embedding connection/u)).toBeNull();
  const reason = await screen.findByText(/Waiting for an eligible embedding connection/u, {}, { timeout: 4_000 });
  expect(reason.textContent).toContain(`Next check at ${new Date(retryAt).toLocaleString()}.`);
  expect(submitted.mock.calls).toEqual([[JSON.stringify({ target: 'vector' })]]);
});
