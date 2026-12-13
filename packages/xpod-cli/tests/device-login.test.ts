import { describe, expect, it } from 'bun:test';
import { PassThrough } from 'node:stream';
import { isHeadlessEnvironment, loginWithDeviceCode } from '../src/lib/device-login';
import { runLoginFlow } from '../src/lib/login-flow';
import { promptPassword } from '../src/lib/prompt';
import { embeddedBunChildEnv } from '../src/module-store';

describe('headless device-code login', () => {
  it('detects headless SSH and display-less Linux environments', () => {
    expect(isHeadlessEnvironment({ SSH_CONNECTION: '10.0.0.1 5555 10.0.0.2 22' }, 'darwin')).toBe(true);
    expect(isHeadlessEnvironment({ SSH_TTY: '/dev/pts/0' }, 'darwin')).toBe(true);
    expect(isHeadlessEnvironment({}, 'linux')).toBe(true);
    expect(isHeadlessEnvironment({ DISPLAY: ':0' }, 'linux')).toBe(false);
    expect(isHeadlessEnvironment({}, 'darwin')).toBe(false);
  });

  it('polls through authorization_pending and slow_down, then persists client_credentials', async () => {
    const recordedSleeps: number[] = [];
    const saved: unknown[] = [];
    let pollCount = 0;

    const fetchImpl = (async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);
      if (url.endsWith('/v1/auth/device/code')) {
        return new Response(JSON.stringify({
          deviceCode: 'dev-secret-123',
          userCode: 'WXYZ-2345',
          verificationUri: 'https://id.undefineds.cn/v1/auth/device',
          verificationUriComplete: 'https://id.undefineds.cn/v1/auth/device?user_code=WXYZ-2345',
          expiresIn: 600,
          interval: 2,
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      pollCount += 1;
      if (pollCount === 1) {
        return new Response(JSON.stringify({ status: 'authorization_pending', interval: 2 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (pollCount === 2) {
        return new Response(JSON.stringify({ status: 'slow_down', interval: 7 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({
        status: 'approved',
        baseUrl: 'https://id.undefineds.cn/',
        webId: 'https://id.undefineds.cn/ganlu/profile/card#me',
        podUrl: 'https://pod.undefineds.cn/ganlu/',
        clientId: 'client-device-1',
        clientSecret: 'secret-device-1',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;

    let announcedCode = '';
    const result = await loginWithDeviceCode({
      baseUrl: 'https://id.undefineds.cn',
      deviceName: 'Mac-mini',
      deviceRole: 'workstation',
      hostname: 'mac-mini.local',
      fetchImpl,
      sleepImpl: async (ms) => { recordedSleeps.push(ms); },
      saveCredentialsImpl: (record) => { saved.push(record); },
      onVerificationCode: (info) => { announcedCode = info.userCode; },
    });

    expect(announcedCode).toBe('WXYZ-2345');
    expect(recordedSleeps).toEqual([2_000, 2_000, 7_000]);
    expect(result.webId).toBe('https://id.undefineds.cn/ganlu/profile/card#me');
    expect(result.podRoot).toBe('https://pod.undefineds.cn/ganlu/');
    expect(result.authType).toBe('client_credentials');
    expect(saved).toEqual([{
      url: 'https://id.undefineds.cn/',
      webId: 'https://id.undefineds.cn/ganlu/profile/card#me',
      podUrl: 'https://pod.undefineds.cn/ganlu/',
      authType: 'client_credentials',
      secrets: { clientId: 'client-device-1', clientSecret: 'secret-device-1' },
    }]);
  });

  it('rejects cleanly on access_denied and expired_token', async () => {
    const makeFetch = (status: string) => (async (input: RequestInfo | URL): Promise<Response> => {
      if (String(input).endsWith('/v1/auth/device/code')) {
        return new Response(JSON.stringify({
          deviceCode: 'dev-1',
          userCode: 'ABCD-2345',
          verificationUri: 'https://id.undefineds.cn/v1/auth/device',
          verificationUriComplete: 'https://id.undefineds.cn/v1/auth/device?user_code=ABCD-2345',
          expiresIn: 600,
          interval: 1,
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ status }), { status: 200 });
    }) as unknown as typeof fetch;

    await expect(loginWithDeviceCode({
      baseUrl: 'https://id.undefineds.cn',
      fetchImpl: makeFetch('access_denied'),
      sleepImpl: async () => {},
    })).rejects.toThrow(/denied/i);

    await expect(loginWithDeviceCode({
      baseUrl: 'https://id.undefineds.cn',
      fetchImpl: makeFetch('expired_token'),
      sleepImpl: async () => {},
    })).rejects.toThrow(/expired/i);
  });

  it('defaults interactive SSH login to device code flow', async () => {
    const outputs: string[] = [];
    let deviceCalled = false;
    const answers = ['', '']; // Accept default server & default method (Device on SSH)
    let cursor = 0;

    const result = await runLoginFlow({
      isInteractive: true,
      env: { SSH_CONNECTION: '1.2.3.4 5555 5.6.7.8 22' },
      timeZone: 'Asia/Shanghai',
      writeLine: (line) => outputs.push(line),
      promptTextImpl: async () => answers[cursor++] ?? '',
      checkServerImpl: async () => true,
      deviceLoginImpl: async (opts) => {
        deviceCalled = true;
        opts.onVerificationCode?.({
          deviceCode: 'dc',
          userCode: 'MNPQ-6789',
          verificationUri: 'https://id.undefineds.cn/v1/auth/device',
          verificationUriComplete: 'https://id.undefineds.cn/v1/auth/device?user_code=MNPQ-6789',
          expiresIn: 600,
          interval: 5,
        });
        return {
          baseUrl: opts.baseUrl,
          webId: 'https://id.undefineds.cn/ganlu/profile/card#me',
          podRoot: 'https://pod.undefineds.cn/ganlu/',
          authType: 'client_credentials',
          clientId: 'cid-ssh',
          credentialsPath: '/tmp/auth.json',
        };
      },
    });

    expect(deviceCalled).toBe(true);
    expect(result.clientId).toBe('cid-ssh');
    expect(outputs.some((line) => line.includes('MNPQ-6789'))).toBe(true);
    expect(outputs.some((line) => line.includes('Method:      Device code (client credentials)'))).toBe(true);
  });

  it('emits device code instructions to stderr under --device --json instead of deadlocking silently', async () => {
    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];
    await runLoginFlow({
      device: true,
      json: true,
      explicitUrl: 'https://id.undefineds.cn',
      isInteractive: false,
      writeLine: (line) => stdoutLines.push(line),
      writeError: (line) => stderrLines.push(line),
      checkServerImpl: async () => true,
      deviceLoginImpl: async (opts) => {
        opts.onVerificationCode?.({
          deviceCode: 'dc-json',
          userCode: 'JSON-9999',
          verificationUri: 'https://id.undefineds.cn/v1/auth/device',
          verificationUriComplete: 'https://id.undefineds.cn/v1/auth/device?user_code=JSON-9999',
          expiresIn: 600,
          interval: 5,
        });
        return {
          baseUrl: opts.baseUrl,
          webId: 'https://id.undefineds.cn/ganlu/profile/card#me',
          podRoot: 'https://pod.undefineds.cn/ganlu/',
          authType: 'client_credentials',
          clientId: 'cid-json',
        };
      },
    });
    expect(stderrLines.join('\n')).toContain('JSON-9999');
    expect(stderrLines.join('\n')).toContain('https://id.undefineds.cn/v1/auth/device');
    expect(stdoutLines).toHaveLength(0);
  });

  it('retries transient poll errors during device login until approved', async () => {
    let pollCount = 0;
    const fetchMock = (async (input: RequestInfo | URL): Promise<Response> => {
      if (String(input).endsWith('/v1/auth/device/code')) {
        return new Response(JSON.stringify({
          deviceCode: 'dev-retry',
          userCode: 'RTRY-1234',
          verificationUri: 'https://id.undefineds.cn/v1/auth/device',
          verificationUriComplete: 'https://id.undefineds.cn/v1/auth/device?user_code=RTRY-1234',
          expiresIn: 600,
          interval: 1,
        }), { status: 200 });
      }
      pollCount += 1;
      if (pollCount === 1) throw new Error('temporary ECONNRESET');
      if (pollCount === 2) return new Response('Bad Gateway', { status: 502 });
      return new Response(JSON.stringify({
        status: 'approved',
        baseUrl: 'https://id.undefineds.cn/',
        webId: 'https://id.undefineds.cn/alice/profile/card#me',
        podUrl: 'https://pod.undefineds.cn/alice/',
        clientId: 'cid-retry',
        clientSecret: 'sec-retry',
      }), { status: 200 });
    }) as unknown as typeof fetch;

    const result = await loginWithDeviceCode({
      baseUrl: 'https://id.undefineds.cn',
      save: false,
      fetchImpl: fetchMock,
      sleepImpl: async () => {},
    });
    expect(pollCount).toBe(3);
    expect(result.clientId).toBe('cid-retry');
  });

  it('masks TTY password input without echoing plaintext and supports backspace', async () => {
    const fakeStdin = Object.assign(new PassThrough(), {
      isTTY: true,
      isRaw: false,
      setRawMode(mode: boolean) {
        this.isRaw = mode;
      },
    });
    let written = '';
    const fakeStdout = {
      write(chunk: string | Uint8Array) {
        written += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        return true;
      },
    };

    const promise = promptPassword('Password: ', {
      stdin: fakeStdin as unknown as NodeJS.ReadStream,
      stdout: fakeStdout,
    });
    fakeStdin.write('s3crX\u007fet\r');
    const secret = await promise;

    expect(secret).toBe('s3cret');
    expect(written.startsWith('Password: ')).toBe(true);
    const echoed = written.slice('Password: '.length);
    expect(echoed).toBe('*****\b \b**\n');
    expect(fakeStdin.isRaw).toBe(false);
  });

  it('injects BUN_BE_BUN=1 for embedded Bun child processes', () => {
    const env = embeddedBunChildEnv({ PATH: '/usr/bin' });
    expect(env.BUN_BE_BUN).toBe('1');
    expect(env.PATH).toBe('/usr/bin');
  });
});
