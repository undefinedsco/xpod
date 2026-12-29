import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { executeTaskDispatchCommand, executeTaskObserveCommand } from '../../packages/xpod-cli/src/commands/task';
import { saveCredentials } from '../../packages/xpod-client/src/credentials-store';
import { XpodTestStack } from '../helpers/XpodTestStack';
import { loginWithClientCredentials, setupAccount } from './helpers/solidAccount';

it('only admits one offer for a work key across retries, devices and concurrent owner clients', async () => {
  const parent = path.resolve('.test-data/owner-offer');
  await mkdir(parent, { recursive: true });
  const root = await realpath(await mkdtemp(path.join(parent, 'offers-')));
  const stack = new XpodTestStack();
  try {
    await stack.start('local', { runtimeRoot: path.join(root, 'pod'), transport: 'port', apiOpen: false, logLevel: 'warn' });
    const owner = await setupAccount(stack.baseUrl, 'offer-claim');
    if (!owner) throw new Error('Test owner could not be provisioned');
    const session = await loginWithClientCredentials(owner);
    vi.stubEnv('SOLID_HOME', path.join(root, 'solid'));
    saveCredentials({
      url: stack.baseUrl, webId: owner.webId, podUrl: owner.podUrl, authType: 'client_credentials',
      secrets: { clientId: owner.clientId, clientSecret: owner.clientSecret },
    });
    const submit = (workKey: string, device: string) => executeTaskDispatchCommand({
      workKey, executionDeviceId: device, instruction: 'Summarize the fixture', runner: 'acp:codex',
      workspace: new URL('workspaces/fixture/', owner.podUrl).href,
    }, { url: stack.baseUrl, podUrl: owner.podUrl, env: {} });
    const observe = (key: string) => executeTaskObserveCommand(key, {
      url: stack.baseUrl, podUrl: owner.podUrl, env: {},
    });
    const offers = async () => {
      const result = await session.fetch(new URL('.data/task/-/sparql', owner.podUrl), {
        method: 'POST', headers: { 'Content-Type': 'application/sparql-query', Accept: 'application/sparql-results+json' },
        body: `PREFIX u: <https://undefineds.co/ns#>
          SELECT ?offer ?key ?device WHERE {
            ?offer a u:Task ; u:metadata ?metadata .
            ?metadata u:workKey ?key ; u:executionDeviceId ?device .
          } ORDER BY ?key`,
      });
      expect(result.ok).toBe(true);
      const data = await result.json() as {
        results: { bindings: Array<Record<'key' | 'offer' | 'device', { value: string }>> };
      };
      return data.results.bindings.map(row => ({ key: row.key.value, iri: row.offer.value, device: row.device.value }));
    };

    const first = await submit('one', 'first');
    await expect(observe('absent')).rejects.toMatchObject({ code: 'task_observe_not_found' });
    expect(first).toMatchObject({ workKey: 'one', submitted: true, offerIri: expect.any(String) });
    const original = { key: 'one', iri: first.offerIri, device: 'first' };
    expect(await offers()).toEqual([ original ]);
    for (const device of [ 'first', 'changed' ]) {
      await expect(submit('one', device)).rejects.toMatchObject({
        code: 'task_dispatch_conflict', data: { workKey: 'one', offerIri: first.offerIri },
      });
    }
    const raced = await Promise.allSettled([ 'second', 'third', 'fourth' ].map(dev => submit('two', dev)));
    expect(raced.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const stored = await offers();
    expect(stored).toEqual([ original, { key: 'two', iri: expect.any(String), device: expect.any(String) } ]);
    for (const { key, iri, device } of stored) {
      expect(await observe(key)).toMatchObject({
        state: 'offer_recorded', workKey: key, offer: { iri, deviceId: device },
      });
    }
    expect(await offers()).toEqual(stored);
    for (const result of raced) {
      if (result.status === 'fulfilled') {
        expect(result.value).toEqual({ submitted: true, workKey: 'two', offerIri: stored[1].iri });
      } else {
        expect(result.reason).toMatchObject({ code: 'task_dispatch_conflict' });
      }
    }
  } finally {
    vi.unstubAllEnvs();
    await stack.stop();
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);
