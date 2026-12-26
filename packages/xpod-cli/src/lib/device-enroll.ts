import { spawn, type ChildProcess } from 'node:child_process';
import * as os from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  authenticatedFetch,
  discoverPodRootFromWebId,
  getSolidCredentialsPath,
  normalizeBaseUrl,
  normalizeGatewayBaseUrl,
  normalizePodBaseUrl,
  saveCredentials,
} from '@undefineds.co/xpod-client';
import type { DeviceCodeResponse, DeviceLoginResult, DeviceLoginRole } from './device-login';
import { CliCommandError } from './output';

export const DEFAULT_INSTALL_SCRIPT_URL =
  'https://raw.githubusercontent.com/undefinedsco/xpod/main/scripts/install-xpod.sh';

export interface DeviceInviteInfo {
  id: string;
  webId: string;
  podUrl?: string;
  origin: string;
  deviceName?: string;
  deviceRole: DeviceLoginRole;
  createdAt: number;
  expiresAt: number;
  expiresIn: number;
}

export interface CreateDeviceInviteOptions {
  baseUrl: string;
  accessToken: string;
  podUrl?: string;
  deviceName?: string;
  deviceRole?: DeviceLoginRole;
  expiresInSeconds?: number;
  fetchImpl?: typeof fetch;
}

export interface CreatedDeviceInviteResult {
  invite: DeviceInviteInfo;
  inviteToken: string;
  joinCommand: string;
}

export interface JoinWithInviteOptions {
  baseUrl: string;
  inviteToken: string;
  deviceName?: string;
  hostname?: string;
  save?: boolean;
  onVerificationCode?: (info: DeviceCodeResponse & { expectedWebId?: string; expectedPodUrl?: string; inviteBound?: boolean }) => void;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  discoverPodRootImpl?: typeof discoverPodRootFromWebId;
  saveCredentialsImpl?: typeof saveCredentials;
  nowImpl?: () => number;
}

export interface RemoteInstallCommandOptions {
  installScriptUrl?: string;
  installDir?: string;
  releaseTag?: string;
  installBaseUrl?: string;
  expectedSha256?: string;
}

export interface SshEnrollPlanInput extends RemoteInstallCommandOptions {
  sshTarget: string;
  baseUrl: string;
  deviceName?: string;
  deviceRole?: DeviceLoginRole;
  skipInstall?: boolean;
  sshOptions?: string[];
}

export interface SshEnrollPlan {
  sshTarget: string;
  baseUrl: string;
  deviceRole: DeviceLoginRole;
  deviceName?: string;
  skipInstall: boolean;
  installCommand?: string;
  installSshArgs?: string[];
  remoteJoinCommand: string;
  joinSshArgs: string[];
  credentialPolicy: 'mint-per-device-via-single-use-invite';
  copiesLocalCredentials: false;
}

export interface SshCommandRunner {
  runCommand(args: string[], stdin?: string): Promise<{ status: number; stdout: string; stderr: string }>;
  startJoin(
    args: string[],
    inviteToken: string,
    onUserCode: (code: string) => Promise<void>,
  ): Promise<{ status: number; stdout: string; stderr: string }>;
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const SAFE_SSH_TARGET_RE = /^[A-Za-z0-9._%+\-@:[\]]+$/;

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function validateSshTarget(raw: string): string {
  const target = raw.trim();
  if (!target) {
    throw new CliCommandError('invalid_ssh_target', 'SSH target is required (e.g. user@host).', 2);
  }
  if (target.startsWith('-')) {
    throw new CliCommandError('invalid_ssh_target', 'SSH target must not start with "-".', 2);
  }
  if (!SAFE_SSH_TARGET_RE.test(target) || /[\u0000-\u0020\u007f]/.test(target)) {
    throw new CliCommandError('invalid_ssh_target', `Invalid SSH target: ${raw}`, 2);
  }
  return target;
}

function validateHttpUrl(raw: string, label: string): string {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new CliCommandError('invalid_url', `Invalid ${label}: ${raw}`, 2);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new CliCommandError('invalid_url', `${label} must use http or https: ${raw}`, 2);
  }
  return normalizeGatewayBaseUrl(parsed.toString());
}

function validateOptionalSha256(raw?: string): string | undefined {
  if (!raw?.trim()) return undefined;
  const cleaned = raw.trim().toLowerCase();
  if (!SHA256_HEX_RE.test(cleaned)) {
    throw new CliCommandError('invalid_argument', 'Expected SHA-256 must be a 64-character hex digest.', 2);
  }
  return cleaned;
}

/** Builds a POSIX shell command to install/verify `xpod` remotely via install-xpod.sh. */
export function buildRemoteInstallCommand(options: RemoteInstallCommandOptions = {}): string {
  const scriptUrl = validateHttpUrl(options.installScriptUrl ?? DEFAULT_INSTALL_SCRIPT_URL, 'install script URL');
  const envAssignments: string[] = [];
  if (options.installDir?.trim()) {
    envAssignments.push(`XPOD_INSTALL_DIR=${shellQuote(options.installDir.trim())}`);
  }
  if (options.releaseTag?.trim()) {
    envAssignments.push(`XPOD_RELEASE_TAG=${shellQuote(options.releaseTag.trim())}`);
  }
  if (options.installBaseUrl?.trim()) {
    envAssignments.push(`XPOD_INSTALL_BASE_URL=${shellQuote(validateHttpUrl(options.installBaseUrl, 'install base URL'))}`);
  }
  const sha = validateOptionalSha256(options.expectedSha256);
  if (sha) {
    envAssignments.push(`XPOD_EXPECTED_SHA256=${shellQuote(sha)}`);
  }
  const envPrefix = envAssignments.length > 0 ? `${envAssignments.join(' ')} ` : '';
  return `curl -fsSL ${shellQuote(scriptUrl)} | ${envPrefix}sh`;
}

/** Builds the ready-to-paste one-liner for a second machine (no long-lived credentials). */
export function buildInviteJoinCommand(input: {
  baseUrl: string;
  inviteToken: string;
  deviceName?: string;
}): string {
  const origin = validateHttpUrl(input.baseUrl, 'server URL');
  const parts = [
    'xpod mesh join',
    '--url',
    shellQuote(origin),
    '--invite',
    shellQuote(input.inviteToken),
  ];
  if (input.deviceName?.trim()) {
    parts.push('--device-name', shellQuote(input.deviceName.trim()));
  }
  return parts.join(' ');
}

/** Builds the remote command executed over SSH; invite token is piped on stdin only. */
export function buildRemoteJoinCommand(input: {
  baseUrl: string;
  deviceName?: string;
  installDir?: string;
}): string {
  const origin = validateHttpUrl(input.baseUrl, 'server URL');
  const xpodBin = input.installDir?.trim()
    ? `${input.installDir.trim().replace(/\/+$/, '')}/xpod`
    : 'xpod';
  const parts = [
    shellQuote(xpodBin),
    'mesh join',
    '--url',
    shellQuote(origin),
    '--invite-stdin',
    '--json',
  ];
  if (input.deviceName?.trim()) {
    parts.push('--device-name', shellQuote(input.deviceName.trim()));
  }
  return parts.join(' ');
}

/**
 * Produces an exact, side-effect-free SSH onboarding plan.
 * Long-lived credentials from Machine 1 are never copied to Machine 2.
 */
export function planSshEnroll(input: SshEnrollPlanInput): SshEnrollPlan {
  const sshTarget = validateSshTarget(input.sshTarget);
  const baseUrl = validateHttpUrl(input.baseUrl, 'server URL');
  const deviceRole: DeviceLoginRole = input.deviceRole === 'controller' ? 'controller' : 'workstation';
  const skipInstall = input.skipInstall === true;
  const sshPrefix = [ ...(input.sshOptions ?? []), '--', sshTarget ];
  const installCommand = skipInstall ? undefined : buildRemoteInstallCommand(input);
  const remoteJoinCommand = buildRemoteJoinCommand({
    baseUrl,
    deviceName: input.deviceName,
    installDir: input.installDir,
  });
  return {
    sshTarget,
    baseUrl,
    deviceRole,
    ...(input.deviceName?.trim() ? { deviceName: input.deviceName.trim() } : {}),
    skipInstall,
    ...(installCommand ? { installCommand, installSshArgs: [ ...sshPrefix, installCommand ] } : {}),
    remoteJoinCommand,
    joinSshArgs: [ ...sshPrefix, remoteJoinCommand ],
    credentialPolicy: 'mint-per-device-via-single-use-invite',
    copiesLocalCredentials: false,
  };
}

/** Requests a short-lived, single-use, SHA-256-hashed join invite from the server. */
export async function createDeviceInvite(options: CreateDeviceInviteOptions): Promise<CreatedDeviceInviteResult> {
  const apiBase = validateHttpUrl(options.baseUrl, 'server URL');
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };
  const podUrl = options.podUrl?.trim() ? normalizePodBaseUrl(options.podUrl) : undefined;
  if (podUrl) {
    headers['X-Xpod-Pod-Url'] = podUrl;
  }
  const body = JSON.stringify({
    ...(options.deviceName?.trim() ? { deviceName: options.deviceName.trim() } : {}),
    ...(options.deviceRole ? { deviceRole: options.deviceRole } : {}),
    ...(podUrl ? { podUrl } : {}),
    ...(options.expiresInSeconds !== undefined ? { expiresInSeconds: options.expiresInSeconds } : {}),
  });
  const targetUrl = `${apiBase}/v1/auth/device/invite`;
  let response: Response;
  if (options.fetchImpl && options.fetchImpl !== fetch) {
    headers.Authorization = `Bearer ${options.accessToken}`;
    response = await options.fetchImpl(targetUrl, { method: 'POST', headers, body });
  } else {
    response = await authenticatedFetch(targetUrl, options.accessToken, { method: 'POST', headers, body });
  }
  const payload = await response.json().catch(() => ({})) as {
    error?: string;
    invite?: DeviceInviteInfo & { inviteToken?: string };
    joinCommand?: string;
  };
  if (!response.ok || !payload.invite?.inviteToken) {
    throw new CliCommandError(
      'invite_create_failed',
      payload.error || `Failed to create device invite (HTTP ${response.status}).`,
      1,
      { status: response.status },
    );
  }
  const inviteToken = payload.invite.inviteToken;
  const { inviteToken: _omit, ...invite } = payload.invite;
  return {
    invite,
    inviteToken,
    joinCommand: payload.joinCommand || buildInviteJoinCommand({
      baseUrl: apiBase,
      inviteToken,
      deviceName: options.deviceName,
    }),
  };
}

/**
 * Consumes a single-use invite token on Machine 2, opens an owner-bound device-code
 * pairing session, waits for owner approval, and stores freshly minted per-device credentials.
 */
export async function joinWithDeviceInvite(options: JoinWithInviteOptions): Promise<DeviceLoginResult> {
  const baseUrl = normalizeBaseUrl(validateHttpUrl(options.baseUrl, 'server URL'));
  const inviteToken = options.inviteToken.trim();
  if (!inviteToken) {
    throw new CliCommandError('invalid_argument', 'Invite token is required.', 2);
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleepImpl = options.sleepImpl ?? (async (ms: number) => {
    await sleep(ms);
  });
  const discoverPodRoot = options.discoverPodRootImpl ?? discoverPodRootFromWebId;
  const saveCredentialsImpl = options.saveCredentialsImpl ?? saveCredentials;
  const nowImpl = options.nowImpl ?? (() => Date.now());
  const hostname = options.hostname ?? os.hostname();
  const deviceName = options.deviceName?.trim() || hostname;

  const joinResponse = await fetchImpl(`${baseUrl}v1/auth/device/join`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ inviteToken, deviceName, hostname }),
  });
  const joinInfo = await joinResponse.json().catch(() => ({})) as Partial<DeviceCodeResponse> & {
    error?: string;
    expectedWebId?: string;
    expectedPodUrl?: string;
    inviteBound?: boolean;
  };
  if (!joinResponse.ok) {
    throw new CliCommandError(
      'invite_join_failed',
      joinInfo.error || `Failed to redeem device invite (HTTP ${joinResponse.status}).`,
      1,
      { status: joinResponse.status },
    );
  }
  if (!joinInfo.deviceCode || !joinInfo.userCode || !joinInfo.verificationUri) {
    throw new CliCommandError('invite_join_invalid', 'Server returned an incomplete join response.', 1);
  }

  options.onVerificationCode?.({
    deviceCode: joinInfo.deviceCode,
    userCode: joinInfo.userCode,
    verificationUri: joinInfo.verificationUri,
    verificationUriComplete: joinInfo.verificationUriComplete || `${joinInfo.verificationUri}?user_code=${encodeURIComponent(joinInfo.userCode)}`,
    expiresIn: joinInfo.expiresIn ?? 600,
    interval: joinInfo.interval ?? 5,
    expectedWebId: joinInfo.expectedWebId,
    expectedPodUrl: joinInfo.expectedPodUrl,
    inviteBound: joinInfo.inviteBound,
  });

  const deadline = nowImpl() + Math.max(10, joinInfo.expiresIn ?? 600) * 1_000;
  let intervalSeconds = Math.max(1, joinInfo.interval ?? 5);
  let consecutiveTransientErrors = 0;
  const maxTransientErrors = 3;

  while (nowImpl() < deadline) {
    await sleepImpl(intervalSeconds * 1_000);
    let tokenRes: Response;
    try {
      tokenRes = await fetchImpl(`${baseUrl}v1/auth/device/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ deviceCode: joinInfo.deviceCode }),
      });
    } catch (cause) {
      consecutiveTransientErrors += 1;
      if (consecutiveTransientErrors > maxTransientErrors) {
        throw new CliCommandError(
          'device_token_failed',
          `Device join polling lost network connectivity: ${cause instanceof Error ? cause.message : String(cause)}`,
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
      throw new CliCommandError('device_token_failed', `Device join polling failed (HTTP ${tokenRes.status}).`, 1);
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
      throw new CliCommandError('device_access_denied', 'Device join authorization was denied.', 1);
    }
    if (payload.status === 'expired_token') {
      throw new CliCommandError('device_code_expired', 'Device join session expired. Request a new invite.', 1);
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

    throw new CliCommandError('device_token_invalid', 'Unexpected response while polling device join.', 1);
  }

  throw new CliCommandError('device_code_expired', 'Device join timed out waiting for owner approval.', 1);
}

/** Extracts a non-secret 8-character device user code emitted by `xpod mesh join`. */
export function extractPendingUserCode(output: string): string | undefined {
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as { event?: string; userCode?: string; code?: string };
      if (parsed.userCode && /^[A-Z0-9]{4}-[A-Z0-9]{4}$/i.test(parsed.userCode)) {
        return parsed.userCode.toUpperCase();
      }
    } catch {
      // Fall back to text pattern match below.
    }
    const match = trimmed.match(/\b([A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4})\b/i);
    if (match?.[1]) {
      return match[1].toUpperCase();
    }
  }
  return undefined;
}

/** Default POSIX `ssh` command runner. Never logs stdin (which carries the single-use invite token). */
export function createSystemSshRunner(): SshCommandRunner {
  return {
    runCommand(args: string[], stdin?: string) {
      return new Promise((resolve, reject) => {
        const child = spawn('ssh', args, { stdio: ['pipe', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => { stdout += String(chunk); });
        child.stderr.on('data', (chunk) => { stderr += String(chunk); });
        child.on('error', reject);
        child.on('close', (code) => {
          resolve({ status: code ?? 1, stdout, stderr });
        });
        if (stdin !== undefined) {
          child.stdin.write(stdin);
        }
        child.stdin.end();
      });
    },
    startJoin(args: string[], inviteToken: string, onUserCode: (code: string) => Promise<void>) {
      return new Promise((resolve, reject) => {
        const child: ChildProcess = spawn('ssh', args, { stdio: ['pipe', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        let handled = false;
        const scan = (chunk: unknown) => {
          const text = String(chunk);
          if (handled) return;
          const code = extractPendingUserCode(stdout + '\n' + stderr + '\n' + text);
          if (code) {
            handled = true;
            void onUserCode(code).catch((err) => {
              child.kill('SIGTERM');
              reject(err);
            });
          }
        };
        child.stdout?.on('data', (chunk) => { stdout += String(chunk); scan(chunk); });
        child.stderr?.on('data', (chunk) => { stderr += String(chunk); scan(chunk); });
        child.on('error', reject);
        child.on('close', (code) => {
          resolve({ status: code ?? 1, stdout, stderr });
        });
        child.stdin?.write(`${inviteToken}\n`);
        child.stdin?.end();
      });
    },
  };
}
