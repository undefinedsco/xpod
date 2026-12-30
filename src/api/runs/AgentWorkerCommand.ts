import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { AgentWorker } from './AgentWorker';
import {
  contains, currentLogin, DEFAULT_CHOICE, ensureScope, EXECUTORS, isWorkerExecutor, pinnedPath, print, privateRoot, readOrStartReview,
  reviewExecutor, ROUTINES,
  type ExecutorOptions,
} from './AgentWorkerSetup';
import { deviceLimit as repositoryDeviceLimit, repositoryUsage, runRepositoryCommand } from './AgentWorkerRepositoryCommand';
import {
  readNativeAcpReviewDocument, writeNativeAcpReviewDocument, type NativeAcpReviewDocument,
} from './ApprovedNativeAcpReview';
import type { RoutineWorkspaceScope } from './RoutineWorkspaceApprovals';
import { WorkCopyRepositoryRegistry } from './WorkCopyRepositoryRegistry';
import { normalizeVerifiedPodRoot } from '../ai-gateway/pod/PodBaseUrlResolver';
import { loadOrGenerateDeviceId } from '../../provision/device-id';
import {
  createCliSessionAuthHeaders,
  safeUrlOrigin,
  startHostSessionBridge,
  type HostSessionBridgeHandle,
} from '../../runtime/host-session-bridge';

/** The Pod announces new tasks; this covers the ones it misses. */
const POLL_INTERVAL_MS = 15_000;
const usage = [
  'xpod worker [--no-sync-sessions] Run tasks your Pod offers to this machine (syncs local host sessions by default)',
  'xpod worker allow <directory>    Approve a directory for Claude, or for Codex with --executor codex [--account <name>] [--workspace <URL>] [--model <id>] [--adapter <path>] [--cli <path>] [--node <path>] [--start-check <path>] [--proxy <URL>] [--routine read|work|default]',
  '                                 --routine sets the most this device stops asking about; a grant in your Pod must also allow it',
  'xpod worker remove <directory>   Withdraw that approval',
  'xpod worker status               Show this machine\'s id and approved directories and repositories',
  repositoryUsage,
].join('\n');

export function agentWorkerRoot(): string {
  return path.join(homedir(), '.xpod', 'worker');
}

export async function runAgentWorkerCommand(args: string[], root = agentWorkerRoot()): Promise<void> {
  // What follows `--` belongs to `repo add --prepare`; it is a program and its arguments, not options.
  const separator = args.indexOf('--');
  const prepare = separator < 0 ? undefined : args.slice(separator + 1);
  let parsed;
  try {
    parsed = parseArgs({ args: separator < 0 ? args : args.slice(0, separator), allowPositionals: true, options: {
      account: { type: 'string' }, workspace: { type: 'string' }, model: { type: 'string' }, adapter: { type: 'string' }, cli: { type: 'string' },
      executor: { type: 'string' }, node: { type: 'string' }, 'start-check': { type: 'string' }, proxy: { type: 'string' }, routine: { type: 'string' },
      'no-sync-sessions': { type: 'boolean' },
      name: { type: 'string' }, harness: { type: 'string', multiple: true }, 'revoke-harness': { type: 'string', multiple: true }, 'max-copies': { type: 'string' }, 'max-disk': { type: 'string' },
      'retention-days': { type: 'string' }, prepare: { type: 'boolean' }, 'no-prepare': { type: 'boolean' },
      help: { type: 'boolean' },
    } });
  } catch {
    throw new Error(`Unknown option\n${usage}`);
  }
  const { values: { help, 'no-sync-sessions': noSyncSessions, ...options }, positionals: [ action, directory, ...rest ] } = parsed;
  if (help) {
    print(usage);
    return;
  }
  const hasOptions = Object.keys(options).length > 0;
  if (action === undefined && !hasOptions) return runWorker(root, { syncSessions: !noSyncSessions });
  if (action === 'repo' && !noSyncSessions) {
    const [ target, ...extra ] = rest;
    if (extra.length > 0) throw new Error(`Unknown command\n${repositoryUsage}`);
    return runRepositoryCommand(root, { action: directory, target, options, ...(prepare && { prepare }) });
  }
  if (prepare) throw new Error(`Unknown command\n${usage}`);
  if (action === 'status' && directory === undefined && !hasOptions && !noSyncSessions) return printStatus(root);
  if (action === 'allow' && directory !== undefined && rest.length === 0 && !noSyncSessions) return allowDirectory(root, directory, options);
  if (action === 'remove' && directory !== undefined && rest.length === 0 && !hasOptions && !noSyncSessions) return removeDirectory(root, directory);
  throw new Error(`Unknown command\n${usage}`);
}

export interface RunWorkerOptions {
  syncSessions?: boolean;
}

async function runWorker(root: string, options: RunWorkerOptions = {}): Promise<void> {
  await privateRoot(root);
  const cancellation = new AbortController();
  const abort = () => cancellation.abort();
  process.on('SIGINT', abort);
  process.on('SIGTERM', abort);
  process.on('SIGHUP', abort);
  try {
    const resolvedRoot = await realpath(root);
    const login = await currentLogin();
    const worker = await AgentWorker.open({ root: resolvedRoot, login, report: print });
    let bridge: HostSessionBridgeHandle | undefined;
    try {
      const document = await readNativeAcpReviewDocument(resolvedRoot);
      const deviceId = document?.deviceId ?? loadOrGenerateDeviceId(undefined, resolvedRoot);
      const gatewayUrl = safeUrlOrigin(login.podIri);
      if (gatewayUrl && deviceId) {
        bridge = startHostSessionBridge({
          gatewayUrl,
          deviceId,
          getAuthHeaders: createCliSessionAuthHeaders({
            issuer: login.issuer,
            expectedCredentialOrigin: safeUrlOrigin(login.issuer),
            fallbackPodIri: login.podIri,
            signal: cancellation.signal,
          }),
          syncHostSessions: options.syncSessions !== false,
          signal: cancellation.signal,
          logPrefix: 'Worker',
          logger: {
            info: message => print(message),
            warn: message => print(message),
            debug: () => undefined,
          },
        });
      }
      print('Waiting for tasks. Press Ctrl+C to stop.');
      let failure: string | undefined;
      while (!cancellation.signal.aborted) {
        try {
          await worker.poll();
          if (failure) print('Connected again.');
          failure = undefined;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (message !== failure) print(`${message}. Trying again.`);
          failure = message;
        }
        await worker.waitForTasks(POLL_INTERVAL_MS, cancellation.signal);
      }
    } finally {
      await bridge?.stop();
      await worker.close();
    }
  } finally {
    process.off('SIGINT', abort);
    process.off('SIGTERM', abort);
    process.off('SIGHUP', abort);
  }
}

async function allowDirectory(root: string, requested: string, options: {
  account?: string; workspace?: string; executor?: string; routine?: string;
} & ExecutorOptions): Promise<void> {
  const executor = options.executor ?? 'claude';
  if (!isWorkerExecutor(executor)) throw new Error(`Choose one of these executors: ${Object.keys(EXECUTORS).join(', ')}`);
  if (options.routine !== undefined && !Object.hasOwn(ROUTINES, options.routine)) {
    throw new Error(`Choose one of these routines: ${Object.keys(ROUTINES).join(', ')}`);
  }
  const { label } = EXECUTORS[executor];
  const directory = await realpath(requested);
  if (!(await lstat(directory)).isDirectory()) throw new Error(`${requested} is not a directory`);
  await privateRoot(root);
  const storageRoot = await realpath(root);
  if ([ homedir(), storageRoot ].some(inner => contains(directory, inner)) || contains(storageRoot, directory)) {
    throw new Error('Choose a project directory, not your home directory or the worker\'s own directory');
  }
  const login = await currentLogin();
  const document = await readOrStartReview(storageRoot);
  const reviewed = await reviewExecutor(document, executor, options);
  const scope = ensureScope(document, login);
  const existing = scope.workspaces.find(entry => entry.directory === directory && entry.executor === executor);
  const uri = options.workspace ? normalizeVerifiedPodRoot(options.workspace) : existing?.uri ?? defaultWorkspaceUri(login.podIri, directory);
  const { account: previousAccount, routine: previousRoutine, ...kept } = existing ?? {};
  const requestedAccount = options.account?.trim().normalize('NFC');
  const account = requestedAccount === DEFAULT_CHOICE ? undefined : requestedAccount ?? previousAccount;
  const routine = options.routine === undefined ? previousRoutine : ROUTINES[options.routine];
  scope.workspaces = [
    ...scope.workspaces.filter(entry => entry !== existing),
    { ...kept, uri, directory, executor, ...(account !== undefined && { account }), ...(routine && { routine }) },
  ];
  await writeNativeAcpReviewDocument(storageRoot, document);
  print([
    `Approved ${directory}`,
    `  workspace         ${uri}`,
    `  execution device  ${document.deviceId}`,
    `  runner            acp:${executor}`,
    `  account           ${account ?? DEFAULT_CHOICE}`,
    `  device limit      ${deviceLimit(routine)}`,
    ...(routine ? [ `  ${POD_GRANT_NOTE}` ] : []),
    ...(reviewed.model ? [ `  model             ${reviewed.model}` ] : []),
    ...(reviewed.startCheck ? [ `  start check       ${pinnedPath(reviewed.startCheck)}` ] : []),
    ...(reviewed.proxy ? [ `  proxy             ${reviewed.proxy} (every directory approved for ${label})` ] : []),
    `Directories with the same account share one ${label} sign-in. The first task asks you to do that from LinX.`,
  ].join('\n'));
}

async function removeDirectory(root: string, requested: string): Promise<void> {
  // A directory that no longer exists can still be withdrawn by the path that was approved.
  const directory = await realpath(requested).catch(() => path.resolve(requested));
  const document = await readNativeAcpReviewDocument(root);
  if (!document?.scopes.some(scope => scope.workspaces.some(entry => entry.directory === directory))) {
    throw new Error(`${directory} is not approved`);
  }
  for (const scope of document.scopes) {
    scope.workspaces = scope.workspaces.filter(entry => entry.directory !== directory);
  }
  await writeNativeAcpReviewDocument(root, document);
  print(`${directory} is no longer approved`);
}

async function printStatus(root: string): Promise<void> {
  const document = await readNativeAcpReviewDocument(root);
  const workspaces = document?.scopes.flatMap(scope => scope.workspaces) ?? [];
  const repositories = document ? (await WorkCopyRepositoryRegistry.load(root, document.deviceId)).list() : [];
  if (!document || (workspaces.length === 0 && repositories.length === 0)) {
    print('No directory is approved. Run: xpod worker allow <directory>');
    return;
  }
  print([
    `Execution device  ${document.deviceId}`,
    ...document.executors.map(({ id, version, model, proxy }) =>
      `acp:${id}  ${version}${model ? `, model ${model}` : ''}${proxy ? `, proxy ${proxy}` : ''}`),
    ...workspaces.map(({ directory, uri, executor, account, routine }) =>
      `${directory}\n  ${uri} (acp:${executor}, account ${account ?? DEFAULT_CHOICE})\n  device limit ${deviceLimit(routine)}`),
    ...repositories.map(entry =>
      `${entry.sourceDirectory}\n  ${entry.resource} (${entry.harnesses.map(harness => `acp:${harness}`).join(', ') || 'no harness'})\n  device limit ${repositoryDeviceLimit(entry.routine)}`),
    ...(workspaces.some(({ routine }) => routine) || repositories.some(({ routine }) => routine) ? [ POD_GRANT_NOTE ] : []),
  ].join('\n'));
}

/**
 * What `--routine` means. It is the most this device will ever stop asking about, never a permission:
 * a request is answered without asking only while a grant in the owner's Pod also covers the workspace.
 */
const POD_GRANT_NOTE = 'A device limit alone never skips a question. Tasks are asked unless a grant in your Pod also allows the same work for this workspace.';

function deviceLimit(routine: RoutineWorkspaceScope | undefined): string {
  if (routine?.workspaceWrite) return 'at most reading, editing and testing in this directory; everything else is always asked';
  return routine ? 'at most reading in this directory; everything else is always asked' : 'none, everything is asked';
}

function defaultWorkspaceUri(podIri: string, directory: string): string {
  const name = path.basename(directory).replace(/[^\w.-]+/gu, '-');
  const suffix = createHash('sha256').update(directory).digest('hex').slice(0, 8);
  return new URL(`workspaces/${name}-${suffix}/`, podIri).href;
}

