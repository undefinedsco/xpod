import { describe, expect, it } from 'bun:test';
import {
  createAccountClientCredentials,
  createAccountPod,
  getAccountDataResult,
  loginAccount,
} from '../src/css-account';

const BASE = 'https://id.example.com/';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function fetchReturning(response: () => Response): typeof fetch {
  return (async () => response()) as unknown as typeof fetch;
}

describe('loginAccount', () => {
  it('returns the account token on success', async () => {
    const result = await loginAccount('a@example.com', 'pw', BASE, fetchReturning(() => json({ authorization: 'tok' })));
    expect(result).toEqual({ ok: true, value: 'tok' });
  });

  it('reports rejected credentials as forbidden with the server message', async () => {
    const result = await loginAccount('a@example.com', 'bad', BASE, fetchReturning(() =>
      json({ name: 'ForbiddenHttpError', message: 'Invalid email/password combination.', statusCode: 403, errorCode: 'H403' }, 403)));
    expect(result).toMatchObject({ ok: false, reason: 'forbidden', status: 403, message: 'Invalid email/password combination.', errorCode: 'H403' });
  });

  it('reports server errors separately from credential errors', async () => {
    const result = await loginAccount('a@example.com', 'pw', BASE, fetchReturning(() => new Response('<html>oops</html>', { status: 500 })));
    expect(result).toMatchObject({ ok: false, reason: 'server_error', status: 500 });
    // Non-JSON bodies are not echoed.
    expect((result as { message?: string }).message).toBeUndefined();
  });

  it('reports a thrown fetch as a network failure with the cause code', async () => {
    const result = await loginAccount('a@example.com', 'pw', BASE, (async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    }) as unknown as typeof fetch);
    expect(result).toMatchObject({ ok: false, reason: 'network' });
    expect((result as { message?: string }).message).toContain('ECONNREFUSED');
  });

  it('reports a 200 without a token as an invalid response', async () => {
    const result = await loginAccount('a@example.com', 'pw', BASE, fetchReturning(() => json({})));
    expect(result).toMatchObject({ ok: false, reason: 'invalid_response' });
  });

  it('never puts the password or token into failure messages', async () => {
    const result = await loginAccount('a@example.com', 'hunter2-secret', BASE, fetchReturning(() => json({ message: 'nope' }, 403)));
    expect(JSON.stringify(result)).not.toContain('hunter2-secret');
  });
});

describe('createAccountPod', () => {
  it('classifies 409 as conflict', async () => {
    const result = await createAccountPod('t', `${BASE}.account/pod/`, 'alice', fetchReturning(() =>
      json({ message: 'Pod name "alice" is already taken.' }, 409)));
    expect(result).toMatchObject({ ok: false, reason: 'conflict', status: 409 });
  });

  it('classifies a 400 saying the resource already exists as conflict', async () => {
    const result = await createAccountPod('t', `${BASE}.account/pod/`, 'alice', fetchReturning(() =>
      json({ message: 'Pod creation failed: There already is a resource at https://pods.example.com/alice/' }, 400)));
    expect(result).toMatchObject({ ok: false, reason: 'conflict', status: 400 });
  });

  it('returns pod URL and WebID on success', async () => {
    const result = await createAccountPod('t', `${BASE}.account/pod/`, 'alice', fetchReturning(() =>
      json({ pod: 'https://pods.example.com/alice/', webId: 'https://id.example.com/alice/profile/card#me' })));
    expect(result).toEqual({ ok: true, value: { podUrl: 'https://pods.example.com/alice/', webId: 'https://id.example.com/alice/profile/card#me' } });
  });
});

describe('createAccountClientCredentials', () => {
  it('passes the server explanation through on 400', async () => {
    const result = await createAccountClientCredentials('t', `${BASE}.account/cc/`, 'https://x.example.com/#me', 'cli', fetchReturning(() =>
      json({ message: 'WebID does not belong to this account.' }, 400)));
    expect(result).toMatchObject({ ok: false, reason: 'bad_request', message: 'WebID does not belong to this account.' });
  });
});

describe('getAccountDataResult', () => {
  it('treats a 200 without account controls as an unauthorized session', async () => {
    const result = await getAccountDataResult('stale', BASE, fetchReturning(() => json({ controls: {} })));
    expect(result).toMatchObject({ ok: false, reason: 'unauthorized' });
  });
});
