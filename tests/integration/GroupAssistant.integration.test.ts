import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { grantMatrixRoomContainerAccess } from '../../src/api/matrix/MatrixRoomAccess';
import { matrixUserIdForWebId } from '../../src/api/matrix/MatrixIdentity';
import { deriveRoomStorageBinding } from '../../src/api/matrix/MatrixRoomDirectory';
import { XpodTestStack } from '../helpers/XpodTestStack';
import { loginWithClientCredentials, setupAccount, type AccountSetup } from './helpers/solidAccount';

/**
 * Two real accounts on one server with access control: an assistant comes along
 * through an invite link and is woken at its owner's device. The device is this
 * test; its model is not under test here.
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

  const waiting = call(bob, '/v1/agent-wakes/next?wait=25');
  const asked = Date.now();
  await say(bob, 'b1', '@LinX 周六天气怎么样', naming);
  expect(await waiting).toEqual({ wakes: [ { roomId, agent: assistant } ] });
  expect(Date.now() - asked).toBeLessThan(10_000);

  const request = { roomId, agent: assistant, runtimeId: 'mini' };
  const { job, input } = await call(bob, '/v1/agent-wakes/claim', 'POST', request);
  expect(input).toMatchObject({ content: '@LinX 周六天气怎么样', workspace: bob.podUrl });
  await call(bob, '/v1/agent-wakes/complete', 'POST', { ...request, id: job.id, fencingToken: job.fencingToken, body: '周六晴' });
  const seen = await call(alice, `/_matrix/client/v3/rooms/${room}/messages?dir=b&limit=50`);
  expect(seen.chunk.map((event: any) => event.content.body)).toContain('周六晴');

  await say(bob, 'b2', '那周日呢');
  expect(await call(bob, '/v1/agent-wakes/next')).toEqual({ wakes: [ { roomId, agent: assistant } ] });
  expect(await call(alice, '/v1/agent-wakes/next')).toEqual({ wakes: [] });
}, 120_000);
