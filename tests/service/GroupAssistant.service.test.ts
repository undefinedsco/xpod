import { afterEach, describe, expect, it, vi } from 'vitest';
import { JudgeModelError, type JudgeModels } from '../../src/api/runs/ApprovalJudge';
import { GroupAssistant } from '../../src/api/runs/GroupAssistant';

const podIri = 'https://id.example/bob/';
const agent = `${podIri}agents/__secretary__/`;
const wake = { roomId: '!r:example', agent };

/** A homeserver that hands out one wake and remembers what it was told. */
function homeserver({ attempts = 1, wakes = [ wake ], fails = 0 } = {}) {
  const calls: Array<[ string, any ]> = [];
  let offered = false;
  let failing = fails;
  const fetch = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = new URL(String(input));
    const operation = url.pathname.split('/').at(-1)!;
    if (failing > 0) { failing -= 1; return new Response('', { status: 503 }); }
    if (operation === 'next') {
      if (offered) await new Promise(resolve => { setTimeout(resolve, 20); init?.signal?.addEventListener('abort', resolve); });
      const body = { wakes: offered ? [] : wakes };
      offered = true;
      return Response.json(body);
    }
    calls.push([ operation, JSON.parse(String(init?.body)) ]);
    return Response.json(operation === 'claim' ? { job: { id: 'job', fencingToken: 'token', attempts }, input: { content: '在吗', senderWebId: 'https://id.example/bob/#me', history: [] } } : {});
  });
  return { calls, fetch: fetch as unknown as typeof globalThis.fetch };
}

const open: GroupAssistant[] = [];
afterEach(async () => { await Promise.all(open.splice(0).map(async assistant => assistant.close())); });
function device(server: ReturnType<typeof homeserver>, ask: JudgeModels['ask'], models = [ 'own', 'spare' ]) {
  const report = vi.fn();
  const assistant = new GroupAssistant({
    login: { podIri, webId: 'https://id.example/bob/#me', readCredential: () => ({ clientId: 'c', clientSecret: 's' }) as never },
    models: { list: async () => models, ask }, podFetch: async () => undefined, report, fetch: server.fetch, retryMs: [ 1 ],
  });
  open.push(assistant);
  assistant.start();
  return { assistant, report };
}

describe('the assistant in a group', () => {
  it('answers as soon as it is told that it was spoken to', async () => {
    const server = homeserver();
    device(server, async () => ' 在 ');
    await vi.waitFor(() => expect(server.calls.at(-1)).toEqual([ 'complete', { ...wake, runtimeId: 'xpod-worker', id: 'job', fencingToken: 'token', body: '在' } ]));
  });

  it('asks the owner\'s next model when one does not answer', async () => {
    const server = homeserver();
    device(server, async model => { if (model === 'own') throw new JudgeModelError('quota'); return '在'; });
    await vi.waitFor(() => expect(server.calls.at(-1)).toMatchObject([ 'complete', { body: '在' } ]));
  });

  it('gives the message back while it may be tried again, and says so in the group when it may not', async () => {
    const ask = async () => { throw new JudgeModelError('quota'); };
    const first = homeserver({ attempts: 1 });
    device(first, ask);
    await vi.waitFor(() => expect(first.calls.at(-1)).toMatchObject([ 'fail', { error: 'quota', retry: true } ]));
    const last = homeserver({ attempts: 3 });
    device(last, ask);
    await vi.waitFor(() => expect(last.calls.at(-1)).toMatchObject([ 'complete', { body: '我这会儿回答不了，请过一会儿再叫我。' } ]));
  });

  it('answers for no other assistant', async () => {
    const server = homeserver({ wakes: [ { roomId: '!r:example', agent: 'https://id.example/alice/agents/__secretary__/' } ] });
    device(server, async () => '在');
    await vi.waitFor(() => expect(vi.mocked(server.fetch).mock.calls.length).toBeGreaterThan(2));
    expect(server.calls).toEqual([]);
  });

  it('comes back by itself after the homeserver was away, and says so once', async () => {
    const server = homeserver({ fails: 3 });
    const { report } = device(server, async () => '在');
    await vi.waitFor(() => expect(server.calls.at(-1)?.[0]).toBe('complete'));
    expect(report.mock.calls.flat()).toEqual([ 'Your groups cannot be reached; trying again.', 'Listening to your groups again.' ]);
  });

  it('stops at once', async () => {
    const { assistant } = device(homeserver(), async () => '在');
    await assistant.close();
  });
});
