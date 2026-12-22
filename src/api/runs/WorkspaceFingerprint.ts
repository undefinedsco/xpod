import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);

const GIT_TIMEOUT_MS = 10_000;
const GIT_MAX_BUFFER = 256 * 1024 * 1024;
const MAX_STATTED_PATHS = 2_000;
const MAX_SCANNED_FILES = 5_000;
const MAX_SCAN_MS = 3_000;
const SKIPPED_DIRECTORIES = new Set(['.git', 'node_modules']);

/** The local directory of a `file://` workspace reference, if it is one. */
export function localWorkspaceDirectory(workspace: string): string | undefined {
  try {
    const url = new URL(workspace);
    return url.protocol === 'file:' ? fileURLToPath(url) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A hash of the workspace's change state, or `undefined` when it cannot be
 * judged (too large, too slow, unreadable). Only the digest leaves this
 * function: never paths, file text or diff output.
 *
 * A Git workspace hashes `git status` and the content diff against HEAD, plus
 * size and mtime of the listed paths, so untracked edits count. Anything else
 * gets a bounded mtime scan. Git runs without external diff, textconv or
 * fsmonitor programs, since the workspace's own configuration must not run code.
 */
export async function fingerprintWorkspace(directory: string): Promise<string | undefined> {
  try {
    return existsSync(path.join(directory, '.git'))
      ? await gitFingerprint(directory)
      : await scanFingerprint(directory);
  } catch {
    return undefined;
  }
}

async function git(directory: string, args: string[]): Promise<string> {
  const { stdout } = await run('git', [
    '-C', directory, '-c', 'core.fsmonitor=false', '-c', 'core.pager=cat', ...args,
  ], {
    timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER, encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
  });
  return stdout;
}

async function gitFingerprint(directory: string): Promise<string> {
  const status = await git(directory, ['status', '--porcelain=v2', '-z', '--untracked-files=all']);
  let diff = '';
  try {
    diff = await git(directory, ['diff', 'HEAD', '--no-ext-diff', '--no-textconv', '--no-color']);
  } catch {
    // A repository without commits has no HEAD; the status and stats still apply.
  }
  const hash = createHash('sha256').update(status).update('\0').update(diff);
  // Porcelain v2 records end in the path; only entries with one are statted.
  const paths = status.split('\0').map(entry => entry.split(' ').slice(-1)[0] ?? '').filter(Boolean);
  if (paths.length > MAX_STATTED_PATHS) throw new Error('too many changed paths');
  for (const relative of paths) {
    try {
      const info = await stat(path.join(directory, relative));
      hash.update(`\0${relative}:${info.size}:${info.mtimeMs}`);
    } catch {
      hash.update(`\0${relative}:gone`);
    }
  }
  return hash.digest('hex');
}

async function scanFingerprint(directory: string): Promise<string> {
  const deadline = Date.now() + MAX_SCAN_MS;
  const hash = createHash('sha256');
  let files = 0;
  const walk = async (current: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      if (Date.now() > deadline || files > MAX_SCANNED_FILES) throw new Error('workspace too large to scan');
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name)) await walk(full);
      } else if (entry.isFile()) {
        files += 1;
        const info = await stat(full);
        hash.update(`${path.relative(directory, full)}:${info.size}:${info.mtimeMs}\0`);
      }
    }
  };
  await walk(directory);
  return hash.digest('hex');
}
