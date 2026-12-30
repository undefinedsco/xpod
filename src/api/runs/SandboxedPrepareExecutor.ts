import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { getLoggerFor } from 'global-logger-factory';
import type { AgentProcessLaunch, AgentProcessPolicy, AgentProcessSupervisor } from './AgentProcessSupervisor';
import type { PrepareCommandExecutor } from './ManagedWorkCopies';
import { WorkCopyError } from './WorkCopyErrors';
import type { WorkCopyRepositoryLookup } from './WorkCopyRepositoryRegistry';

const logger = getLoggerFor('SandboxedPrepareExecutor');

export const PREPARE_TIMEOUT_MS = 15 * 60_000;
const SYSTEM_PATH = '/usr/bin:/bin';

export interface SandboxedPrepareExecutorOptions {
  supervisor: Pick<AgentProcessSupervisor, 'launch'> & Partial<Pick<AgentProcessSupervisor, 'getCapability'>>;
  /** The managed work copy root: copies live in `copies/`, the dedicated caches in `prepare-cache/`. */
  root: string;
  repositories: WorkCopyRepositoryLookup;
  timeoutMs?: number;
}

/**
 * Runs a repository's registered prepare command in a new copy inside the system sandbox, or not at all.
 *
 * The command comes only from the owner's registration, pinned by the bytes and the version of its program.
 * It may write the copy and one cache directory dedicated to its repository, and it may use the network
 * (installing dependencies needs it); everything else of the machine is hidden: other directories, the
 * Pod login, and every harness's sign-in directory. Its environment is a short allow list, so no
 * credential of this process is passed on. When no sandbox can be certified the command is not run.
 */
export class SandboxedPrepareExecutor implements PrepareCommandExecutor {
  private readonly timeoutMs: number;

  public constructor(private readonly options: SandboxedPrepareExecutorOptions) {
    this.timeoutMs = options.timeoutMs ?? PREPARE_TIMEOUT_MS;
  }

  public async run(input: { argv: readonly string[]; cwd: string; repository: string; copyId: string }): Promise<{ exitCode: number }> {
    const { supervisor, root } = this.options;
    const unavailable = (reason: string): never => {
      logger.warn(`Prepare command for ${input.copyId} was not run: ${reason}`);
      throw new WorkCopyError('prepare_command_unavailable', 'No sandbox is available to run the prepare command', input.copyId);
    };
    const pin = this.options.repositories.get(input.repository)?.prepareExecutable;
    const [ program, ...args ] = input.argv;
    if (!pin || !program || !path.isAbsolute(program)) return unavailable('the program is not pinned');
    if (supervisor.getCapability && !supervisor.getCapability().supported) return unavailable('no sandbox on this host');

    const cache = path.join(root, 'prepare-cache', createHash('sha256').update(input.repository).digest('hex').slice(0, 16));
    await mkdir(cache, { recursive: true, mode: 0o700 });
    const sessions = path.join(root, 'prepare-cache');
    const policy: AgentProcessPolicy = {
      descriptor: {
        id: 'prepare-command', executable: program, sha256: pin.sha256,
        version: { args: pin.versionArgs, expected: pin.version }, args,
      },
      workdir: input.cwd,
      sessionDir: cache,
      bindings: { workspaceRoot: path.join(root, 'copies'), sessionRoot: sessions },
      env: {
        PATH: `${path.dirname(program)}:${SYSTEM_PATH}`, HOME: cache, TMPDIR: path.join(cache, 'tmp'), CI: '1', LC_ALL: 'C',
        XDG_CACHE_HOME: path.join(cache, '.cache'),
      },
      readOnlyPaths: [ path.dirname(program) ],
      // Installing dependencies needs the network; this is the one launch of a copy that gets it.
      isolateNetwork: false,
    };
    const launch = await supervisor.launch(policy);
    if (launch.status === 'blocked') return unavailable(`the sandbox refused (${launch.code}): ${launch.message}`);
    return { exitCode: await this.wait(launch, input.copyId) };
  }

  /** Waits for the command, ends it at the timeout, and removes every process it left behind. */
  private async wait(launch: AgentProcessLaunch, copyId: string): Promise<number> {
    launch.child.stdout?.resume();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void launch.terminate('SIGKILL');
    }, this.timeoutMs);
    try {
      const { code } = await launch.completed;
      if (timedOut) logger.warn(`Prepare command for ${copyId} timed out`);
      else if (code !== 0) logger.warn(`Prepare command for ${copyId} ended with ${String(code)}: ${launch.readStderr().slice(-400)}`);
      return timedOut ? 124 : code ?? 1;
    } finally {
      clearTimeout(timer);
      // The program may have left children running in its process group.
      try {
        process.kill(-launch.pid, 'SIGKILL');
      } catch {
        // The group is already gone.
      }
    }
  }
}
