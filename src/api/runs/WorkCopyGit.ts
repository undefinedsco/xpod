import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

/**
 * Running git the same way everywhere work copies are involved: with a fixed safety configuration, no
 * global or system configuration, no hooks, no prompts, and an environment that is built here instead of
 * inherited.
 */
export interface GitRunOptions {
  cwd: string;
  /** The home directory git sees; always a private directory of the caller, never the owner's. */
  home: string;
  /** Allows the `file` protocol, for the one clone that reads the registered source repository. */
  allowFile?: boolean;
  ceiling?: string;
  maxBuffer?: number;
  /** Runs against a git directory the caller built, instead of the repository found from `cwd`. */
  trusted?: { gitDir: string; workTree: string };
  env?: Record<string, string>;
  /** Written to the standard input of git. */
  input?: string | Buffer;
  /** Streams this file to the standard input of git. */
  inputFile?: string;
  /** Sends the standard output to this file instead of returning it. */
  outputFile?: string;
  timeoutMs?: number;
}

/** The `-c` settings every git run starts with, whatever it is for. */
export function safeGitArgs(allowFile = false): string[] {
  return [
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'credential.helper=', '-c', 'http.proxy=',
    '-c', 'https.proxy=', '-c', 'core.sshCommand=false', '-c', 'core.askPass=', '-c', 'filter.lfs.process=',
    '-c', 'filter.lfs.smudge=', '-c', 'filter.lfs.required=false', '-c', 'protocol.allow=never',
    '-c', `protocol.file.allow=${allowFile ? 'always' : 'never'}`, '-c', 'gc.auto=0', '-c', 'maintenance.auto=false',
    '-c', 'core.quotepath=off', '-c', 'core.alternateRefsCommand=', '-c', 'core.attributesFile=/dev/null',
    '-c', 'core.excludesFile=/dev/null', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false',
    '--no-optional-locks',
  ];
}

/** The fixed part of the environment of a git run. */
export function safeGitEnv(home: string): Record<string, string> {
  return {
    HOME: home,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
    LC_ALL: 'C',
  };
}

/** The names `safeGitEnv` and the callers' own additions use; a sandbox lists them as reviewed. */
export const GIT_ENV_NAMES: readonly string[] = [
  'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_ATTR_NOSYSTEM', 'GIT_TERMINAL_PROMPT', 'GIT_OPTIONAL_LOCKS',
  'GIT_NO_REPLACE_OBJECTS', 'GIT_NO_LAZY_FETCH', 'GIT_CEILING_DIRECTORIES', 'GIT_INDEX_FILE',
  'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_AUTHOR_DATE', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_COMMITTER_DATE',
];

/** `git <safe settings> [--git-dir --work-tree] <args>` as one argument list. */
export function gitCommandArgs(args: string[], options: Pick<GitRunOptions, 'allowFile' | 'trusted'>): string[] {
  return [
    ...safeGitArgs(options.allowFile),
    ...(options.trusted ? [ `--git-dir=${options.trusted.gitDir}`, `--work-tree=${options.trusted.workTree}` ] : []),
    ...args,
  ];
}

export class GitFailure extends Error {
  constructor(command: string, readonly exitCode: number | null, readonly stderr: string) {
    super(`git ${command} failed`);
    this.name = 'GitFailure';
  }
}

/** Runs the host's git. Rejects with a GitFailure that carries the exit code; the output goes to the caller's log only. */
export async function runHostGit(args: string[], options: GitRunOptions): Promise<string> {
  const env = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    ...safeGitEnv(options.home),
    ...(options.ceiling && { GIT_CEILING_DIRECTORIES: options.ceiling }),
    ...options.env,
  };
  const child = spawn('git', gitCommandArgs(args, options), {
    cwd: options.cwd, env, stdio: [ options.input === undefined && !options.inputFile ? 'ignore' : 'pipe', 'pipe', 'pipe' ],
  });
  const limit = options.maxBuffer ?? 64 * 1024 * 1024;
  const timer = setTimeout(() => child.kill('SIGKILL'), options.timeoutMs ?? 10 * 60_000);
  const chunks: Buffer[] = [];
  let size = 0;
  let stderr = '';
  child.stderr!.on('data', (chunk: Buffer) => { if (stderr.length < 8192) stderr += chunk.toString('utf8'); });
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => resolve(code));
  });
  if (options.input !== undefined) {
    child.stdin!.on('error', () => undefined);
    child.stdin!.end(options.input);
  } else if (options.inputFile) {
    child.stdin!.on('error', () => undefined);
    createReadStream(options.inputFile).on('error', () => child.kill('SIGKILL')).pipe(child.stdin!);
  }
  try {
    if (options.outputFile) {
      await pipeline(child.stdout!, createWriteStream(options.outputFile, { mode: 0o600 }));
    } else {
      for await (const chunk of child.stdout! as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > limit) {
          child.kill('SIGKILL');
          throw new GitFailure(args[0] ?? '', null, 'output too large');
        }
        chunks.push(chunk);
      }
    }
    const code = await closed;
    if (code !== 0) throw new GitFailure(args[0] ?? '', code, stderr);
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    clearTimeout(timer);
  }
}

/** One git run against a git directory that was built from a copy's data, with the copy as its work tree. */
export interface TrustedGitRequest {
  args: string[];
  gitDir: string;
  /** The copy. It is only ever read. */
  workTree: string;
  /** The private directory this run may write: the git directory above, the index and the output. */
  holder: string;
  env?: Record<string, string>;
  input?: string | Buffer;
  outputFile?: string;
  maxBuffer?: number;
}

/**
 * Where git is run against a copy. The copy is untrusted: its files and objects are parsed by this git, so
 * where this runs decides what a hostile copy could do to the machine.
 */
export interface TrustedGitRunner {
  run(request: TrustedGitRequest): Promise<string>;
  /** Which kind of isolation this run has; reported so an owner can tell. */
  readonly isolation: 'host' | 'os-sandbox';
}

/** Runs git directly on the host. Only the trusted git directory, built outside the copy, protects it. */
export class HostTrustedGitRunner implements TrustedGitRunner {
  public readonly isolation = 'host' as const;

  public constructor(private readonly home: string) {}

  public run(request: TrustedGitRequest): Promise<string> {
    return runHostGit(request.args, {
      cwd: request.holder, home: this.home, trusted: { gitDir: request.gitDir, workTree: request.workTree },
      env: request.env, input: request.input, outputFile: request.outputFile, maxBuffer: request.maxBuffer,
    });
  }
}

export function insideDirectory(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}
