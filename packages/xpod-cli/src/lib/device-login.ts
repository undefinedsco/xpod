import * as os from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  discoverPodRootFromWebId,
  getSolidCredentialsPath,
  normalizeBaseUrl,
  saveCredentials,
} from '@undefineds.co/xpod-client';
import { CliCommandError } from './output';

export type DeviceLoginRole = 'workstation' | 'controller';

export interface DeviceCodeResponse {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  expiresIn: number;
  interval: number;
}

export interface DeviceLoginOptions {
  baseUrl: string;
  deviceName?: string;
  deviceRole?: DeviceLoginRole;
  hostname?: string;
  save?: boolean;
  onVerificationCode?: (info: DeviceCodeResponse) => void;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  discoverPodRootImpl?: typeof discoverPodRootFromWebId;
  saveCredentialsImpl?: typeof saveCredentials;
  nowImpl?: () => number;
}

export interface DeviceLoginResult {
  baseUrl: string;
  webId: string;
  podRoot: string;
  authType: 'client_credentials';
  clientId: string;
  credentialsPath?: string;
}

export function isHeadlessEnvironment(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT) {
    return true;
  }
  if (platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY) {
    return true;
  }
  return false;
}

export async function loginWithDeviceCode(options: DeviceLoginOptions): Promise<DeviceLoginResult> {
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleepImpl = options.sleepImpl ?? (async (ms: number) => {
    await sleep(ms);
  });
  const discoverPodRoot = options.discoverPodRootImpl ?? discoverPodRootFromWebId;
  const saveCredentialsImpl = options.saveCredentialsImpl ?? saveCredentials;
  const nowImpl = options.nowImpl ?? (() => Date.now());
  const hostname = options.hostname ?? os.hostname();
  const deviceName = options.deviceName?.trim() || hostname;
  const deviceRole: DeviceLoginRole = options.deviceRole === 'controller' ? 'controller' : 'workstation';

  const codeResponse = await fetchImpl(`${baseUrl}v1/auth/device/code`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ deviceName, deviceRole, hostname }),
  });
  if (!codeResponse.ok) {
    throw new CliCommandError(
      'device_code_failed',
      `Failed to start device authorization at ${baseUrl} (HTTP ${codeResponse.status}).`,
      1,
    );
  }
  const codeInfo = await codeResponse.json() as DeviceCodeResponse;
  if (!codeInfo.deviceCode || !codeInfo.userCode || !codeInfo.verificationUri) {
    throw new CliCommandError('device_code_invalid', 'Server returned an incomplete device authorization response.', 1);
  }

  options.onVerificationCode?.(codeInfo);

  const deadline = nowImpl() + Math.max(10, codeInfo.expiresIn) * 1_000;
  let intervalSeconds = Math.max(1, codeInfo.interval || 5);
  let consecutiveTransientErrors = 0;
  const maxTransientErrors = 3;

  while (nowImpl() < deadline) {
    await sleepImpl(intervalSeconds * 1_000);
    let tokenRes: Response;
    try {
      tokenRes = await fetchImpl(`${baseUrl}v1/auth/device/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ deviceCode: codeInfo.deviceCode }),
      });
    } catch (cause) {
      consecutiveTransientErrors += 1;
      if (consecutiveTransientErrors > maxTransientErrors) {
        throw new CliCommandError(
          'device_token_failed',
          `Device authorization polling lost network connectivity: ${cause instanceof Error ? cause.message : String(cause)}`,
          1,
        );
      }
      continue;
    }
    if (!tokenRes.ok) {
      if (tokenRes.status >= 500 && consecutiveTransientErrors < maxTransientErrors) {
        consecutiveTransientErrors += 1;
        continue;
      }
      throw new CliCommandError(
        'device_token_failed',
        `Device authorization polling failed (HTTP ${tokenRes.status}).`,
        1,
      );
    }
    consecutiveTransientErrors = 0;
    const payload = await tokenRes.json() as {
      status?: string;
      interval?: number;
      baseUrl?: string;
      webId?: string;
      podUrl?: string;
      clientId?: string;
      clientSecret?: string;
    };

    if (payload.status === 'authorization_pending') {
      if (typeof payload.interval === 'number' && payload.interval > 0) {
        intervalSeconds = payload.interval;
      }
      continue;
    }
    if (payload.status === 'slow_down') {
      intervalSeconds = typeof payload.interval === 'number' && payload.interval > intervalSeconds
        ? payload.interval
        : intervalSeconds + 5;
      continue;
    }
    if (payload.status === 'access_denied') {
      throw new CliCommandError('device_access_denied', 'Device authorization was denied.', 1);
    }
    if (payload.status === 'expired_token') {
      throw new CliCommandError('device_code_expired', 'Device authorization code expired. Re-run `xpod login --device`.', 1);
    }
    if (payload.status === 'approved' && payload.webId && payload.clientId && payload.clientSecret) {
      const resolvedBaseUrl = normalizeBaseUrl(payload.baseUrl || baseUrl);
      const podRoot = payload.podUrl
        ? normalizeBaseUrl(payload.podUrl)
        : await discoverPodRoot(payload.webId);
      let credentialsPath: string | undefined;
      if (options.save !== false) {
        saveCredentialsImpl({
          url: resolvedBaseUrl,
          webId: payload.webId,
          podUrl: podRoot,
          authType: 'client_credentials',
          secrets: {
            clientId: payload.clientId,
            clientSecret: payload.clientSecret,
          },
        });
        credentialsPath = getSolidCredentialsPath();
      }
      return {
        baseUrl: resolvedBaseUrl,
        webId: payload.webId,
        podRoot,
        authType: 'client_credentials',
        clientId: payload.clientId,
        ...(credentialsPath ? { credentialsPath } : {}),
      };
    }

    throw new CliCommandError('device_token_invalid', 'Unexpected response while polling device authorization.', 1);
  }

  throw new CliCommandError('device_code_expired', 'Device authorization timed out. Re-run `xpod login --device`.', 1);
}
