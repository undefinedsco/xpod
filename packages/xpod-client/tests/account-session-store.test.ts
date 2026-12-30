import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync, readFileSync, rmSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { ACCOUNT_SESSION_TTL_MS, createAccountSessionStore, getAccountSessionPath } from '../src/account-session-store';

const root = join(process.cwd(), '.test-data', 'xpod-client-account-session');
const BASE = 'https://id.example.com/';
let previousHome: string | undefined;

beforeAll(() => {
  previousHome = process.env.SOLID_HOME;
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  process.env.SOLID_HOME = root;
});

afterAll(() => {
  if (previousHome === undefined) delete process.env.SOLID_HOME;
  else process.env.SOLID_HOME = previousHome;
  rmSync(root, { recursive: true, force: true });
});

describe('account session store', () => {
  it('stores the session with 0600 permission and no password field', () => {
    const store = createAccountSessionStore();
    store.save(BASE, { email: 'a@example.com', token: 'tok-1' });
    const file = getAccountSessionPath();
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, 'utf-8').toLowerCase()).not.toContain('password');
    expect(store.load(BASE)).toMatchObject({ email: 'a@example.com', token: 'tok-1' });
  });

  it('expires the token after 30 minutes but keeps the email', () => {
    let now = 1_000_000;
    const store = createAccountSessionStore(() => now);
    store.save(BASE, { email: 'a@example.com', token: 'tok-2' });
    now += ACCOUNT_SESSION_TTL_MS - 1;
    expect(store.load(BASE).token).toBe('tok-2');
    now += 2;
    expect(store.load(BASE)).toEqual({ email: 'a@example.com' });
  });

  it('clear(baseUrl) drops the token and keeps the email; clear() removes the file', () => {
    const store = createAccountSessionStore();
    store.save(BASE, { email: 'a@example.com', token: 'tok-3' });
    store.clear(BASE);
    expect(store.load(BASE)).toEqual({ email: 'a@example.com' });
    store.clear();
    expect(existsSync(getAccountSessionPath())).toBe(false);
    expect(store.load(BASE)).toEqual({});
  });
});
