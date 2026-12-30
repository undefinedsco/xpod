import { describe, expect, it } from 'bun:test';
import type { AccountApiFailure, AccountData } from '@undefineds.co/xpod-client';
import {
  credentialsFailureError,
  podCreateFailureError,
  resolveAccountSession,
  selectAccountWebId,
  signInFailureError,
} from '../src/lib/account-session';
import { CliCommandError } from '../src/lib/output';
import { memoryAccountSessionStore } from './helpers/memory-account-session-store';

const BASE = 'https://id.example.com/';
const ACCOUNT: AccountData = {
  controls: { account: 'https://id.example.com/.account/', clientCredentials: 'https://id.example.com/.account/cc/' } as AccountData['controls'],
  pods: {},
  webIds: { 'https://id.example.com/alice/profile/card#me': '1', 'https://id.example.com/bob/profile/card#me': '2' },
  clientCredentials: {},
};

function failure(reason: AccountApiFailure['reason'], status?: number, message?: string): AccountApiFailure {
  return { ok: false, reason, ...(status ? { status } : {}), ...(message ? { message } : {}) };
}

describe('error wording', () => {
  it('tells credential, network and server failures apart', () => {
    expect(signInFailureError(failure('forbidden', 403, 'Invalid email/password combination.'), BASE).message)
      .toContain('Invalid email/password combination');
    expect(signInFailureError(failure('network', undefined, 'ECONNREFUSED'), BASE).code).toBe('server_unreachable');
    expect(signInFailureError(failure('server_error', 502), BASE).code).toBe('server_error');
    expect(signInFailureError(failure('forbidden', 403), BASE).message).not.toContain('Cannot reach');
  });

  it('asks for another name when the Pod name is taken and relays the server reason', () => {
    const error = podCreateFailureError(failure('conflict', 409, 'Pod name "alice" is already taken'), BASE, 'alice');
    expect(error.code).toBe('pod_name_taken');
    expect(error.message).toContain('Choose a different name');
    expect(error.message).toContain('Server said: Pod name "alice" is already taken');
  });

  it('relays the server reason for other Pod creation failures', () => {
    const error = podCreateFailureError(failure('bad_request', 400, 'Invalid pod name'), BASE, 'x y');
    expect(error.code).toBe('pod_create_failed');
    expect(error.message).toContain('Invalid pod name');
  });

  it('lists available identities when the WebID is not on the account', () => {
    const webIds = Object.keys(ACCOUNT.webIds);
    const error = credentialsFailureError(failure('bad_request', 400, 'WebID does not belong to this account.'), BASE, 'https://id.example.com/eve/profile/card#me', webIds);
    expect(error.code).toBe('webid_not_owned');
    for (const id of webIds) expect(error.message).toContain(id);
  });

  it('never includes tokens or cookies in messages', () => {
    const error = signInFailureError({ ...failure('forbidden', 403, 'nope') }, BASE);
    expect(/token|cookie|authorization/iu.test(error.message)).toBe(false);
  });
});

describe('selectAccountWebId', () => {
  const webIds = Object.keys(ACCOUNT.webIds);
  it('rejects an explicit WebID that is not on the account', async () => {
    await expect(selectAccountWebId({ accountWebIds: webIds, explicitWebId: 'https://x.example.com/#me', interactive: false }))
      .rejects.toMatchObject({ code: 'webid_not_owned' });
  });
  it('requires --web-id when ambiguous and non-interactive', async () => {
    await expect(selectAccountWebId({ accountWebIds: webIds, interactive: false })).rejects.toMatchObject({ code: 'webid_ambiguous' });
  });
});

describe('resolveAccountSession', () => {
  it('reuses an unexpired cached session without prompting for a password', async () => {
    const store = memoryAccountSessionStore();
    store.save(BASE, { email: 'a@example.com', token: 'cached' });
    const session = await resolveAccountSession({
      baseUrl: BASE,
      interactive: false,
      store,
      getAccountDataImpl: async () => ({ ok: true, value: ACCOUNT }),
      loginImpl: async () => { throw new Error('must not sign in'); },
    });
    expect(session).toMatchObject({ email: 'a@example.com', token: 'cached', reused: true });
  });

  it('falls back to the password prompt (prefilling the email) when the cached session is rejected', async () => {
    const store = memoryAccountSessionStore();
    store.save(BASE, { email: 'a@example.com', token: 'stale' });
    const prompts: string[] = [];
    const session = await resolveAccountSession({
      baseUrl: BASE,
      interactive: true,
      store,
      writeLine: () => {},
      promptTextImpl: async (p) => { prompts.push(p); return ''; },
      promptPasswordImpl: async () => 'pw',
      getAccountDataImpl: async (token) => (token === 'stale' ? failure('unauthorized', 200) : { ok: true, value: ACCOUNT }),
      loginImpl: async () => ({ ok: true, value: 'fresh' }),
    });
    expect(session).toMatchObject({ email: 'a@example.com', token: 'fresh', reused: false });
    expect(prompts[0]).toContain('a@example.com');
    expect(store.load(BASE).token).toBe('fresh');
  });

  it('does not store the password and refuses to prompt when non-interactive', async () => {
    const store = memoryAccountSessionStore();
    await expect(resolveAccountSession({ baseUrl: BASE, interactive: false, store })).rejects.toMatchObject({ code: 'auth_required' });
    await resolveAccountSession({
      baseUrl: BASE, interactive: false, store, email: 'a@example.com', password: 'secret-pw',
      loginImpl: async () => ({ ok: true, value: 'tok' }),
      getAccountDataImpl: async () => ({ ok: true, value: ACCOUNT }),
    });
    expect(JSON.stringify([...store.entries])).not.toContain('secret-pw');
  });

  it('surfaces a network failure instead of claiming bad credentials', async () => {
    const error = await resolveAccountSession({
      baseUrl: BASE, interactive: false, store: memoryAccountSessionStore(), email: 'a@example.com', password: 'pw',
      loginImpl: async () => failure('network', undefined, 'ECONNREFUSED'),
    }).then(() => undefined, (e: unknown) => e as CliCommandError);
    expect(error instanceof CliCommandError).toBe(true);
    expect(error?.code).toBe('server_unreachable');
  });
});
