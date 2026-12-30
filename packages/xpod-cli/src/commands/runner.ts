import { accessSync, constants, existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { CommandModule } from 'yargs';
import type { ModuleStore } from '../module-store';
import { writeJsonResult } from '../lib/output';

export const RUNNER_ACP_CLIS = ['agy', 'claude', 'codex', 'codebuddy', 'dsh'] as const;
export type RunnerAcpCli = typeof RUNNER_ACP_CLIS[number];

export interface RunnerHarnessStatus {
  id: 'pi' | RunnerAcpCli;
  runner: string;
  kind: 'builtin' | 'acp';
  detected: boolean;
  executable?: string;
}

export interface RunnerStatusResult {
  mode: 'runner';
  active: boolean;
  pid: number | null;
  deviceId: string | null;
  dataDir: string;
  cloudUrl: string | null;
  cssRequired: false;
  cssStarted: false;
  localPodStorage: false;
  listenPort: number | null;
  pairingActive: boolean;
  lastPairingSyncAt: string | null;
  lastPairingError: string | null;
  startedAt: string | null;
  updatedAt: string | null;
  harnesses: RunnerHarnessStatus[];
}

interface PersistedRunnerState {
  active?: unknown;
  pid?: unknown;
  deviceId?: unknown;
  cloudUrl?: unknown;
  listenPort?: unknown;
  pairingActive?: unknown;
  lastPairingSyncAt?: unknown;
  lastPairingError?: unknown;
  startedAt?: unknown;
  updatedAt?: unknown;
}

export function defaultRunnerDataDir(): string {
  return path.join(homedir(), '.xpod', 'runner');
}

/**
 * Probe local ACP CLIs on PATH without executing them or reading secrets.
 * Pure Node stdlib: requires neither `css` nor `api` modules to be installed.
 */
export function probeLocalRunnerHarnesses(pathEnv: string | undefined = process.env.PATH): RunnerHarnessStatus[] {
  const dirs = (pathEnv ?? '').split(path.delimiter).filter(dir => path.isAbsolute(dir));
  const findExecutable = (name: string): string | undefined => {
    for (const dir of dirs) {
      const candidate = path.join(dir, name);
      try {
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        // continue scanning PATH
      }
    }
    return undefined;
  };
  return [
    { id: 'pi', runner: 'pi:pi', kind: 'builtin', detected: true },
    ...RUNNER_ACP_CLIS.map((id): RunnerHarnessStatus => {
      const executable = findExecutable(id);
      return {
        id,
        runner: `acp:${id}`,
        kind: 'acp',
        detected: Boolean(executable),
        ...(executable ? { executable } : {}),
      };
    }),
  ];
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readTrimmedFile(filePath: string): string | null {
  try {
    if (!existsSync(filePath)) return null;
    const value = readFileSync(filePath, 'utf8').trim();
    return value || null;
  } catch {
    return null;
  }
}

function readPersistedState(dataDir: string): PersistedRunnerState | null {
  const raw = readTrimmedFile(path.join(dataDir, 'runner.json'));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as PersistedRunnerState
      : null;
  } catch {
    return null;
  }
}

/**
 * Inspect headless runner status without writing to disk or requiring local CSS / `xpod start`.
 */
export function readRunnerStatus(
  dataDir = defaultRunnerDataDir(),
  options: { pathEnv?: string } = {},
): RunnerStatusResult {
  const resolvedDir = path.resolve(dataDir);
  const state = readPersistedState(resolvedDir);
  const persistedPid = typeof state?.pid === 'number' && Number.isInteger(state.pid) ? state.pid : null;
  const active = Boolean(state?.active === true && persistedPid !== null && isProcessAlive(persistedPid));
  const deviceId = process.env.XPOD_NODE_ID?.trim()
    || readTrimmedFile(path.join(resolvedDir, '.device-id'))
    || (typeof state?.deviceId === 'string' && state.deviceId.trim() ? state.deviceId.trim() : null);
  return {
    mode: 'runner',
    active,
    pid: active ? persistedPid : null,
    deviceId,
    dataDir: resolvedDir,
    cloudUrl: typeof state?.cloudUrl === 'string' ? state.cloudUrl : null,
    cssRequired: false,
    cssStarted: false,
    localPodStorage: false,
    listenPort: active && typeof state?.listenPort === 'number' ? state.listenPort : null,
    pairingActive: active && state?.pairingActive === true,
    lastPairingSyncAt: typeof state?.lastPairingSyncAt === 'string' ? state.lastPairingSyncAt : null,
    lastPairingError: typeof state?.lastPairingError === 'string' ? state.lastPairingError : null,
    startedAt: typeof state?.startedAt === 'string' ? state.startedAt : null,
    updatedAt: typeof state?.updatedAt === 'string' ? state.updatedAt : null,
    harnesses: probeLocalRunnerHarnesses(options.pathEnv),
  };
}

/** Build the argv forwarded to the `api` module (never `css` or `afs`). */
export function buildRunnerModuleArgs(options: {
  cloud?: string;
  data?: string;
  deviceId?: string;
  port?: number;
  foreground?: boolean;
  json?: boolean;
  syncSessions?: boolean;
}): string[] {
  const args = ['headless-runner'];
  if (options.cloud) args.push('--cloud', options.cloud);
  if (options.data) args.push('--data', path.resolve(options.data));
  if (options.deviceId) args.push('--device-id', options.deviceId);
  if (options.port !== undefined) args.push('--port', String(options.port));
  if (options.foreground) args.push('--foreground');
  if (options.json) args.push('--json');
  if (options.syncSessions === false) args.push('--no-sync-sessions');
  return args;
}

function formatRunnerStatus(status: RunnerStatusResult): string {
  const lines = [
    `Mode:       headless runner (no local CSS or Pod storage)`,
    `Active:     ${status.active ? `yes (pid ${status.pid})` : 'no'}`,
    `Device ID:  ${status.deviceId ?? '(not initialized)'}`,
    `State dir:  ${status.dataDir}`,
    `Cloud URL:  ${status.cloudUrl ?? '(not configured)'}`,
    `Pairing:    ${status.pairingActive ? 'active' : 'inactive'}`,
    `Harnesses:`,
    ...status.harnesses.map(h =>
      `  - ${h.runner.padEnd(14)} ${h.detected ? (h.executable ?? 'builtin') : 'not found'}`),
  ];
  return lines.join('\n') + '\n';
}

export function runnerCommand(store: Pick<ModuleStore, 'run'>): CommandModule {
  return {
    command: 'runner',
    describe: 'Run a decoupled headless AI runner against a remote Pod (no local CSS or Pod storage)',
    builder: parser => parser
      .command(
        'start',
        'Start headless AI runner using only the api module (never downloads or starts css)',
        sub => sub
          .option('cloud', { type: 'string', description: 'Remote Cloud / Xpod Pod gateway URL (e.g. https://id.undefineds.cn)' })
          .option('data', { type: 'string', default: defaultRunnerDataDir(), description: 'Runner-only state directory' })
          .option('device-id', { type: 'string', description: 'Explicit device ID override' })
          .option('port', { type: 'number', description: 'Optional loopback-only status/health port (never defaults to 3000)' })
          .option('foreground', { type: 'boolean', default: true, description: 'Run runner in foreground (default)' })
          .option('sync-sessions', { type: 'boolean', default: true, description: 'Scan and sync local host harness sessions to Pod (use --no-sync-sessions to disable)' })
          .option('json', { type: 'boolean', default: false, description: 'Emit runner status snapshot as JSON' }),
        async argv => {
          const forwarded = buildRunnerModuleArgs({
            cloud: argv.cloud,
            data: argv.data,
            deviceId: argv['device-id'],
            port: argv.port,
            foreground: argv.foreground,
            json: argv.json,
            syncSessions: argv['sync-sessions'],
          });
          const exitCode = await store.run('api', forwarded);
          if (exitCode !== 0) {
            process.exitCode = exitCode;
          }
        },
      )
      .command(
        'status',
        'Show local runner deviceId, detected ACP CLIs, and active state without requiring CSS or xpod start',
        sub => sub
          .option('data', { type: 'string', default: defaultRunnerDataDir(), description: 'Runner-only state directory' })
          .option('json', { type: 'boolean', default: false, description: 'Output status as JSON' }),
        async argv => {
          const status = readRunnerStatus(argv.data);
          if (argv.json) {
            writeJsonResult(status, 'runner_status');
          } else {
            process.stdout.write(formatRunnerStatus(status));
          }
        },
      )
      .demandCommand(1, 'Specify a runner subcommand: start or status'),
    handler: () => undefined,
  };
}
