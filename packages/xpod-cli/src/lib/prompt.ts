/**
 * CLI prompt utilities for interactive input, choices, and secure password entry.
 */

import { createInterface } from 'readline';
import { stdin as input, stdout as output } from 'process';

export interface PromptPasswordStreams {
  stdin?: NodeJS.ReadStream & {
    isTTY?: boolean;
    isRaw?: boolean;
    setRawMode?: (mode: boolean) => void;
  };
  stdout?: Pick<NodeJS.WriteStream, 'write'>;
  onInterrupt?: () => void;
}

/**
 * Prompt for password input (masked with `*` on TTY without echoing plaintext).
 */
export async function promptPassword(
  prompt: string,
  streams: PromptPasswordStreams = {},
): Promise<string> {
  const stdin = streams.stdin ?? (process.stdin as NodeJS.ReadStream & {
    isTTY?: boolean;
    isRaw?: boolean;
    setRawMode?: (mode: boolean) => void;
  });
  const stdout = streams.stdout ?? output;

  // Non-TTY fallback (e.g. piped stdin): never attach `output` to readline so plaintext is never echoed.
  if (!stdin.isTTY || typeof stdin.setRawMode !== 'function') {
    return new Promise((resolve) => {
      stdout.write(prompt);
      const rl = createInterface({ input: stdin, terminal: false });
      let settled = false;
      const done = (line: string) => {
        if (settled) return;
        settled = true;
        rl.close();
        stdout.write('\n');
        resolve(line.replace(/\r$/, ''));
      };
      rl.once('line', done);
      rl.once('close', () => done(''));
    });
  }

  return new Promise((resolve) => {
    const originalRawMode = Boolean(stdin.isRaw);
    stdin.setRawMode!(true);

    let password = '';
    let settled = false;

    const cleanup = () => {
      stdin.off('data', onData);
      stdin.pause();
      try {
        stdin.setRawMode!(originalRawMode);
      } catch {
        // Ignore if stream closed before restore.
      }
    };

    const finish = (value: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      stdout.write('\n');
      resolve(value);
    };

    const onData = (char: Buffer | string) => {
      const text = typeof char === 'string' ? char : char.toString('utf8');
      for (const c of text) {
        if (c === '\n' || c === '\r' || c === '\u0004') {
          finish(password);
          return;
        }
        if (c === '\u0003') {
          settled = true;
          cleanup();
          stdout.write('\n');
          if (streams.onInterrupt) {
            streams.onInterrupt();
            resolve('');
            return;
          }
          process.exit(130);
        }
        if (c === '\u007f' || c === '\b') {
          if (password.length > 0) {
            password = password.slice(0, -1);
            stdout.write('\b \b');
          }
          continue;
        }
        // Skip non-printable control characters.
        if (c < ' ') continue;
        password += c;
        stdout.write('*');
      }
    };

    stdout.write(prompt);
    stdin.resume();
    stdin.on('data', onData);
  });
}

/**
 * Prompt for visible text input.
 */
export async function promptText(prompt: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input, output });

    rl.question(prompt, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

export interface PromptChoiceOption<T> {
  label: string;
  detail?: string;
  value: T;
}

/**
 * Display a numbered choice list and return the chosen value (Enter picks defaultIndex).
 */
export async function promptChoice<T>(
  heading: string,
  options: readonly PromptChoiceOption<T>[],
  defaultIndex = 0,
  promptLabel = 'Choice',
  promptFn: (prompt: string) => Promise<string> = promptText,
  writeLine: (line: string) => void = (line) => console.log(line),
): Promise<T> {
  if (options.length === 0) {
    throw new Error('At least one choice is required');
  }
  const safeDefault = Math.max(0, Math.min(options.length - 1, defaultIndex));
  writeLine(heading);
  for (let i = 0; i < options.length; i += 1) {
    const opt = options[i]!;
    const suffix = i === safeDefault ? ' (default)' : '';
    const detail = opt.detail ? `  ${opt.detail}` : '';
    writeLine(`  ${i + 1}) ${opt.label}${detail}${suffix}`);
  }

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const raw = (await promptFn(`${promptLabel} [${safeDefault + 1}]: `)).trim();
    if (!raw) {
      return options[safeDefault]!.value;
    }
    const parsed = Number.parseInt(raw, 10);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= options.length && String(parsed) === raw) {
      return options[parsed - 1]!.value;
    }
    writeLine(`Please enter a number between 1 and ${options.length}.`);
  }
  return options[safeDefault]!.value;
}

/**
 * Prompt a yes/no confirmation question.
 */
export async function promptConfirm(
  question: string,
  defaultYes = true,
  promptFn: (prompt: string) => Promise<string> = promptText,
): Promise<boolean> {
  const hint = defaultYes ? '[Y/n]' : '[y/N]';
  const raw = (await promptFn(`${question} ${hint}: `)).trim().toLowerCase();
  if (!raw) return defaultYes;
  if (raw === 'y' || raw === 'yes') return true;
  if (raw === 'n' || raw === 'no') return false;
  return defaultYes;
}
