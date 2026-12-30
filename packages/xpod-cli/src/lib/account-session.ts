/**
 * Account-level session handling shared by `xpod login` (password), `xpod pod` and `xpod auth`.
 *
 * - Turns typed account API failures from xpod-client into CLI errors with user-facing wording.
 * - Reuses a short-lived cached account session and remembers the account email, so a user who
 *   just signed in is not asked for the password again. Passwords are never stored.
 * - Issues CLI client credentials for a WebID and stores them as the active CLI identity.
 */
import {
  accountSessionStore as defaultAccountSessionStore,
  createAccountClientCredentials,
  getAccountDataResult,
  getSolidCredentialsPath,
  loginAccount,
  saveCredentials,
  type AccountApiFailure,
  type AccountData,
  type AccountSessionStore,
} from '@undefineds.co/xpod-client';
import { CliCommandError } from './output';
import { promptChoice, promptPassword, promptText } from './prompt';

function trimPeriod(text: string): string {
  return text.replace(/[.\s]+$/u, '');
}

/** Append the server-provided explanation (if any) to a sentence. */
function withServerDetail(sentence: string, failure: AccountApiFailure): string {
  const status = failure.status ? `HTTP ${failure.status}` : undefined;
  const detail = [failure.message ? trimPeriod(failure.message) : undefined, status].filter(Boolean).join(', ');
  return detail ? `${sentence} Server said: ${detail}.` : sentence;
}

/**
 * Map failures every account call shares (network, server error, bad response). Returns
 * undefined for HTTP rejections the caller must word for its own action.
 */
function commonAccountFailure(failure: AccountApiFailure, baseUrl: string): CliCommandError | undefined {
  if (failure.reason === 'network') {
    return new CliCommandError(
      'server_unreachable',
      `Cannot reach ${baseUrl}${failure.message ? ` (${trimPeriod(failure.message)})` : ''}. Check your network connection or pass --url <server-url>.`,
      1,
    );
  }
  if (failure.reason === 'server_error') {
    return new CliCommandError(
      'server_error',
      withServerDetail(`The server at ${baseUrl} hit an internal error. Try again later.`, failure),
      1,
      { status: failure.status },
    );
  }
  if (failure.reason === 'invalid_response') {
    return new CliCommandError(
      'invalid_server_response',
      `The server at ${baseUrl} returned an unexpected response${failure.message ? `: ${trimPeriod(failure.message)}.` : '.'} Is this an Xpod server?`,
      1,
    );
  }
  return undefined;
}

export function isCredentialRejection(failure: AccountApiFailure): boolean {
  return failure.reason === 'unauthorized' || failure.reason === 'forbidden' || failure.reason === 'bad_request';
}

/** CLI error for a failed email/password sign-in. */
export function signInFailureError(failure: AccountApiFailure, baseUrl: string, hint = ''): CliCommandError {
  const common = commonAccountFailure(failure, baseUrl);
  if (common) return common;
  const reason = failure.message ? trimPeriod(failure.message) : 'the email or password is incorrect';
  return new CliCommandError('auth_failed', `Sign-in failed for ${baseUrl}: ${reason}.${hint}`, 1, { status: failure.status });
}

/** CLI error for a failed Pod creation; a taken name asks the user to pick another. */
export function podCreateFailureError(failure: AccountApiFailure, baseUrl: string, podName: string): CliCommandError {
  const common = commonAccountFailure(failure, baseUrl);
  if (common) return common;
  if (failure.reason === 'conflict') {
    return new CliCommandError(
      'pod_name_taken',
      withServerDetail(
        `The Pod name "${podName}" is already taken on ${baseUrl}. Choose a different name: xpod pod create <another-name>.`,
        failure,
      ),
      1,
      { name: podName, status: failure.status },
    );
  }
  return new CliCommandError(
    'pod_create_failed',
    withServerDetail(`Failed to create Pod "${podName}".`, failure),
    1,
    { name: podName, status: failure.status },
  );
}

function formatWebIdList(webIds: readonly string[]): string {
  return webIds.map((id) => `  - ${id}`).join('\n');
}

export function webIdNotOwnedError(webId: string, webIds: readonly string[]): CliCommandError {
  const available = webIds.length > 0
    ? `\nIdentities on this account:\n${formatWebIdList(webIds)}\nRe-run with --web-id set to one of them.`
    : '\nThis account has no WebID yet; create a Pod first with `xpod pod create <name>`.';
  return new CliCommandError('webid_not_owned', `WebID ${webId} does not belong to this account.${available}`, 2, { webId, webIds });
}

/** CLI error for a failed client credential creation. */
export function credentialsFailureError(
  failure: AccountApiFailure,
  baseUrl: string,
  webId: string,
  accountWebIds?: readonly string[],
): CliCommandError {
  const common = commonAccountFailure(failure, baseUrl);
  if (common) return common;
  if (failure.reason === 'bad_request' && accountWebIds && !accountWebIds.includes(webId)) {
    return webIdNotOwnedError(webId, accountWebIds);
  }
  return new CliCommandError(
    'credentials_create_failed',
    withServerDetail(`Failed to create CLI client credentials for ${webId}.`, failure),
    1,
    { webId, status: failure.status },
  );
}

/** CLI error for a failed account read with an otherwise valid session. */
export function accountReadFailureError(failure: AccountApiFailure, baseUrl: string): CliCommandError {
  return commonAccountFailure(failure, baseUrl)
    ?? new CliCommandError('account_read_failed', withServerDetail(`Failed to read account information from ${baseUrl}.`, failure), 1);
}

/**
 * Pick the acting WebID among the account identities. An explicit WebID must belong to the
 * account; several identities prompt interactively or require --web-id.
 */
export async function selectAccountWebId(input: {
  accountWebIds: readonly string[];
  explicitWebId?: string;
  interactive: boolean;
  promptTextImpl?: (prompt: string) => Promise<string>;
  writeLine?: (line: string) => void;
}): Promise<string> {
  const webIds = input.accountWebIds;
  if (input.explicitWebId) {
    if (webIds.length > 0 && !webIds.includes(input.explicitWebId)) {
      throw webIdNotOwnedError(input.explicitWebId, webIds);
    }
    return input.explicitWebId;
  }
  if (webIds.length === 1 && webIds[0]) {
    return webIds[0];
  }
  if (webIds.length > 1) {
    if (input.interactive) {
      return promptChoice(
        '\nSelect account identity (WebID):',
        webIds.map((id) => ({ label: id, value: id })),
        0,
        'Identity',
        input.promptTextImpl,
        input.writeLine,
      );
    }
    throw new CliCommandError(
      'webid_ambiguous',
      `Multiple WebIDs are configured. Re-run with --web-id to select the acting identity:\n${formatWebIdList(webIds)}`,
      2,
      { webIds },
    );
  }
  throw new CliCommandError('webid_missing', 'No WebID found for this account. Specify --web-id explicitly.', 2);
}

export interface AccountSession {
  baseUrl: string;
  email: string;
  token: string;
  data: AccountData;
  /** True when a cached account session was reused instead of asking for the password. */
  reused: boolean;
}

export interface ResolveAccountSessionInput {
  baseUrl: string;
  email?: string;
  password?: string;
  /** Whether prompting is allowed (TTY and not --json). */
  interactive: boolean;
  writeLine?: (line: string) => void;
  promptTextImpl?: (prompt: string) => Promise<string>;
  promptPasswordImpl?: (prompt: string) => Promise<string>;
  loginImpl?: typeof loginAccount;
  getAccountDataImpl?: typeof getAccountDataResult;
  store?: AccountSessionStore;
}

/**
 * Get a signed-in account session for account-level commands.
 *
 * Order: explicit --password signs in fresh; otherwise a cached, unexpired session for this
 * server (and the same email, when --email is given) is reused; otherwise the user is asked for
 * the password, with the remembered email prefilled. A successful sign-in refreshes the cache.
 */
export async function resolveAccountSession(input: ResolveAccountSessionInput): Promise<AccountSession> {
  const { baseUrl } = input;
  const writeLine = input.writeLine ?? ((line: string) => console.log(line));
  const promptTextImpl = input.promptTextImpl ?? promptText;
  const promptPasswordImpl = input.promptPasswordImpl ?? promptPassword;
  const loginImpl = input.loginImpl ?? loginAccount;
  const getAccountDataImpl = input.getAccountDataImpl ?? getAccountDataResult;
  const store = input.store ?? defaultAccountSessionStore;

  const cached = store.load(baseUrl);
  const explicitEmail = input.email?.trim() || '';

  if (!input.password && cached.token && cached.email && (!explicitEmail || explicitEmail === cached.email)) {
    const data = await getAccountDataImpl(cached.token, baseUrl);
    if (data.ok) {
      return { baseUrl, email: cached.email, token: cached.token, data: data.value, reused: true };
    }
    if (data.reason !== 'unauthorized' && data.reason !== 'forbidden') {
      throw accountReadFailureError(data, baseUrl);
    }
    // The cached session was rejected: forget it and ask for the password.
    store.clear(baseUrl);
  }

  let email = explicitEmail;
  let password = input.password || '';
  if ((!email || !password) && !input.interactive) {
    throw new CliCommandError(
      'auth_required',
      'This account command needs a signed-in account session. Pass --email and --password in non-interactive mode, or run it once interactively.',
      2,
    );
  }

  if (!email) {
    writeLine(`Server: ${baseUrl}`);
    const remembered = cached.email;
    const answer = (await promptTextImpl(remembered ? `Email [${remembered}]: ` : 'Email: ')).trim();
    email = answer || remembered || '';
    if (!email) {
      throw new CliCommandError('missing_email', 'Email is required.', 2);
    }
  }
  if (!password) {
    password = await promptPasswordImpl(`Password for ${email}: `);
    if (!password) {
      throw new CliCommandError('missing_password', 'Password is required.', 2);
    }
  }

  const signedIn = await loginImpl(email, password, baseUrl);
  if (!signedIn.ok) {
    throw signInFailureError(signedIn, baseUrl);
  }
  const data = await getAccountDataImpl(signedIn.value, baseUrl);
  if (!data.ok) {
    throw accountReadFailureError(data, baseUrl);
  }
  store.save(baseUrl, { email, token: signedIn.value });
  return { baseUrl, email, token: signedIn.value, data: data.value, reused: false };
}

export interface IssueCliCredentialsInput {
  baseUrl: string;
  token: string;
  credentialsEndpoint: string;
  webId: string;
  podRoot?: string;
  credentialName?: string;
  /** Account WebIDs, used to explain a rejected WebID. */
  accountWebIds?: readonly string[];
  /** Create credentials but do not store them as the active CLI identity. */
  outputOnly?: boolean;
  createClientCredentialsImpl?: typeof createAccountClientCredentials;
  saveCredentialsImpl?: typeof saveCredentials;
}

export interface IssuedCliCredentials {
  clientId: string;
  credentialsPath?: string;
}

/** Create client credentials for a WebID and (unless outputOnly) make them the active CLI identity. */
export async function issueCliCredentials(input: IssueCliCredentialsInput): Promise<IssuedCliCredentials> {
  const createImpl = input.createClientCredentialsImpl ?? createAccountClientCredentials;
  const saveImpl = input.saveCredentialsImpl ?? saveCredentials;
  const created = await createImpl(input.token, input.credentialsEndpoint, input.webId, input.credentialName ?? 'xpod-cli');
  if (!created.ok) {
    throw credentialsFailureError(created, input.baseUrl, input.webId, input.accountWebIds);
  }
  if (input.outputOnly) {
    return { clientId: created.value.id };
  }
  saveImpl({
    url: input.baseUrl,
    webId: input.webId,
    podUrl: input.podRoot || undefined,
    authType: 'client_credentials',
    secrets: {
      clientId: created.value.id,
      clientSecret: created.value.secret ?? '',
    },
  });
  return { clientId: created.value.id, credentialsPath: getSolidCredentialsPath() };
}
