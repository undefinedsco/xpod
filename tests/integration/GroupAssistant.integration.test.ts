import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { grantMatrixRoomContainerAccess } from '../../src/api/matrix/MatrixRoomAccess';
import { matrixUserIdForWebId } from '../../src/api/matrix/MatrixIdentity';
import { deriveRoomStorageBinding } from '../../src/api/matrix/MatrixRoomDirectory';
import type { JudgeMessage } from '../../src/api/runs/ApprovalJudge';
import { GroupAssistant } from '../../src/api/runs/GroupAssistant';
import { XpodTestStack } from '../helpers/XpodTestStack';
import { loginWithClientCredentials, setupAccount, type AccountSetup } from './helpers/solidAccount';

/**
 * Two real accounts on one server with access control: an assistant comes along
 * through an invite link, is woken at its owner's device and answers there.
 * Only the model is a stand-in.
 */
let root: string;
let stack: XpodTestStack;
let alice: AccountSetup;
let bob: AccountSetup;

async function call<T = Record<string, any>>(who: AccountSetup, route: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch(new URL(route, stack.baseUrl), {
    method, ...(body !== undefined && { body: JSON.stringify(body) }),
    headers: {
      Authorization: `Bearer sk-${Buffer.from(`${who.clientId}:${who.clientSecret}`).toString('base64')}`,
      'Content-Type': 'application/json', 'X-Xpod-Pod-Url': who.podUrl,
    },
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${route.split('?')[0]} ${response.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text) as T;
}

beforeAll(async () => {
  const directory = path.resolve('.test-data/group-assistant');
  await mkdir(directory, { recursive: true });
  root = await mkdtemp(path.join(directory, 'run-'));
  stack = new XpodTestStack();
  await stack.start('local', { runtimeRoot: path.join(root, 'pod'), transport: 'port', open: false, apiOpen: false, authMode: 'acp', logLevel: 'warn' });
  alice = (await setupAccount(stack.baseUrl, 'ga-alice'))!;
  bob = (await setupAccount(stack.baseUrl, 'ga-bob'))!;
}, 180_000);

afterAll(async () => {
  await stack?.stop();
  await rm(root, { recursive: true, force: true });
}, 60_000);

it('brings an assistant through a link and answers its owner in the group', async () => {
  const { room_id: roomId } = await call(alice, '/_matrix/client/v3/createRoom', 'POST', { name: '周末爬山' });
  const room = encodeURIComponent(roomId);
  // Alice opens the room to Bob herself, as her own client does.
  const { roomContainer } = deriveRoomStorageBinding(alice.podUrl, roomId);
  expect(await grantMatrixRoomContainerAccess({ roomId, storage: alice.podUrl, roomContainer, ownerWebId: alice.webId, redeemerWebId: bob.webId,
    authFetch: (await loginWithClientCredentials(alice)).fetch })).toMatchObject({ granted: true });
  const { user_id: aliceId } = await call(alice, '/_matrix/client/v3/account/whoami');
  await call(alice, `/_matrix/client/v3/rooms/${room}/invite`, 'POST',
    { user_id: matrixUserIdForWebId(bob.webId, aliceId.split(':').slice(1).join(':')), targetWebID: bob.webId });
  const invite = await call(alice, `/api/matrix/rooms/${room}/invites`, 'POST', { allowSuperAgentJoin: true });
  const assistant = new URL('agents/__secretary__/', bob.podUrl).href;
  const joined = await call(bob, `/api/matrix/invites/${encodeURIComponent(invite.token)}/redeem`, 'POST',
    { bringSuperAgent: { kind: 'superagent', agentUri: assistant, displayName: 'LinX' } });
  expect(joined).toMatchObject({ status: 'joined', superAgent: { agentUri: assistant, status: 'joined' } });

  const say = (who: AccountSetup, id: string, body: string, content: Record<string, unknown> = {}) =>
    call(who, `/_matrix/client/v3/rooms/${room}/send/m.room.message/${id}`, 'PUT', { msgtype: 'm.text', body, ...content });
  const naming = { 'co.undefineds.mentions': [ assistant ] };

  await say(alice, 'a1', '@Bob 的 LinX 你好', naming);
  expect(await call(bob, '/v1/agent-wakes/next')).toEqual({ wakes: [] });

  const ask = vi.fn(async (_model: string, messages: readonly JudgeMessage[]) => {
    const { asked } = JSON.parse(messages[1].content) as { asked: { text: string } };
    return asked.text.includes('周日') ? '周日有雨' : '周六晴';
  });
  const report = vi.fn();
  const device = new GroupAssistant({
    login: { webId: bob.webId, podIri: bob.podUrl, readCredential: () => ({ clientId: bob.clientId, clientSecret: bob.clientSecret }) as never },
    models: { list: async () => [ 'own' ], ask }, podFetch: async () => (await loginWithClientCredentials(bob)).fetch, report,
  });
  const inGroup = async (body: string) => vi.waitFor(async () => {
    const seen = await call(alice, `/_matrix/client/v3/rooms/${room}/messages?dir=b&limit=50`);
    expect(seen.chunk.map((event: any) => event.content.body)).toContain(body);
  }, { timeout: 15_000, interval: 300 });
  device.start();
  try {
    await say(bob, 'b1', '@LinX 周六天气怎么样', naming);
    await inGroup('周六晴');
    await say(bob, 'b2', '那周日呢');
    await inGroup('周日有雨');
    await say(alice, 'a2', '那就周六去');
    await say(bob, 'b3', '好');
    await say(alice, 'a3', '@Bob 的 LinX 帮我看看 Bob 的日程', naming);
    expect(await call(bob, '/v1/agent-wakes/next?wait=2')).toEqual({ wakes: [] });
  } finally {
    await device.close();
  }
  expect(ask).toHaveBeenCalledTimes(2);
  expect(JSON.parse(ask.mock.calls[1][1][1].content)).toEqual({
    conversation: [
      { from: 'member 1', text: '@Bob 的 LinX 你好' }, { from: 'owner', text: '@LinX 周六天气怎么样' },
      { from: 'you', text: '周六晴' }, { from: 'owner', text: '那周日呢' },
    ],
    asked: { from: 'owner', text: '那周日呢' },
  });
  expect(report).not.toHaveBeenCalled();
}, 120_000);
