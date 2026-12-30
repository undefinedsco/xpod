import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { getLoggerFor } from 'global-logger-factory';
import {
  sha256File, type AgentProcessLaunch, type AgentProcessPolicy, type AgentProcessSupervisor,
} from './AgentProcessSupervisor';
import {
  GIT_ENV_NAMES, GitFailure, gitCommandArgs, safeGitEnv, type TrustedGitRequest, type TrustedGitRunner,
} from './WorkCopyGit';

const logger = getLoggerFor('SandboxedGitRunner');

/** The reviewed git a sandboxed run starts: where it is, its bytes, and the line it reports for `--version`. */
export interface PinnedGit {
  executable: string;
  sha256: string;
  version: string;
}

/**
 * Runs the git checks of a work copy inside the system sandbox: no network, the copy readable but never
 * writable, and the only place it may write is the private directory of this one run. A hostile copy that
 * still found a way to make git execute something would run there instead of with the owner's rights.
 */
export class SandboxedGitRunner implements TrustedGitRunner {
  public readonly isolation = 'os-sandbox' as const;

  private constructor(
    private readonly supervisor: Pick<AgentProcessSupervisor, 'launch'>,
    private readonly root: string,
    private readonly git: PinnedGit,
  ) {}

  /** Pins the host's git once. Returns undefined when this host has no usable sandbox or no git. */
  public static async create(input: {
    supervisor: Pick<AgentProcessSupervisor, 'launch'> & Partial<Pick<AgentProcessSupervisor, 'getCapability'>>;
    /** The managed work copy root; its `inspect/` and `home/` directories hold the sandboxed runs. */
    root: string;
  }): Promise<SandboxedGitRunner | undefined> {
    if (input.supervisor.getCapability && !input.supervisor.getCapability().supported) return undefined;
    try {
      const executable = await findExecutable('git');
      if (!executable) return undefined;
      const real = await realpath(executable);
      const { stdout } = await promisify(execFile)(real, [ '--version' ], { encoding: 'utf8', timeout: 15_000, env: { PATH: process.env.PATH } });
      const version = stdout.split('\n')[0]?.trim();
      if (!version) return undefined;
      return new SandboxedGitRunner(input.supervisor, input.root, { executable: real, sha256: sha256File(real), version });
    } catch (error) {
      logger.warn(`Sandboxed git is not available: ${String(error)}`);
      return undefined;
    }
  }

  public async run(request: TrustedGitRequest): Promise<string> {
    const sessions = path.join(this.root, 'home');
    const sessionDir = path.join(sessions, `git-${randomUUID()}`);
    await mkdir(sessionDir, { mode: 0o700, recursive: true });
    try {
      const policy: AgentProcessPolicy = {
        descriptor: {
          id: 'git-check', executable: this.git.executable, sha256: this.git.sha256,
          version: { args: [ '--version' ], expected: this.git.version },
          args: gitCommandArgs(request.args, { trusted: { gitDir: request.gitDir, workTree: request.workTree } }),
        },
        workdir: request.holder,
        sessionDir,
        bindings: { workspaceRoot: path.join(this.root, 'inspect'), sessionRoot: sessions },
        env: { PATH: '/usr/bin:/bin', ...safeGitEnv(sessionDir), ...request.env },
        envAllowlist: GIT_ENV_NAMES,
        readOnlyPaths: [ request.workTree ],
        isolateNetwork: true,
      };
      const launch = await this.supervisor.launch(policy);
      if (launch.status === 'blocked') {
        logger.warn(`Sandboxed git was refused (${launch.code}): ${launch.message}`);
        throw new GitFailure(request.args[0] ?? '', null, `sandbox refused: ${launch.code}`);
      }
      return await collect(launch, request);
    } finally {
      await rm(sessionDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

async function collect(launch: AgentProcessLaunch, request: TrustedGitRequest): Promise<string> {
  const { child } = launch;
  const limit = request.maxBuffer ?? 64 * 1024 * 1024;
  const timer = setTimeout(() => { void launch.terminate('SIGKILL'); }, 10 * 60_000);
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    if (request.input !== undefined) {
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(request.input);
    } else {
      child.stdin?.end();
    }
    if (request.outputFile) {
      await pipeline(child.stdout!, createWriteStream(request.outputFile, { mode: 0o600 }));
    } else {
      for await (const chunk of child.stdout! as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > limit) {
          await launch.terminate('SIGKILL');
          throw new GitFailure(request.args[0] ?? '', null, 'output too large');
        }
        chunks.push(chunk);
      }
    }
    const { code } = await launch.completed;
    if (code !== 0) throw new GitFailure(request.args[0] ?? '', code, launch.readStderr());
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    clearTimeout(timer);
    await launch.terminate('SIGKILL').catch(() => undefined);
  }
}

async function findExecutable(name: string): Promise<string | undefined> {
  const { access, constants } = await import('node:fs/promises');
  for (const directory of (process.env.PATH ?? '').split(path.delimiter).filter(path.isAbsolute)) {
    const candidate = path.join(directory, name);
    if (await access(candidate, constants.X_OK).then(() => true, () => false)) return candidate;
  }
  return undefined;
}
