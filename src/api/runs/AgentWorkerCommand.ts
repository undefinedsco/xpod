import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { access, constants, lstat, mkdir, open, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { parseArgs, promisify } from 'node:util';
import {
  discoverPodRootFromWebId, getClientCredentials, loadCredentials, normalizeBaseUrl,
} from '@undefineds.co/xpod-client';
import { AGENT_WORKER_GRANT_VERSION, AgentWorker, agentWorkerCredentialRef, type AgentWorkerLogin } from './AgentWorker';
import { sha256File } from './AgentProcessSupervisor';
import {
  readNativeAcpReviewDocument, writeNativeAcpReviewDocument, type NativeAcpReviewDocument,
} from './ApprovedNativeAcpReview';
import { claudeAcpDescriptor } from './ClaudeAcpCapability';
import { codexAcpDescriptor } from './CodexAcpCapability';
import { ROUTINE_WORKSPACE_OPERATIONS, type RoutineWorkspaceScope } from './RoutineWorkspaceApprovals';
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
const CLAUDE_ADAPTER = 'claude-agent-acp';
const CODEX_ADAPTER = 'codex-acp';
/** Returns a directory to the account that has no name or to asking every time, or an executor to this machine's proxy settings. */
const DEFAULT_CHOICE = 'default';

const usage = [
  'xpod worker [--no-sync-sessions] Run tasks your Pod offers to this machine (syncs local host sessions by default)',
  'xpod worker allow <directory>    Approve a directory for Claude, or for Codex with --executor codex [--account <name>] [--workspace <URL>] [--model <id>] [--adapter <path>] [--cli <path>] [--node <path>] [--start-check <path>] [--proxy <URL>] [--routine read|work|default]',
  '                                 --routine sets the most this device stops asking about; a grant in your Pod must also allow it',
  'xpod worker remove <directory>   Withdraw that approval',
  'xpod worker status               Show this machine\'s id and approved directories',
].join('\n');

/**
 * What the owner may choose not to be asked about in one directory. It only
 * applies inside a certified OS sandbox; network access, installs, git writes
 * and anything outside the directory always ask.
 */
const ROUTINE_READ: RoutineWorkspaceScope = {
  workspaceRead: true,
  readCommands: [ ...new Set([ ...ROUTINE_WORKSPACE_OPERATIONS.readCommands, ...ROUTINE_WORKSPACE_OPERATIONS.versionCommands ]) ],
};
const ROUTINES: Record<string, RoutineWorkspaceScope | undefined> = {
  read: ROUTINE_READ,
  work: {
    ...ROUTINE_READ, workspaceWrite: true,
    testCommands: Object.values(ROUTINE_WORKSPACE_OPERATIONS.workspaceTools).map(tool => tool.label),
  },
  [DEFAULT_CHOICE]: undefined,
};

type ReviewedExecutor = NativeAcpReviewDocument['executors'][number];
interface ExecutorOptions { model?: string; adapter?: string; cli?: string; node?: string; 'start-check'?: string; proxy?: string }

/** The executors a worker can run, each with the review that pins what the owner has installed. */
const EXECUTORS = {
  claude: { label: 'Claude', review: reviewedClaude },
  codex: { label: 'Codex', review: reviewedCodex },
} as const;

export function agentWorkerRoot(): string {
  return path.join(homedir(), '.xpod', 'worker');
}

export async function runAgentWorkerCommand(args: string[], root = agentWorkerRoot()): Promise<void> {
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: {
      account: { type: 'string' }, workspace: { type: 'string' }, model: { type: 'string' }, adapter: { type: 'string' }, cli: { type: 'string' },
      executor: { type: 'string' }, node: { type: 'string' }, 'start-check': { type: 'string' }, proxy: { type: 'string' }, routine: { type: 'string' },
      'no-sync-sessions': { type: 'boolean' },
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
  const { label, review } = EXECUTORS[executor];
  const directory = await realpath(requested);
  if (!(await lstat(directory)).isDirectory()) throw new Error(`${requested} is not a directory`);
  await privateRoot(root);
  const storageRoot = await realpath(root);
  if ([ homedir(), storageRoot ].some(inner => contains(directory, inner)) || contains(storageRoot, directory)) {
    throw new Error('Choose a project directory, not your home directory or the worker\'s own directory');
  }
  const login = await currentLogin();
  const document: NativeAcpReviewDocument = await readNativeAcpReviewDocument(storageRoot) ??
    { schemaVersion: 1, deviceId: `worker-${randomUUID()}`, executors: [], scopes: [] };
  const previous = document.executors.find(({ id }) => id === executor);
  const reviewed = await review(options, previous);
  document.executors = [ ...document.executors.filter(({ id }) => id !== executor), reviewed ];

  let scope = document.scopes.find(entry => entry.webId === login.webId && normalizeVerifiedPodRoot(entry.podIri) === login.podIri);
  if (!scope) {
    scope = {
      webId: login.webId, podIri: login.podIri, workspaces: [],
      grant: { credentialRef: agentWorkerCredentialRef(login), version: AGENT_WORKER_GRANT_VERSION },
    };
    document.scopes.push(scope);
  }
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
  if (!document || workspaces.length === 0) {
    print('No directory is approved. Run: xpod worker allow <directory>');
    return;
  }
  print([
    `Execution device  ${document.deviceId}`,
    ...document.executors.map(({ id, version, model, proxy }) =>
      `acp:${id}  ${version}${model ? `, model ${model}` : ''}${proxy ? `, proxy ${proxy}` : ''}`),
    ...workspaces.map(({ directory, uri, executor, account, routine }) =>
      `${directory}\n  ${uri} (acp:${executor}, account ${account ?? DEFAULT_CHOICE})\n  device limit ${deviceLimit(routine)}`),
    ...(workspaces.some(({ routine }) => routine) ? [ POD_GRANT_NOTE ] : []),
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

/** Pins the exact files the owner has now. A later upgrade of either one needs `allow` again. */
async function reviewedClaude(options: ExecutorOptions, previous?: ReviewedExecutor): Promise<ReviewedExecutor> {
  if (options.node) throw new Error('--node is only used with --executor codex');
  const adapterPath = options.adapter ? path.resolve(options.adapter)
    : pinnedPath(previous?.adapter) ?? await findOnPath(CLAUDE_ADAPTER);
  const cliPath = options.cli ? path.resolve(options.cli) : pinnedPath(previous?.cli) ?? await findOnPath('claude');
  if (!adapterPath) {
    throw new Error(`${CLAUDE_ADAPTER} is not installed. Install its standalone release, or pass --adapter <path>`);
  }
  if (!cliPath) throw new Error('Claude Code is not installed. Install it, or pass --cli <path>');
  const [ adapter, cli ] = [ pinFile(adapterPath), pinFile(cliPath) ];
  const version = await versionOf(adapterPath, [ '--version' ]);
  claudeAcpDescriptor({ adapter, cli, version, cliSource: 'installed' });
  return { id: 'claude', version, adapter, cli, cliSource: 'installed', ...startOptions(options, previous) };
}

async function reviewedCodex(options: ExecutorOptions, previous?: ReviewedExecutor): Promise<ReviewedExecutor> {
  const entryPath = options.adapter ? path.resolve(options.adapter)
    : pinnedPath(previous?.entry) ?? await findOnPath(CODEX_ADAPTER);
  const cliPath = options.cli ? path.resolve(options.cli) : pinnedPath(previous?.cli) ?? await findOnPath('codex');
  const nodePath = options.node ? path.resolve(options.node) : pinnedPath(previous?.node) ?? await findOnPath('node');
  if (!entryPath) {
    throw new Error(`${CODEX_ADAPTER} is not installed. Install @agentclientprotocol/codex-acp, or pass --adapter <path>`);
  }
  if (!cliPath) throw new Error('Codex is not installed. Install it, or pass --cli <path>');
  if (!nodePath) throw new Error('Codex needs Node.js. Install it, or pass --node <path>');
  // A script only starts another program, so approving it would not pin the Codex that runs.
  if (await isScript(cliPath)) throw new Error(`${cliPath} is a script. Install the standalone Codex release, or pass its program with --cli <path>`);
  const [ node, entry, cli ] = [ pinFile(nodePath), pinFile(entryPath), pinFile(cliPath) ];
  // The files are checked before anything of them runs.
  const { executable, args } = codexAcpDescriptor({ node, entry, cli, version: 'unread' });
  const version = await versionOf(executable, [ ...args, '--version' ]);
  return { id: 'codex', version, node, entry, cli, ...startOptions(options, previous) };
}

function startOptions(options: ExecutorOptions, previous?: ReviewedExecutor) {
  const model = options.model ?? previous?.model;
  const checkPath = options['start-check'] ? path.resolve(options['start-check']) : pinnedPath(previous?.startCheck);
  const requestedProxy = options.proxy?.trim();
  const proxy = requestedProxy === DEFAULT_CHOICE ? undefined : requestedProxy ?? previous?.proxy;
  return {
    ...(model && { model }), ...(checkPath && { startCheck: pinFile(checkPath) }), ...(proxy !== undefined && { proxy }),
  };
}

function isWorkerExecutor(value: string): value is keyof typeof EXECUTORS {
  return Object.hasOwn(EXECUTORS, value);
}

function pinFile(executable: string): { executable: string; sha256: string } {
  return { executable, sha256: sha256File(executable) };
}

async function versionOf(executable: string, args: string[]): Promise<string> {
  // The CLI starts this module with BUN_BE_BUN. An adapter built as a Bun executable would then act as
  // Bun and report Bun's version, which the first task compares with the adapter's own and refuses.
  const { BUN_BE_BUN: _, ...env } = process.env;
  const { stdout } = await promisify(execFile)(executable, args, { timeout: 15_000, encoding: 'utf8', env });
  return stdout.trim();
}

async function isScript(executable: string): Promise<boolean> {
  const file = await open(executable, 'r');
  try {
    const { buffer } = await file.read(Buffer.alloc(2), 0, 2, 0);
    return buffer.toString('latin1') === '#!';
  } finally {
    await file.close();
  }
}

function pinnedPath(pin: unknown): string | undefined {
  return (pin as { executable?: string } | undefined)?.executable;
}

async function findOnPath(name: string): Promise<string | undefined> {
  for (const directory of (process.env.PATH ?? '').split(path.delimiter).filter(path.isAbsolute)) {
    const candidate = path.join(directory, name);
    if (await access(candidate, constants.X_OK).then(() => true, () => false)) return candidate;
  }
  return undefined;
}

async function currentLogin(): Promise<AgentWorkerLogin> {
  const credentials = loadCredentials();
  if (!credentials) throw new Error('Sign in first: xpod auth login');
  if (!getClientCredentials(credentials)) {
    throw new Error('The worker needs a login with client credentials. Run: xpod auth create-credentials');
  }
  const issuer = normalizeBaseUrl(credentials.url);
  const { webId } = credentials;
  const podUrl = credentials.podUrl ?? await discoverPodRootFromWebId(webId);
  if (!podUrl) throw new Error(`No Pod was found for ${webId}`);
  return {
    issuer, webId, podIri: normalizeVerifiedPodRoot(podUrl),
    readCredential() {
      // A new sign-in replaces the secret on disk, and signing out removes it.
      const current = loadCredentials();
      return current?.webId === webId && normalizeBaseUrl(current.url) === issuer ? getClientCredentials(current) ?? undefined : undefined;
    },
  };
}

function defaultWorkspaceUri(podIri: string, directory: string): string {
  const name = path.basename(directory).replace(/[^\w.-]+/gu, '-');
  const suffix = createHash('sha256').update(directory).digest('hex').slice(0, 8);
  return new URL(`workspaces/${name}-${suffix}/`, podIri).href;
}

async function privateRoot(root: string): Promise<void> {
  await mkdir(root, { recursive: true, mode: 0o700 });
}

function contains(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function print(message: string): void {
  process.stdout.write(message + '\n');
}
