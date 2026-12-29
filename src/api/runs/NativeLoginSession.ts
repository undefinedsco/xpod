export const NATIVE_LOGIN_OWNER_REVIEW_MESSAGE = '旧授权已保留，未替换。请本人检查并处理现有登录后再重试；无需重新获取验证码。';

/** A permanent local conflict; safe to show without vendor output or storage paths. */
export class NativeLoginOwnerReviewRequiredError extends Error {
  constructor() {
    super(NATIVE_LOGIN_OWNER_REVIEW_MESSAGE);
    this.name = 'NativeLoginOwnerReviewRequiredError';
  }
}

import type { AgentProcessLaunch } from './AgentProcessSupervisor';

/** Program-owned shape of an official login that prints a link and exchanges a one-time code. */
export type NativeRemoteLoginSpec = {
  /** Only a link starting with one of these is ever shown to the owner. */
  readonly urlPrefixes: readonly string[];
} & ({
  /** The login page shows a code for the client. This is what the client prints when it refuses one and waits for another. */
  readonly codeRejectedText: string;
} | {
  /** The client shows a code for the login page, captured by the first group, and then finishes by itself. */
  readonly shownCode: RegExp;
});

export type NativeLoginCodeResult = 'accepted' | 'invalid' | 'failed';

/** One running official login. The account password and the resulting credential never leave the client. */
export interface NativeLoginSession {
  readonly url: string;
  /** Set when the owner enters this code on the login page; nothing is submitted here then. */
  readonly userCode?: string;
  /** Settles when the client exits: true only after its own status confirmed the login. */
  readonly finished: Promise<boolean>;
  submit(code: string): Promise<NativeLoginCodeResult>;
  /** The owner says they entered the shown code; gives the client a moment to notice, then ends it. */
  settle(): Promise<NativeLoginCodeResult>;
  close(): Promise<void>;
}

const OUTPUT_LIMIT = 64 * 1024;
const URL_TIMEOUT_MS = 60_000;
const SUBMIT_TIMEOUT_MS = 60_000;
const CODE_LIMIT = 2_048;

/** A code is one printable token, so it can never add a second line to the client's input. */
export function isNativeLoginCode(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= CODE_LIMIT && /^[\x21-\x7e]+$/u.test(value);
}

/**
 * Follow an already launched official login over its pipes.
 *
 * Client output is held in memory only for this call and is never logged or
 * returned; the only values taken from it are the declared login link and code.
 */
export async function openNativeLoginSession(input: {
  launch: AgentProcessLaunch;
  spec: NativeRemoteLoginSpec;
  /** Reads the official status in the same native home; throws when the login is unconfirmed. */
  confirm(): Promise<void>;
  signal: AbortSignal;
  urlTimeoutMs?: number;
  submitTimeoutMs?: number;
}): Promise<NativeLoginSession> {
  const { launch, spec, signal } = input;
  const { stdin, stdout, stderr } = launch.child;
  let output = '';
  let exited = false;
  let notify = () => undefined as void;
  let stopping: Promise<unknown> | undefined;
  const stop = () => stopping ??= launch.terminate().catch(() => undefined);
  const onData = (chunk: Buffer | string): void => {
    output += chunk.toString();
    if (output.length > OUTPUT_LIMIT) void stop();
    notify();
  };
  const onAbort = () => { void stop(); };
  stdout?.on('data', onData);
  stderr?.on('data', onData);
  // The client may exit while a code is being written.
  stdin?.on('error', () => undefined);
  signal.addEventListener('abort', onAbort, { once: true });
  if (signal.aborted) onAbort();

  const finished = launch.completed
    .then(async ({ code }) => {
      if (code !== 0 || stopping) return false;
      await input.confirm();
      return !signal.aborted && !stopping;
    })
    .catch(() => false)
    .finally(() => {
      exited = true;
      signal.removeEventListener('abort', onAbort);
      stdout?.off('data', onData);
      stderr?.off('data', onData);
      notify();
    });

  /** Re-evaluates on every output chunk; undefined when the client ends or time runs out first. */
  const waitFor = async <T>(read: () => T | undefined, timeoutMs: number): Promise<T | undefined> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<T | undefined>(resolve => {
        const check = () => {
          const value = read();
          if (value !== undefined || exited) resolve(value);
        };
        notify = check;
        timer = setTimeout(() => resolve(undefined), timeoutMs);
        check();
      });
    } finally {
      clearTimeout(timer);
      notify = () => undefined;
    }
  };
  const close = async (): Promise<void> => {
    if (!exited) await stop();
    await finished;
  };

  const offer = await waitFor(() => loginOffer(output, spec), input.urlTimeoutMs ?? URL_TIMEOUT_MS);
  if (!offer || !stdin) {
    await close();
    throw new Error('The official login did not offer a sign-in link');
  }

  const settle = async (): Promise<NativeLoginCodeResult> => {
    await waitFor(() => undefined, input.submitTimeoutMs ?? SUBMIT_TIMEOUT_MS);
    if (!exited) await stop();
    return await finished ? 'accepted' : 'failed';
  };

  return {
    ...offer, finished, close, settle,
    async submit(code) {
      if (!('codeRejectedText' in spec)) return 'failed';
      if (!isNativeLoginCode(code)) return 'invalid';
      if (exited || stopping) return await finished ? 'accepted' : 'failed';
      const offset = output.length;
      stdin.write(`${code}\n`);
      const rejected = await waitFor(
        () => output.includes(spec.codeRejectedText, offset) || undefined, input.submitTimeoutMs ?? SUBMIT_TIMEOUT_MS);
      if (rejected && !exited) return 'invalid';
      if (!exited) await stop();
      return await finished ? 'accepted' : 'failed';
    },
  };
}

function loginOffer(output: string, spec: NativeRemoteLoginSpec): Pick<NativeLoginSession, 'url' | 'userCode'> | undefined {
  // Clients color their output even without a terminal.
  const text = output.replace(/\x1b\[[0-9;]*m/gu, '');
  const url = loginUrl(text, spec);
  if (!url || !('shownCode' in spec)) return url ? { url } : undefined;
  // The line break proves the code was printed completely.
  const userCode = spec.shownCode.exec(text.slice(0, text.lastIndexOf('\n') + 1))?.[1];
  return userCode ? { url, userCode } : undefined;
}

function loginUrl(output: string, spec: NativeRemoteLoginSpec): string | undefined {
  // The trailing whitespace proves the link was printed completely.
  for (const [ , candidate ] of output.matchAll(/(https:\/\/[\x21-\x7e]+)(?=\s)/gu)) {
    if (spec.urlPrefixes.some(prefix => candidate.startsWith(prefix))) return candidate;
  }
  return undefined;
}
