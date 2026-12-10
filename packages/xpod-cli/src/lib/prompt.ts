/**
 * CLI prompt utilities for interactive input, choices, and secure password entry.
 */

import { createInterface } from 'readline';
import { stdin as input, stdout as output } from 'process';

/**
 * Prompt for password input (masked with `*`).
 */
export async function promptPassword(prompt: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input, output });
    const stdin = process.stdin as NodeJS.ReadStream & {
      isRaw?: boolean;
      setRawMode?: (mode: boolean) => void;
    };
    const originalRawMode = Boolean(stdin.isRaw);
    if (stdin.setRawMode) {
      stdin.setRawMode(true);
    }

    let password = '';
    let settled = false;

    const finish = (value: string) => {
      if (settled) return;
      settled = true;
      stdin.off('data', onData);
      stdin.pause();
      if (stdin.setRawMode) {
        stdin.setRawMode(originalRawMode);
      }
      output.write('\n');
      rl.close();
      resolve(value);
    };

    const onData = (char: Buffer) => {
      const text = char.toString('utf8');
      for (const c of text) {
        if (c === '\n' || c === '\r' || c === '\u0004') {
          finish(password);
          return;
        }
        if (c === '\u0003') {
          stdin.off('data', onData);
          if (stdin.setRawMode) {
            stdin.setRawMode(originalRawMode);
          }
          output.write('\n');
          rl.close();
          process.exit(130);
        }
        if (c === '\u007f' || c === '\b') {
          if (password.length > 0) {
            password = password.slice(0, -1);
            output.write('\b \b');
          }
          continue;
        }
        // Skip non-printable control characters.
        if (c < ' ') continue;
        password += c;
        output.write('*');
      }
    };

    output.write(prompt);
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
