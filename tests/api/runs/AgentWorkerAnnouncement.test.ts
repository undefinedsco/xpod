import { Parser } from 'n3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AgentWorkerAnnouncement } from '../../../src/api/runs/AgentWorkerAnnouncement';

const target = { workspace: 'https://pod.example/alice/workspaces/app/', runner: 'acp:claude' };

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

function setup() {
  const podFetch = vi.fn(async (_url: string, _init: RequestInit) => new Response(null, { status: 205 }));
  const announcement = new AgentWorkerAnnouncement({
    podIri: 'https://pod.example/alice/', deviceId: 'worker-1', podFetch: async () => podFetch as unknown as typeof fetch,
  });
  return { announcement, podFetch };
}

it('writes again only for a change or before the announcement looks outdated', async () => {
  const { announcement, podFetch } = setup();
  await announcement.publish([ target ]);
  await announcement.publish([ target ]);
  expect(podFetch).toHaveBeenCalledTimes(1);
  expect(podFetch.mock.calls[0][0]).toBe('https://pod.example/alice/.data/worker/worker-1.ttl');

  await announcement.publish([ target, { ...target, runner: 'acp:codex', model: 'm"1' } ]);
  expect(podFetch).toHaveBeenCalledTimes(2);
  const quads = new Parser().parse(podFetch.mock.calls[1][1].body as string);
  expect(quads.filter(({ predicate }) => predicate.value.endsWith('#runner')).map(({ object }) => object.value)).toEqual([ 'acp:claude', 'acp:codex' ]);
  expect(quads.find(({ predicate }) => predicate.value.endsWith('#model'))?.object.value).toBe('m"1');

  vi.advanceTimersByTime(5 * 60_000);
  await announcement.publish([ target, { ...target, runner: 'acp:codex', model: 'm"1' } ]);
  expect(podFetch).toHaveBeenCalledTimes(3);
});

it('replaces the document with an empty one when nothing is approved, and retries a refused write', async () => {
  const { announcement, podFetch } = setup();
  podFetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await expect(announcement.publish([])).rejects.toThrow('HTTP 503');
  await announcement.publish([]);
  expect(podFetch).toHaveBeenCalledTimes(2);
  expect(podFetch.mock.calls[1][1].body).toBe('');
});
