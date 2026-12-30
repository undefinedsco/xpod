import { Parser } from 'n3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  AgentWorkerAnnouncement,
  resolveDefaultDeviceLabel,
  type AgentWorkerAnnouncementOptions,
} from '../../../src/api/runs/AgentWorkerAnnouncement';

const target = { workspace: 'https://pod.example/alice/workspaces/app/', runner: 'acp:claude' };

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

function setup(deviceLabel?: string) {
  const podFetch = vi.fn(async (_url: string, _init: RequestInit) => new Response(null, { status: 205 }));
  const options: AgentWorkerAnnouncementOptions = {
    podIri: 'https://pod.example/alice/',
    deviceId: 'worker-1',
    deviceLabel,
    podFetch: async () => podFetch as unknown as typeof fetch,
  };
  const announcement = new AgentWorkerAnnouncement(options);
  return { announcement, options, podFetch };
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

it('formats JSON error bodies with name and message', async () => {
  const { announcement, podFetch } = setup();
  podFetch.mockResolvedValueOnce(new Response(
    JSON.stringify({
      name: 'InternalServerError',
      message: 'Failed to persist   container\nmetadata',
      statusCode: 500,
    }),
    { status: 500, headers: { 'Content-Type': 'application/json' } },
  ));
  await expect(announcement.publish([ target ])).rejects.toThrow(
    'The Pod answered HTTP 500: InternalServerError: Failed to persist container metadata',
  );
});

it('flattens and truncates plain text error bodies to 512 characters', async () => {
  const { announcement, podFetch } = setup();
  const body = `  bad   gateway\n${'x'.repeat(700)}  `;
  podFetch.mockResolvedValueOnce(new Response(body, { status: 502, headers: { 'Content-Type': 'text/plain' } }));
  let message = '';
  try {
    await announcement.publish([ target ]);
  } catch (error) {
    message = (error as Error).message;
  }
  const prefix = 'The Pod answered HTTP 502: ';
  expect(message.startsWith(`${prefix}bad gateway `)).toBe(true);
  expect(message.slice(prefix.length).length).toBeLessThanOrEqual(512);
});

it('falls back cleanly on body read failures and still cancels ok response bodies', async () => {
  const { announcement, podFetch } = setup();
  const failingStream = new ReadableStream({
    start(controller) {
      controller.error(new Error('stream aborted'));
    },
  });
  podFetch.mockResolvedValueOnce(new Response(failingStream, { status: 500 }));
  await expect(announcement.publish([ target ])).rejects.toThrow(/^The Pod answered HTTP 500$/);

  const cancel = vi.fn(async () => undefined);
  podFetch.mockResolvedValueOnce({
    ok: true,
    status: 205,
    body: { cancel },
  } as unknown as Response);
  await announcement.publish([ target ]);
  expect(cancel).toHaveBeenCalledTimes(1);
});

it('emits dcterms:title when deviceLabel is set, omits when blank/absent, and republishes when label changes', async () => {
  const DCTERMS_TITLE = 'http://purl.org/dc/terms/title';
  const blank = setup('   \n\t  ');
  await blank.announcement.publish([ target ]);
  const blankQuads = new Parser().parse(blank.podFetch.mock.calls[0][1].body as string);
  expect(blankQuads.filter(({ predicate }) => predicate.value === DCTERMS_TITLE)).toEqual([]);

  const labeled = setup('  GBB’s\nMac mini  ');
  await labeled.announcement.publish([ target, { ...target, runner: 'acp:codex' } ]);
  expect(labeled.podFetch).toHaveBeenCalledTimes(1);
  const labeledQuads = new Parser().parse(labeled.podFetch.mock.calls[0][1].body as string);
  expect(labeledQuads.filter(({ predicate }) => predicate.value === DCTERMS_TITLE).map(({ object }) => object.value)).toEqual([
    'GBB’s Mac mini',
    'GBB’s Mac mini',
  ]);

  // Same label and targets do not trigger another PUT.
  await labeled.announcement.publish([ target, { ...target, runner: 'acp:codex' } ]);
  expect(labeled.podFetch).toHaveBeenCalledTimes(1);

  // Changing only deviceLabel triggers a re-publish with the new title.
  labeled.options.deviceLabel = 'Studio Mini';
  await labeled.announcement.publish([ target, { ...target, runner: 'acp:codex' } ]);
  expect(labeled.podFetch).toHaveBeenCalledTimes(2);
  const updatedQuads = new Parser().parse(labeled.podFetch.mock.calls[1][1].body as string);
  expect(updatedQuads.filter(({ predicate }) => predicate.value === DCTERMS_TITLE).map(({ object }) => object.value)).toEqual([
    'Studio Mini',
    'Studio Mini',
  ]);
});

it('resolves default device label via scutil on macOS and falls back safely to stripped hostname', () => {
  const darwinOk = resolveDefaultDeviceLabel({
    platform: 'darwin',
    execFile: (file, args, opts) => {
      expect(file).toBe('scutil');
      expect(args).toEqual([ '--get', 'ComputerName' ]);
      expect(opts.timeout).toBe(1_500);
      return '  GBB’s Mac mini\n';
    },
    hostname: () => 'fallback-host.local',
  });
  expect(darwinOk).toBe('GBB’s Mac mini');

  const darwinTimeout = resolveDefaultDeviceLabel({
    platform: 'darwin',
    execFile: () => {
      throw new Error('ETIMEDOUT');
    },
    hostname: () => 'Mac-mini.local',
  });
  expect(darwinTimeout).toBe('Mac-mini');

  const linux = resolveDefaultDeviceLabel({
    platform: 'linux',
    execFile: () => {
      throw new Error('scutil must not be called on linux');
    },
    hostname: () => 'dev-box.local',
  });
  expect(linux).toBe('dev-box');

  const empty = resolveDefaultDeviceLabel({
    platform: 'linux',
    hostname: () => '  .local  ',
  });
  expect(empty).toBeUndefined();
});
