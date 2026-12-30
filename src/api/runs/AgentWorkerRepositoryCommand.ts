import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { sha256File } from './AgentProcessSupervisor';
import { createAgentWorkerPodAccess } from './AgentWorkerPodAccess';
import {
  contains, currentLogin, ensureScope, EXECUTORS, findOnPath, isWorkerExecutor, print, privateRoot,
  readOrStartReview, reviewExecutor, ROUTINES, versionOf, type ExecutorOptions,
} from './AgentWorkerSetup';
import { writeNativeAcpReviewDocument } from './ApprovedNativeAcpReview';
import type { RoutineWorkspaceScope } from './RoutineWorkspaceApprovals';
import { WorkCopyPodStore } from './WorkCopyPodStore';
import {
  DEFAULT_MAX_COPIES, DEFAULT_MAX_DISK_BYTES, DEFAULT_RETENTION_DAYS, WorkCopyRepositoryRegistry,
  type WorkCopyRepositoryDocument,
} from './WorkCopyRepositoryRegistry';

const GIB = 1024 ** 3;

export interface RepositoryCommandOptions extends ExecutorOptions {
  name?: string;
  harness?: string[];
  'revoke-harness'?: string[];
  routine?: string;
  'max-copies'?: string;
  'max-disk'?: string;
  'retention-days'?: string;
  prepare?: boolean;
  'no-prepare'?: boolean;
}

export const repositoryUsage = [
  'xpod worker repo add <directory> [--name <title>] [--harness claude|codex] [--revoke-harness <name>] [--routine read|work|default] [--max-copies <n>] [--max-disk <GiB>] [--retention-days <n>]',
  '                                 [--prepare -- <program> <arguments…>] [--adapter <path>] [--cli <path>] [--node <path>] [--model <id>] [--proxy <URL>]',
  '                                 Let tasks that name this repository work in managed copies of it on this machine.',
  '                                 The prepare command runs once in each new copy inside the system sandbox; it is never run through a shell.',
  'xpod worker repo remove <directory|repository IRI>   Stop offering this repository (existing copies are kept)',
  'xpod worker repo list            Show the repositories registered on this machine',
].join('\n');

/** `xpod worker repo add|remove|list`. `prepare` is whatever followed `--prepare --` on the command line. */
export async function runRepositoryCommand(
  root: string, input: { action?: string; target?: string; options: RepositoryCommandOptions; prepare?: string[] },
): Promise<void> {
  const { action, target, options, prepare } = input;
  if (action === 'add' && target !== undefined) return addRepository(root, target, options, prepare);
  if (action === 'remove' && target !== undefined) return removeRepository(root, target);
  if (action === 'list' && target === undefined) return listRepositories(root);
  throw new Error(`Unknown command\n${repositoryUsage}`);
}

async function addRepository(root: string, requested: string, options: RepositoryCommandOptions, command?: string[]): Promise<void> {
  if (options.routine !== undefined && !Object.hasOwn(ROUTINES, options.routine)) {
    throw new Error(`Choose one of these routines: ${Object.keys(ROUTINES).join(', ')}`);
  }
  if (options.prepare && (!command || command.length === 0)) throw new Error('--prepare needs a program: --prepare -- <program> <arguments…>');
  if (!options.prepare && command?.length) throw new Error('Arguments after -- need --prepare');
  if (options.prepare && options['no-prepare']) throw new Error('Choose --prepare or --no-prepare, not both');
  const harnesses = options.harness ?? [];
  const revoked = options['revoke-harness'] ?? [];
  for (const harness of [ ...harnesses, ...revoked ]) {
    if (!isWorkerExecutor(harness)) throw new Error(`Choose one of these harnesses: ${Object.keys(EXECUTORS).join(', ')}`);
  }
  const executorFiles = Object.keys(options).some(key => [ 'adapter', 'cli', 'node', 'start-check' ].includes(key));
  if (executorFiles && harnesses.length !== 1) throw new Error('Executor files belong to one harness. Name it once with --harness, and run this again for the next one');
  const directory = await realpath(requested);
  if (!(await lstat(directory)).isDirectory()) throw new Error(`${requested} is not a directory`);
  await privateRoot(root);
  const storageRoot = await realpath(root);
  if ([ homedir(), storageRoot ].some(inner => contains(directory, inner)) || contains(storageRoot, directory)) {
    throw new Error('Choose a repository directory, not your home directory or the worker\'s own directory');
  }
  const top = await git(directory, [ 'rev-parse', '--show-toplevel' ]).catch(() => '');
  if (!top || await realpath(top) !== directory) throw new Error(`${requested} is not the top directory of a git repository`);

  const login = await currentLogin();
  const document = await readOrStartReview(storageRoot);
  const stored = await WorkCopyRepositoryRegistry.readDocument(storageRoot, document.deviceId);
  const previous = stored?.repositories.find(entry => entry.sourceDirectory === directory);

  // Naming a harness adds it to the ones already allowed; --revoke-harness takes one away.
  const union = [ ...new Set([ ...(previous?.harnesses ?? []), ...harnesses ]) ].filter(harness => !revoked.includes(harness));
  const chosen = union.length > 0 || revoked.length > 0 ? union : [ 'claude' ];
  for (const harness of harnesses) {
    if (!isWorkerExecutor(harness)) continue;
    // An executor the owner already reviewed keeps its pin unless they name new files or settings.
    const given = Object.keys(options).some(key => [ 'adapter', 'cli', 'node', 'model', 'proxy', 'start-check' ].includes(key));
    if (given || !document.executors.some(({ id }) => id === harness)) await reviewExecutor(document, harness, options);
  }
  if (previous === undefined && harnesses.length === 0) {
    for (const harness of chosen) {
      if (isWorkerExecutor(harness) && !document.executors.some(({ id }) => id === harness)) await reviewExecutor(document, harness, options);
    }
  }
  ensureScope(document, login);

  const identity = await repositoryIdentity(directory, document.deviceId);
  const title = options.name?.trim() || path.basename(directory);
  const key = `repo-${createHash('sha256').update(JSON.stringify([ identity, options.name?.trim() ?? '' ])).digest('hex').slice(0, 16)}`;
  const pod = createAgentWorkerPodAccess(login);
  const resource = previous?.resource ?? await new WorkCopyPodStore({ webId: login.webId, podUrl: pod.podIri, fetch: pod.podFetch })
    .ensureRepository({ key, title, defaultBranch: await defaultBranch(directory) });

  const routine = options.routine === undefined ? previous?.routine : ROUTINES[options.routine];
  const pinned = command?.length ? await pinPrepare(command) : options['no-prepare'] ? undefined : previousPrepare(previous);
  const entry = {
    resource, sourceDirectory: directory, harnesses: chosen,
    ...(routine && { routine }),
    ...pinned,
    maxCopies: count(options['max-copies'], 'copies', 1, 100) ?? previous?.maxCopies ?? DEFAULT_MAX_COPIES,
    maxDiskBytes: Math.floor((count(options['max-disk'], 'disk limit', 1, 1024 * 1024) ?? 0) * GIB) || previous?.maxDiskBytes || DEFAULT_MAX_DISK_BYTES,
    retentionDays: count(options['retention-days'], 'retention days', 1, 365) ?? previous?.retentionDays ?? DEFAULT_RETENTION_DAYS,
  };
  const next: WorkCopyRepositoryDocument = {
    schemaVersion: 1, deviceId: document.deviceId,
    repositories: [ ...(stored?.repositories ?? []).filter(row => row.resource !== resource && row.sourceDirectory !== directory), entry ],
  };
  // Both files are written only after everything that can fail has succeeded.
  WorkCopyRepositoryRegistry.parse(JSON.stringify(next), document.deviceId);
  await writeNativeAcpReviewDocument(storageRoot, document);
  await WorkCopyRepositoryRegistry.write(storageRoot, next);
  print([
    `Registered ${directory}`,
    `  repository        ${resource}`,
    `  execution device  ${document.deviceId}`,
    `  harnesses         ${chosen.map(harness => `acp:${harness}`).join(', ')}`,
    `  device limit      ${deviceLimit(routine)}`,
    ...(pinned?.prepareCommand ? [ `  prepare command   ${pinned.prepareCommand.join(' ')} (runs in the system sandbox, never through a shell)` ] : []),
    `  copies            at most ${entry.maxCopies} at once, ${(entry.maxDiskBytes / GIB).toFixed(1)} GiB, kept ${entry.retentionDays} days after their changes are saved`,
    'Tasks dispatched with --repository get their own copy; their changes are saved as a new branch xpod/<task> in this repository.',
    ...(routine ? [ 'A device limit alone never skips a question. Tasks are asked unless a grant in your Pod also allows the same work for this repository.' ] : []),
  ].join('\n'));
}

async function removeRepository(root: string, target: string): Promise<void> {
  const document = await readOrStartReview(root);
  const stored = await WorkCopyRepositoryRegistry.readDocument(root, document.deviceId);
  const directory = await realpath(target).catch(() => path.resolve(target));
  const entry = stored?.repositories.find(row => row.sourceDirectory === directory || row.resource === target);
  if (!stored || !entry) throw new Error(`${target} is not registered`);
  await WorkCopyRepositoryRegistry.write(root, { ...stored, repositories: stored.repositories.filter(row => row !== entry) });
  print(`${entry.sourceDirectory} is no longer offered. Copies already made are kept on this machine.`);
}

async function listRepositories(root: string): Promise<void> {
  const document = await readOrStartReview(root);
  const repositories = (await WorkCopyRepositoryRegistry.readDocument(root, document.deviceId))?.repositories ?? [];
  if (repositories.length === 0) {
    print('No repository is registered. Run: xpod worker repo add <directory>');
    return;
  }
  print(repositories.map(entry => [
    entry.sourceDirectory,
    `  ${entry.resource}`,
    `  harnesses ${(entry.harnesses ?? []).map(harness => `acp:${harness}`).join(', ') || 'none'}; device limit ${deviceLimit(entry.routine)}`,
    ...(entry.prepareCommand ? [ `  prepare ${entry.prepareCommand.join(' ')}` ] : []),
  ].join('\n')).join('\n'));
}

export function deviceLimit(routine: RoutineWorkspaceScope | undefined): string {
  if (routine?.workspaceWrite) return 'at most reading, editing and testing in a copy; everything else is always asked';
  return routine ? 'at most reading in a copy; everything else is always asked' : 'none, everything is asked';
}

type StoredRow = WorkCopyRepositoryDocument['repositories'][number];

function previousPrepare(previous: StoredRow | undefined) {
  return previous?.prepareCommand ? { prepareCommand: previous.prepareCommand, prepareExecutable: previous.prepareExecutable } : undefined;
}

/** Pins the program the owner named, the way `worker allow` pins an adapter: its bytes and the version it reports. */
async function pinPrepare(command: string[]): Promise<{ prepareCommand: string[]; prepareExecutable: NonNullable<StoredRow['prepareExecutable']> }> {
  const [ program, ...rest ] = command;
  const found = program.includes('/') ? path.resolve(program) : await findOnPath(program);
  if (!found) throw new Error(`${program} was not found. Give its full path after --prepare --`);
  const executable = await realpath(found);
  const versionArgs = [ '--version' ];
  const version = (await versionOf(executable, versionArgs).catch(() => '')).split('\n')[0]?.trim();
  if (!version) throw new Error(`${program} did not report a version with --version, so it cannot be pinned`);
  return {
    prepareCommand: [ executable, ...rest ],
    prepareExecutable: { sha256: sha256File(executable), versionArgs, version },
  };
}

/** What names the same repository on every device: its origin when it has one, otherwise this device and directory. */
async function repositoryIdentity(directory: string, deviceId: string): Promise<string> {
  const origin = await git(directory, [ 'config', '--get', 'remote.origin.url' ]).catch(() => '');
  try {
    const url = new URL(origin);
    url.username = '';
    url.password = '';
    return `${url.host.toLowerCase()}${url.pathname.replace(/\.git$/u, '').replace(/\/$/u, '')}`;
  } catch {
    const scp = /^[^@\s]+@([^:\s]+):(.+?)(?:\.git)?\/?$/u.exec(origin);
    return scp ? `${scp[1].toLowerCase()}/${scp[2]}` : `${deviceId}\0${directory}`;
  }
}

async function defaultBranch(directory: string): Promise<string | undefined> {
  return await git(directory, [ 'symbolic-ref', '--short', 'HEAD' ]).catch(() => '') || undefined;
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await promisify(execFile)('git', [ '-c', 'core.fsmonitor=false', ...args ], {
    cwd, encoding: 'utf8', timeout: 15_000, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: homedir(), GIT_TERMINAL_PROMPT: '0' },
  });
  return stdout.trim();
}

function count(value: string | undefined, label: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) throw new Error(`The ${label} must be a whole number from ${min} to ${max}`);
  return parsed;
}
