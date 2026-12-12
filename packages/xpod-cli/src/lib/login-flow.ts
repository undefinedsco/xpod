import {
  createClientCredentials,
  discoverPodRootFromWebId,
  getAccountControls,
  getAccountData,
  getSolidCredentialsPath,
  login,
  normalizeBaseUrl,
  resolvePodRootFromWebId,
  saveCredentials,
} from '@undefineds.co/xpod-client';
import { loginWithBrowserOidc, type BrowserLoginOptions } from './browser-login';
import {
  isHeadlessEnvironment,
  loginWithDeviceCode,
  type DeviceLoginOptions,
  type DeviceLoginResult,
  type DeviceLoginRole,
} from './device-login';
import {
  OFFICIAL_CN_LOGIN_URL,
  OFFICIAL_GLOBAL_LOGIN_URL,
  formatUnreachableServerMessage,
  normalizeServerBaseUrl,
  resolveDefaultLoginCandidates,
  resolveLoginServerUrl,
} from './login-server';
import { CliCommandError, writeJsonResult } from './output';
import { promptChoice, promptConfirm, promptPassword, promptText } from './prompt';

export type LoginMethod = 'browser' | 'device' | 'password';

export interface RunLoginFlowInput {
  explicitUrl?: string;
  email?: string;
  password?: string;
  webId?: string;
  credentialName?: string;
  browser?: boolean;
  device?: boolean;
  deviceRole?: DeviceLoginRole;
  passwordLogin?: boolean;
  outputOnly?: boolean;
  json?: boolean;
  isInteractive?: boolean;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  timeZone?: string;
  writeLine?: (line: string) => void;
  writeError?: (line: string) => void;
  promptTextImpl?: (prompt: string) => Promise<string>;
  promptPasswordImpl?: (prompt: string) => Promise<string>;
  checkServerImpl?: (url: string) => Promise<boolean>;
  browserLoginImpl?: (options: BrowserLoginOptions) => Promise<{
    baseUrl: string;
    webId: string;
    podRoot?: string;
    authType: 'oidc_oauth';
    credentialsPath?: string;
  }>;
  deviceLoginImpl?: (options: DeviceLoginOptions) => Promise<DeviceLoginResult>;
  discoverPodRootImpl?: typeof discoverPodRootFromWebId;
  passwordLoginImpl?: typeof login;
  getAccountControlsImpl?: typeof getAccountControls;
  getAccountDataImpl?: typeof getAccountData;
  createClientCredentialsImpl?: typeof createClientCredentials;
  saveCredentialsImpl?: typeof saveCredentials;
}

export interface RunLoginFlowResult {
  baseUrl: string;
  webId: string;
  podRoot: string;
  authType: 'oidc_oauth' | 'client_credentials';
  clientId?: string;
  credentialsPath?: string;
}

export function normalizeUserEnteredServerUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new CliCommandError('invalid_url', 'Server URL cannot be empty.', 2);
  }
  const hasScheme = /^[a-zA-Z][a-zA-Z\d+.-]*:\/\//u.test(trimmed);
  const candidate = hasScheme
    ? trimmed
    : (/^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?(?:\/|$)/iu.test(trimmed)
        ? `http://${trimmed}`
        : `https://${trimmed}`);
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new CliCommandError('invalid_url', `Invalid server URL: ${raw}`, 2);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new CliCommandError('invalid_url', `Server URL must start with http:// or https://: ${raw}`, 2);
  }
  return normalizeServerBaseUrl(parsed.toString());
}

function alternateOfficialServer(baseUrl: string): string | undefined {
  const normalized = normalizeServerBaseUrl(baseUrl);
  if (normalized === OFFICIAL_CN_LOGIN_URL) return OFFICIAL_GLOBAL_LOGIN_URL;
  if (normalized === OFFICIAL_GLOBAL_LOGIN_URL) return OFFICIAL_CN_LOGIN_URL;
  return undefined;
}

async function selectInteractiveServer(input: {
  env?: Record<string, string | undefined>;
  timeZone?: string;
  promptTextImpl: (prompt: string) => Promise<string>;
  writeLine: (line: string) => void;
}): Promise<string> {
  const [primary, secondary] = resolveDefaultLoginCandidates({ env: input.env, timeZone: input.timeZone });
  const labelFor = (url: string) => (url === OFFICIAL_CN_LOGIN_URL ? 'China ' : 'Global');

  const selected = await promptChoice<string>(
    '\nSelect server (press Enter for default):',
    [
      { label: labelFor(primary), detail: primary, value: primary },
      { label: labelFor(secondary), detail: secondary, value: secondary },
      { label: 'Custom', detail: '(enter server URL, e.g. http://localhost:3000)', value: '__custom__' },
    ],
    0,
    'Server',
    input.promptTextImpl,
    input.writeLine,
  );

  if (selected !== '__custom__') {
    return selected;
  }
  const custom = await input.promptTextImpl('Server URL (e.g. https://id.undefineds.co/ or http://localhost:3000): ');
  return normalizeUserEnteredServerUrl(custom);
}

async function resolvePasswordIdentity(input: {
  baseUrl: string;
  token: string;
  explicitWebId?: string;
  interactive: boolean;
  getAccountDataImpl: typeof getAccountData;
  promptTextImpl: (prompt: string) => Promise<string>;
  writeLine: (line: string) => void;
}): Promise<{ webId: string; accountPods: string[] }> {
  const accountData = await input.getAccountDataImpl(input.token, input.baseUrl);
  const accountPods = accountData ? Object.keys(accountData.pods) : [];
  if (input.explicitWebId) {
    return { webId: input.explicitWebId, accountPods };
  }

  const webIds = accountData ? Object.keys(accountData.webIds) : [];
  if (webIds.length === 1 && webIds[0]) {
    return { webId: webIds[0], accountPods };
  }
  if (webIds.length > 1) {
    if (input.interactive) {
      const selected = await promptChoice(
        '\nSelect account identity (WebID):',
        webIds.map(id => ({ label: id, value: id })),
        0,
        'Identity',
        input.promptTextImpl,
        input.writeLine,
      );
      return { webId: selected, accountPods };
    }
    throw new CliCommandError(
      'webid_ambiguous',
      'Multiple WebIDs are configured. Re-run with --web-id to select the acting identity.',
      2,
      { webIds },
    );
  }
  throw new CliCommandError('webid_missing', 'No WebID found for this account. Specify --web-id explicitly.', 2);
}

function printFriendlySummary(
  result: RunLoginFlowResult,
  writeLine: (line: string) => void,
  method?: LoginMethod,
): void {
  const methodLabel = method === 'device'
    ? 'Device code (client credentials)'
    : result.authType === 'oidc_oauth'
      ? 'Browser (OIDC OAuth)'
      : 'Password (client credentials)';
  writeLine('');
  writeLine('Signed in to Xpod!');
  writeLine(`  Account:     ${result.webId}`);
  writeLine(`  Pod:         ${result.podRoot}`);
  writeLine(`  Server:      ${result.baseUrl}`);
  writeLine(`  Method:      ${methodLabel}`);
  if (result.clientId) {
    writeLine(`  Client ID:   ${result.clientId}`);
  }
  if (result.credentialsPath) {
    writeLine(`  Credentials: ${result.credentialsPath}`);
  }
  writeLine('');
  writeLine('Next steps:');
  writeLine('  xpod auth whoami          Check current signed-in identity');
  writeLine('  xpod pod list             Show your Pod details');
  writeLine('  xpod list                 Browse files in your Pod root');
  writeLine('  xpod start                Start local Xpod runtime on demand');
}

export async function runLoginFlow(input: RunLoginFlowInput): Promise<RunLoginFlowResult> {
  const env = input.env ?? process.env;
  const writeLine = input.writeLine ?? ((line: string) => console.log(line));
  const writeError = input.writeError ?? ((line: string) => console.error(line));
  const promptTextImpl = input.promptTextImpl ?? promptText;
  const promptPasswordImpl = input.promptPasswordImpl ?? promptPassword;
  const browserLoginImpl = input.browserLoginImpl ?? loginWithBrowserOidc;
  const deviceLoginImpl = input.deviceLoginImpl ?? loginWithDeviceCode;
  const passwordLoginImpl = input.passwordLoginImpl ?? login;
  const getAccountControlsImpl = input.getAccountControlsImpl ?? getAccountControls;
  const getAccountDataImpl = input.getAccountDataImpl ?? getAccountData;
  const createClientCredentialsImpl = input.createClientCredentialsImpl ?? createClientCredentials;
  const saveCredentialsImpl = input.saveCredentialsImpl ?? saveCredentials;

  const interactive = input.isInteractive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const nonInteractiveOutput = input.json === true;
  const hasPasswordFlags = Boolean(
    input.passwordLogin || input.email || input.password || input.webId || input.outputOnly,
  );
  const canPrompt = interactive && !nonInteractiveOutput;

  const selectedMethodCount = [input.browser, input.device, input.passwordLogin].filter(Boolean).length;
  if (selectedMethodCount > 1) {
    throw new CliCommandError('invalid_options', 'Choose only one of --browser, --device, or --password-login.', 2);
  }

  // Step 1: Resolve server URL.
  const hasExplicitEnv = Boolean(env.SOLID_OIDC_ISSUER?.trim() || env.CSS_BASE_URL?.trim());
  let baseUrl: string;
  if (canPrompt && !input.explicitUrl?.trim() && !hasExplicitEnv && !hasPasswordFlags) {
    writeLine('Sign in to Xpod');
    const chosenUrl = await selectInteractiveServer({
      env,
      timeZone: input.timeZone,
      promptTextImpl,
      writeLine,
    });
    const checked = await resolveLoginServerUrl({
      explicitUrl: chosenUrl,
      env,
      timeZone: input.timeZone,
      checkServerImpl: input.checkServerImpl,
    });
    if (!checked.reachable) {
      throw new CliCommandError(
        'server_unreachable',
        `${formatUnreachableServerMessage(checked)}\nCheck your network connection or pass --url <server-url>.`,
        1,
      );
    }
    baseUrl = checked.url;
  } else {
    const resolved = await resolveLoginServerUrl({
      explicitUrl: input.explicitUrl,
      env,
      timeZone: input.timeZone,
      checkServerImpl: input.checkServerImpl,
    });
    if (!resolved.reachable) {
      throw new CliCommandError('server_unreachable', formatUnreachableServerMessage(resolved), 1);
    }
    baseUrl = resolved.url;
    if (!nonInteractiveOutput && resolved.source === 'auto' && resolved.alternateUrl) {
      writeLine(`Server: ${baseUrl} (pass --url ${resolved.alternateUrl} to switch)`);
    }
  }

  // Step 2: Determine sign-in method (browser OAuth, headless device code, or password).
  const headless = isHeadlessEnvironment(env, input.platform);
  let method: LoginMethod;
  if (input.browser) {
    method = 'browser';
  } else if (input.device) {
    method = 'device';
  } else if (hasPasswordFlags || !canPrompt) {
    method = 'password';
  } else {
    const choices: Array<{ label: string; detail: string; value: LoginMethod }> = headless
      ? [
          { label: 'Device  ', detail: '(recommended for headless/SSH — approve on laptop/phone)', value: 'device' },
          { label: 'Password', detail: '(email & password in terminal)', value: 'password' },
          { label: 'Browser ', detail: '(opens a local browser callback)', value: 'browser' },
        ]
      : [
          { label: 'Browser ', detail: '(recommended — opens your browser)', value: 'browser' },
          { label: 'Password', detail: '(email & password in terminal)', value: 'password' },
          { label: 'Device  ', detail: '(headless / approve on another device)', value: 'device' },
        ];
    method = await promptChoice<LoginMethod>(
      '\nHow would you like to sign in?',
      choices,
      0,
      'Method',
      promptTextImpl,
      writeLine,
    );
  }

  // Step 3A: Headless Device Code flow.
  if (method === 'device') {
    const deviceResult = await deviceLoginImpl({
      baseUrl,
      deviceName: input.credentialName,
      deviceRole: input.deviceRole,
      save: !input.outputOnly,
      discoverPodRootImpl: input.discoverPodRootImpl,
      saveCredentialsImpl,
      onVerificationCode: (info) => {
        const emit = nonInteractiveOutput ? writeError : writeLine;
        const expiresMinutes = Math.max(1, Math.round((info.expiresIn || 600) / 60));
        emit('');
        emit('Authorize this device on your laptop or phone:');
        emit(`  Direct URL: ${info.verificationUriComplete}`);
        if (info.verificationUri && info.verificationUri !== info.verificationUriComplete) {
          emit(`  Short URL:  ${info.verificationUri}`);
        }
        emit(`  Code:       ${info.userCode} (expires in ~${expiresMinutes} min)`);
        emit('');
        emit('Waiting for approval (press Ctrl-C to cancel)...');
      },
    });
    if (nonInteractiveOutput) {
      writeJsonResult(deviceResult);
    } else {
      printFriendlySummary(deviceResult, writeLine, 'device');
    }
    return deviceResult;
  }

  // Step 3B: Browser OIDC OAuth flow.
  if (method === 'browser') {
    const browserResult = await browserLoginImpl({
      baseUrl,
      save: !input.outputOnly,
      onAuthorizeUrl: (authUrl, opened) => {
        const emit = nonInteractiveOutput ? writeError : writeLine;
        emit('');
        if (opened) {
          emit('Opening your browser to sign in...');
          emit('If the browser did not open automatically, visit:');
        } else {
          emit('Open this URL in your browser to sign in:');
        }
        emit(`  ${authUrl}`);
        emit('');
        emit('Waiting for authorization in browser (press Ctrl-C to cancel)...');
      },
    });

    const result: RunLoginFlowResult = {
      baseUrl: browserResult.baseUrl,
      webId: browserResult.webId,
      podRoot: browserResult.podRoot ?? resolvePodRootFromWebId(browserResult.webId),
      authType: 'oidc_oauth',
      ...(browserResult.credentialsPath ? { credentialsPath: browserResult.credentialsPath } : {}),
    };
    if (nonInteractiveOutput) {
      writeJsonResult(result);
    } else {
      printFriendlySummary(result, writeLine, 'browser');
    }
    return result;
  }

  // Step 3B: Password / client_credentials flow with helpful error guidance & interactive retry.
  let email = input.email?.trim() || '';
  let password = input.password || '';
  let token: string | null = null;
  const maxAttempts = canPrompt && !input.password ? 3 : 1;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (!email) {
      email = (await promptTextImpl('Email: ')).trim();
      if (!email) {
        throw new CliCommandError('missing_email', 'Email is required.', 2);
      }
    }
    if (!password) {
      password = await promptPasswordImpl('Password: ');
      if (!password) {
        throw new CliCommandError('missing_password', 'Password is required.', 2);
      }
    }

    token = await passwordLoginImpl(email, password, baseUrl);
    if (token) {
      break;
    }

    const alternate = alternateOfficialServer(baseUrl);
    const regionHint = alternate
      ? ` If your account is on the other region, re-run with: xpod login --url ${alternate}`
      : '';
    if (attempt < maxAttempts) {
      writeError(`Sign-in failed for ${baseUrl}. Check your email/password.${regionHint}`);
      const retry = await promptConfirm('Try again?', true, promptTextImpl);
      if (!retry) {
        throw new CliCommandError('auth_failed', `Sign-in failed for ${baseUrl}.`, 1);
      }
      email = '';
      password = '';
    } else {
      throw new CliCommandError(
        'auth_failed',
        `Sign-in failed for ${baseUrl}. Check your email and password.${regionHint}`,
        1,
      );
    }
  }

  if (!token) {
    throw new CliCommandError('auth_failed', `Sign-in failed for ${baseUrl}.`, 1);
  }

  const controls = await getAccountControlsImpl(token, baseUrl);
  if (!controls?.clientCredentials) {
    throw new CliCommandError(
      'credentials_endpoint_missing',
      `Server at ${baseUrl} does not expose a client credentials endpoint.`,
      1,
    );
  }

  const { webId, accountPods } = await resolvePasswordIdentity({
    baseUrl,
    token,
    explicitWebId: input.webId,
    interactive: canPrompt,
    getAccountDataImpl,
    promptTextImpl,
    writeLine,
  });

  const credential = await createClientCredentialsImpl(
    token,
    controls.clientCredentials,
    webId,
    input.credentialName ?? 'xpod-cli',
  );
  if (!credential) {
    throw new CliCommandError('credentials_create_failed', 'Failed to create CLI client credentials.', 1);
  }

  const discoverPodRoot = input.discoverPodRootImpl ?? discoverPodRootFromWebId;
  const podRoot = accountPods.length === 1 && accountPods[0]
    ? normalizeBaseUrl(accountPods[0])
    : await discoverPodRoot(webId);

  let credentialsPath: string | undefined;
  if (!input.outputOnly) {
    saveCredentialsImpl({
      url: baseUrl,
      webId,
      podUrl: podRoot,
      authType: 'client_credentials',
      secrets: {
        clientId: credential.id,
        clientSecret: credential.secret ?? '',
      },
    });
    credentialsPath = getSolidCredentialsPath();
  }

  const result: RunLoginFlowResult = {
    baseUrl,
    webId,
    podRoot,
    authType: 'client_credentials',
    clientId: credential.id,
    ...(credentialsPath ? { credentialsPath } : {}),
  };

  if (nonInteractiveOutput) {
    writeJsonResult(result);
  } else {
    printFriendlySummary(result, writeLine);
  }
  return result;
}
