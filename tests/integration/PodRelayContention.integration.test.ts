import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import Redis from 'ioredis';
import { expect, it, vi } from 'vitest';
import { communitySolidServerCssRunner } from '../../src/runtime/runner/node/CommunitySolidServerCssRunner';
import { UrlAwareRedisLocker } from '../../src/storage/locking/UrlAwareRedisLocker';
import { XpodTestStack } from '../helpers/XpodTestStack';
import { loginWithClientCredentials, setupAccount } from './helpers/solidAccount';

const redisClient = process.env.XPOD_AGENT_DIRECTORY_TEST_REDIS_URL;
it.skipIf(!redisClient)('keeps a queued Pod conditional write ahead of late relay readers', async () => {
  await mkdir('.test-data', { recursive: true });
  const root = await mkdtemp(path.resolve('.test-data/relay-contention-'));
  const stack = new XpodTestStack();
  const namespacePrefix = randomUUID() + ':';
  const observer = new Redis(redisClient!);
  const blocker = new UrlAwareRedisLocker({ redisClient, namespacePrefix });
  const pending: Promise<unknown>[] = [];
  try {
    await stack.start('local', {
      runtimeRoot: root, rdfIndexPath: path.join(root, 'index.sqlite'), transport: 'port', logLevel: 'warn',
      cssRunner: {
        name: 'relay-redis',
        async start(options) {
          const config = JSON.parse(await readFile(options.configPath, 'utf8'));
          const localPath = fileURLToPath(new URL(config.import[0], pathToFileURL(options.configPath)));
          const local = JSON.parse(await readFile(localPath, 'utf8'));
          const locker = local['@graph'].find((item: {overrideInstance?: {'@id': string}}) =>
            item.overrideInstance?.['@id'] === 'urn:solid-server:default:ResourceLocker');
          if (!locker) throw Error('Local ResourceLocker override missing');
          local['@context'].push({ relayPrefix: 'UrlAwareRedisLocker:_options_namespacePrefix' });
          locker.overrideParameters = { '@type': 'UrlAwareRedisLocker', redisClient, relayPrefix: namespacePrefix };
          const copy = path.join(root, 'relay-config.json');
          local.import = local.import.map((entry: string) =>
            new URL(entry, pathToFileURL(localPath)).href);
          await writeFile(copy, JSON.stringify(local));
          config.import[0] = './relay-config.json';
          await writeFile(options.configPath, JSON.stringify(config));
          return communitySolidServerCssRunner.start(options);
        },
      },
    });
    const account = await setupAccount(stack.baseUrl, 'relay');
    if (!account) throw Error('Missing test account');
    const session = await loginWithClientCredentials(account);
    const url = (name: string) => new URL('relay/' + name + '.bin', account.podUrl).href;
    const put = async (name: string, body: string, etag?: string) => {
      const response = await session.fetch(url(name), { signal: AbortSignal.timeout(5000),
        method: 'PUT', body, headers: { 'content-type': 'application/octet-stream', ...(etag ? { 'if-match': etag } : {}) },
      });
      await response.arrayBuffer();
      return response.status;
    };
    const get = async (name: string) => {
      const response = await session.fetch(url(name), { signal: AbortSignal.timeout(5000), headers: { accept: 'application/octet-stream' } });
      const body = await response.text();
      expect(response.status).toBe(200);
      return { body, etag: response.headers.get('etag') };
    };
    expect(await put('missing', 'must not create', '"missing"')).toBe(412);
    expect(await put('election', 'vacant')).toBe(201);
    expect(await put('heartbeat', 'alive')).toBe(201);
    const initial = await get('election');
    expect(initial.etag).toMatch(/^".+"$/);
    const key = namespacePrefix + '__XPOD_OWNER_LOCK__rw:' + url('election');
    const hint = '__XPOD_WRITE_WAIT__:{' + key + '}';
    let write!: Promise<number>;
    let late!: ReturnType<typeof get>;
    let readDuringDrain!: ReturnType<typeof get>;
    await blocker.withReadLock({ path: url('election') }, async () => {
      write = put('election', 'claimed', initial.etag!);
      pending.push(write);
      await vi.waitFor(async () => expect(await observer.exists(hint)).toBe(1), { timeout: 3000, interval: 20 });
      expect(await observer.pttl(key)).toBe(-1);
      let completed = false;
      late = get('heartbeat');
      readDuringDrain = get('election').finally(() => { completed = true; });
      pending.push(late, readDuringDrain);
      expect((await late).body).toBe('alive');
      expect(await put('heartbeat', 'changed')).toBe(205);
      expect(completed).toBe(false);
    });
    expect(await write).toBe(205);
    expect((await readDuringDrain).body).toBe('claimed');
    expect(await put('election', 'stale', initial.etag!)).toBe(412);
    const final = await get('election');
    expect(final.body).toBe('claimed');
    expect(final.etag).not.toBe(initial.etag);
    expect(final.etag).toMatch(/^".+"$/);

    // A pending creation needs the root exclusively. A later overwrite
    // must not enter during a slow read just because one second elapsed.
    const rootPath = new URL('/', account.podUrl).href;
    const rootHint = '__XPOD_WRITE_WAIT__:{' + namespacePrefix + '__XPOD_OWNER_LOCK__rw:' + rootPath + '}';
    let creation!: Promise<number>;
    let overwrite!: Promise<number>;
    await blocker.withReadLock({ path: rootPath }, async () => {
      creation = put('slow-intake', 'queued');
      pending.push(creation);
      await vi.waitFor(async () => expect(await observer.exists(rootHint)).toBe(1), { timeout: 2500, interval: 20 });
      let completed = false;
      overwrite = put('heartbeat', 'changed').finally(() => { completed = true; });
      pending.push(overwrite);
      await delay(1600);
      expect(completed).toBe(false);
    });
    expect(await creation).toBe(201);
    expect(await overwrite).toBe(205);

    // Competing publishers share the same original version. Late heartbeat
    // reads must drain, and a lost election must not overwrite the winner.
    const candidates = ['mini', 'macbook'];
    const contenders = candidates.map(device => put('election', device, final.etag!));
    pending.push(...contenders);
    const readers = Array.from({ length: 7 }, async (_, index) => {
      await delay(index * 20);
      return (await get('heartbeat')).body;
    });
    pending.push(...readers);
    const statuses = await Promise.all(contenders);
    expect([...statuses].sort()).toEqual([205, 412]);
    expect(await Promise.all(readers)).toEqual(Array(7).fill('changed'));
    const winner = await get('election');
    expect(winner.body).toBe(candidates[statuses.indexOf(205)]);
    expect(winner.etag).not.toBe(final.etag);
    await vi.waitFor(async () => expect(await observer.exists(key, hint)).toBe(0));

    // Each round consumes the job accepted during the preceding race.
    // These are logical contenders sharing a single authenticated Pod.
    const devices = ['mini', 'macbook', 'third'];
    for (const device of devices) expect(await put(device, 'ready')).toBe(201);
    expect(await put('run-0', 'queued')).toBe(201);
    for (let round = 0; round < 12; round++) {
      const job = 'run-' + round;
      const next = 'run-' + (round + 1);
      const queued = await get(job);
      expect(queued.body).toBe('queued');
      expect(queued.etag).toBeTruthy();
      const claims = devices.map(device => put(job, device, queued.etag!));
      const beats = devices.map(device => put(device, String(round)));
      const intake = put(next, 'queued');
      pending.push(...claims, ...beats, intake);
      const [results, updates, accepted] = await Promise.all([
        Promise.all(claims), Promise.all(beats), intake,
      ]);
      expect([...results].sort()).toEqual([205, 412, 412]);
      expect(updates).toEqual([205, 205, 205]);
      expect(accepted).toBe(201);
      expect((await get(job)).body).toBe(devices[results.indexOf(205)]);
      for (const device of devices) expect((await get(device)).body).toBe(String(round));
    }
    expect((await get('run-12')).body).toBe('queued');
  } finally {
    await Promise.allSettled(pending);
    await blocker.finalize();
    observer.disconnect();
    await stack.stop();
    await rm(root, { recursive: true, force: true });
  }
}, 90000);
