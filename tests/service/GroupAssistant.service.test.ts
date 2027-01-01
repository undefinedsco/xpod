import { afterEach, describe, expect, it, vi } from 'vitest';
import { JudgeModelError, type JudgeModels } from '../../src/api/runs/ApprovalJudge';
import type { AnsweredGroupQuestion, GroupQuestions } from '../../src/api/runs/GroupQuestions';
import { GroupAssistant, readAnswer } from '../../src/api/runs/GroupAssistant';

const podIri = 'https://id.example/bob/';
const agent = `${podIri}agents/__secretary__/`;
const wake = { roomId: '!r:example', agent };

/** A homeserver that hands out one wake and remembers what it was told. */
function homeserver({ attempts = 1, wakes = [ wake ], fails = 0, from = 'https://id.example/bob/#me' } = {}) {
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
    return Response.json(operation === 'claim' ? { job: { id: 'job', fencingToken: 'token', attempts }, input: { content: '在吗', senderWebId: from, eventId: '$e', room: '周末爬山', history: [] } } : {});
  });
  return { calls, fetch: fetch as unknown as typeof globalThis.fetch };
}

const open: GroupAssistant[] = [];
afterEach(async () => { await Promise.all(open.splice(0).map(async assistant => assistant.close())); });
function device(server: ReturnType<typeof homeserver>, ask: JudgeModels['ask'], answered: AnsweredGroupQuestion[] = []) {
  const questions = {
    ask: vi.fn<Parameters<GroupQuestions['ask']>, ReturnType<GroupQuestions['ask']>>(async () => undefined),
    answered: async () => ({ answered: [ ...answered ], open: false }),
    told: vi.fn(async (id: string) => { answered.splice(answered.findIndex(question => question.id === id), 1); }),
  };
  const report = vi.fn();
  const assistant = new GroupAssistant({
    login: { podIri, webId: 'https://id.example/bob/#me', readCredential: () => ({ clientId: 'c', clientSecret: 's' }) as never },
    models: { list: async () => [ 'own', 'spare' ], ask }, questions, questionMs: 5, podFetch: async () => undefined, report, fetch: server.fetch, retryMs: [ 1 ],
  });
  open.push(assistant);
  assistant.start();
  return { assistant, report, questions };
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

  const alice = 'https://id.example/alice/profile/card#me';
  it('says that it has to ask, and asks its owner, when only they can answer somebody else', async () => {
    const server = homeserver({ from: alice });
    const { questions } = device(server, async () => '{"reply":"我得先问问 Bob。","askOwner":"周六有空吗？"}');
    await vi.waitFor(() => expect(server.calls.at(-1)).toMatchObject([ 'complete', { body: '我得先问问 Bob。' } ]));
    expect(questions.ask).toHaveBeenCalledWith({ roomId: '!r:example', eventId: '$e', asked: '在吗', prompt: 'alice在“周末爬山”问：周六有空吗？' });
  });

  it('does not say that it asked when the question could not be left', async () => {
    const server = homeserver({ from: alice });
    const { questions } = device(server, async () => '{"reply":"我得先问问 Bob。","askOwner":"周六有空吗？"}');
    questions.ask.mockRejectedValue(new Error('offline'));
    await vi.waitFor(() => expect(server.calls.at(-1)?.[0]).toBe('fail'));
    expect(server.calls.map(([ name ]) => name)).not.toContain('complete');
  });

  it('answers others what it can by itself, without asking anybody', async () => {
    const server = homeserver({ from: alice });
    const { questions } = device(server, async () => '{"reply":"湖边六点关门。","askOwner":null}');
    await vi.waitFor(() => expect(server.calls.at(-1)).toMatchObject([ 'complete', { body: '湖边六点关门。' } ]));
    expect(questions.ask).not.toHaveBeenCalled();
  });

  it('calls people by name to its model, and its owner by what they are', async () => {
    const server = homeserver({ from: alice });
    const ask = vi.fn<Parameters<JudgeModels['ask']>, ReturnType<JudgeModels['ask']>>(async () => '在');
    device(server, ask);
    await vi.waitFor(() => expect(server.calls.at(-1)?.[0]).toBe('complete'));
    expect(JSON.parse(ask.mock.calls[0][1][1].content).asked).toEqual({ from: 'alice', text: '在吗' });
  });

  it('brings the owner\'s answer back to the group once', async () => {
    const server = homeserver({ wakes: [] });
    const ask = vi.fn(async () => '{"reply":"Bob 说周六有空。"}');
    const { questions } = device(server, ask, [ { id: 'q', roomId: '!r:example', eventId: '$e', asked: 'Bob 周六有空吗', prompt: '周六有空吗？', response: '有空' } ]);
    await vi.waitFor(() => expect(questions.told).toHaveBeenCalledWith('q'));
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(server.calls).toEqual([ [ 'say', { ...wake, txnId: 'q', replyTo: '$e', body: 'Bob 说周六有空。' } ] ]);
  });

  it('reads plain words as an answer, and no broken object', () => {
    expect(readAnswer('在')).toEqual({ reply: '在' });
    expect(readAnswer('```json\n{"reply":"好","askOwner":null}\n```')).toEqual({ reply: '好' });
    for (const text of [ '{"reply":', '{"reply":""}', '{"askOwner":"x"}' ]) expect(() => readAnswer(text)).toThrow(JudgeModelError);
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
