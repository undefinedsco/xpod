import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  AUTHORIZATION_CALLBACK_PAGE_CSP,
  renderAuthorizationCallbackPage,
  type AuthorizationCallbackPageState,
} from './AuthorizationCallbackPage';

declare const authorizationCallbackIssuedClientIdBrand: unique symbol;

/**
 * A single client id returned by the authorization server on the callback query.
 *
 * This is a deliberately scoped type: it says only "the authorization server
 * included this value on the loopback callback", not that it belongs to a
 * registration, that a token exchange may use it, or that any callback-declared
 * scope was granted. A provider protocol must validate and bind it to a pending
 * attempt before it can become a trusted issued client id.
 */
export type AuthorizationCallbackIssuedClientId = string & {
  readonly [authorizationCallbackIssuedClientIdBrand]: true;
};

export interface AuthorizationCallbackResult {
  code?: string;
  error?: string;
  /**
   * The single, unambiguous `client_id` from the callback query, when present.
   * The receiver never trusts it: no callback `scope`, `error_description` or
   * other query value is forwarded, and this value is not a registration.
   */
  issuedClientId?: AuthorizationCallbackIssuedClientId;
}

export interface AuthorizationCodeCallbackReceiver {
  register(input: {
    redirectUris: string[];
    state: string;
    expiresAt: Date;
    onCallback(result: AuthorizationCallbackResult): Promise<void> | void;
  }): Promise<{ redirectUri: string; close(): void }>;
}

type RegistrationInput = Parameters<AuthorizationCodeCallbackReceiver['register']>[0];
type Registration = RegistrationInput & { path: string; close(): void };
type Listener = { server: Server; registrations: Map<string, Registration> };

/** Receives authorization codes locally; credential exchange belongs to the authenticated caller. */
export class LoopbackAuthorizationCallbackReceiver implements AuthorizationCodeCallbackReceiver {
  private readonly listeners = new Map<number, Listener>();
  private pending: Promise<unknown> = Promise.resolve();

  public register(input: RegistrationInput): ReturnType<AuthorizationCodeCallbackReceiver['register']> {
    const result = this.pending.then(() => this.registerSerial(input));
    this.pending = result.catch(() => undefined);
    return result;
  }

  private async registerSerial(input: RegistrationInput): ReturnType<AuthorizationCodeCallbackReceiver['register']> {
    if (!input.state || !Number.isFinite(input.expiresAt.getTime()) || input.expiresAt.getTime() <= Date.now()) {
      throw new Error('Authorization callback registration is invalid or expired.');
    }
    if ([...this.listeners.values()].some(listener => listener.registrations.has(input.state))) {
      throw new Error('Authorization callback state is already registered.');
    }
    const uris = input.redirectUris.map(value => {
      let uri: URL;
      try { uri = new URL(value); } catch { throw new Error('Invalid loopback authorization redirect URI.'); }
      if (uri.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(uri.hostname) ||
        uri.username || uri.password || uri.search || uri.hash || uri.port === '0') {
        throw new Error('Invalid loopback authorization redirect URI.');
      }
      return uri;
    });
    for (const uri of uris) {
      const port = Number(uri.port || 80);
      let listener = this.listeners.get(port);
      if (!listener) {
        const registrations = new Map<string, Registration>();
        const server = createServer((request, response) => {
          void this.handle(request, response, port, registrations);
        });
        try {
          await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(port, '127.0.0.1', () => {
              server.removeListener('error', reject);
              resolve();
            });
          });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') { continue; }
          throw new Error('Unable to start the local authorization callback listener.');
        }
        server.unref();
        listener = { server, registrations };
        this.listeners.set(port, listener);
      }
      const selected = listener;
      let timer: ReturnType<typeof setTimeout>;
      let active = true;
      const close = (): void => {
        if (!active) { return; }
        active = false;
        clearTimeout(timer);
        selected.registrations.delete(input.state);
        if (selected.registrations.size === 0 && this.listeners.get(port) === selected) {
          this.listeners.delete(port);
          selected.server.close();
        }
      };
      selected.registrations.set(input.state, { ...input, path: uri.pathname, close });
      timer = setTimeout(close, Math.max(0, Math.min(input.expiresAt.getTime() - Date.now(), 2_147_483_647)));
      timer.unref();
      return { redirectUri: uri.toString(), close };
    }
    throw new Error('The registered local authorization callback ports are unavailable. Close the application using them and retry.');
  }

  private async handle(request: IncomingMessage, response: ServerResponse, port: number,
    registrations: Map<string, Registration>): Promise<void> {
    const reply = (status: number, state: AuthorizationCallbackPageState = 'invalid'): void => {
      response.writeHead(status, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Connection': 'close',
        'Content-Security-Policy': AUTHORIZATION_CALLBACK_PAGE_CSP,
        'Referrer-Policy': 'no-referrer',
      });
      response.end(renderAuthorizationCallbackPage(state));
    };
    const allowedHosts = ['localhost', '127.0.0.1'].map(host => port === 80 ? host : `${host}:${port}`);
    if (request.method !== 'GET' || !allowedHosts.includes(request.headers.host ?? '') ||
      !request.url?.startsWith('/') || request.url.startsWith('//') ||
      request.rawHeaders.filter((value, index) => index % 2 === 0 && value.toLowerCase() === 'host').length !== 1) {
      reply(400); return;
    }
    let uri: URL;
    try { uri = new URL(request.url, `http://127.0.0.1:${port}`); } catch { reply(400); return; }
    const query = uri.searchParams;
    if (['state', 'code', 'error', 'client_id'].some(key => query.getAll(key).length > 1) ||
      !query.get('state') || (!!query.get('code') === !!query.get('error')) ||
      (query.has('code') && query.has('error'))) {
      reply(400); return;
    }
    const issuedClientId = query.get('client_id');
    const registration = registrations.get(query.get('state')!);
    if (!registration || registration.path !== request.url.split('?')[0] || uri.hash ||
      registration.expiresAt.getTime() <= Date.now()) {
      reply(400); return;
    }
    registration.close();
    try {
      const result: AuthorizationCallbackResult = query.has('code') ? { code: query.get('code')! } : { error: query.get('error')! };
      if (issuedClientId !== null && issuedClientId !== '') {
        result.issuedClientId = issuedClientId as AuthorizationCallbackIssuedClientId;
      }
      await registration.onCallback(result);
      reply(200, query.has('error') ? 'denied' : 'received');
    } catch {
      reply(500, 'failed');
    }
  }
}
