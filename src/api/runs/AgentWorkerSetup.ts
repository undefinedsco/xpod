import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, constants, mkdir, open } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { discoverPodRootFromWebId, getClientCredentials, loadCredentials, normalizeBaseUrl } from '@undefineds.co/xpod-client';
import { AGENT_WORKER_GRANT_VERSION, agentWorkerCredentialRef, type AgentWorkerLogin } from './AgentWorkerPodAccess';
import { sha256File } from './AgentProcessSupervisor';
import { readNativeAcpReviewDocument, type NativeAcpReviewDocument } from './ApprovedNativeAcpReview';
import { claudeAcpDescriptor } from './ClaudeAcpCapability';
import { codexAcpDescriptor } from './CodexAcpCapability';
import { ROUTINE_WORKSPACE_OPERATIONS, type RoutineWorkspaceScope } from './RoutineWorkspaceApprovals';
import { normalizeVerifiedPodRoot } from '../ai-gateway/pod/PodBaseUrlResolver';

// What `xpod worker allow` and `xpod worker repo add` share: the executors an owner can review,
// the device limits they can choose, and the login they act as.

const CLAUDE_ADAPTER = 'claude-agent-acp';
const CODEX_ADAPTER = 'codex-acp';
/** Returns a directory to the account that has no name or to asking every time, or an executor to this machine's proxy settings. */
export const DEFAULT_CHOICE = 'default';


/**
 * What the owner may choose not to be asked about in one directory. It only
 * applies inside a certified OS sandbox; network access, installs, git writes
 * and anything outside the directory always ask.
 */
const ROUTINE_READ: RoutineWorkspaceScope = {
  workspaceRead: true,
  readCommands: [ ...new Set([ ...ROUTINE_WORKSPACE_OPERATIONS.readCommands, ...ROUTINE_WORKSPACE_OPERATIONS.versionCommands ]) ],
};
export const ROUTINES: Record<string, RoutineWorkspaceScope | undefined> = {
  read: ROUTINE_READ,
  work: {
    ...ROUTINE_READ, workspaceWrite: true,
    testCommands: Object.values(ROUTINE_WORKSPACE_OPERATIONS.workspaceTools).map(tool => tool.label),
  },
  [DEFAULT_CHOICE]: undefined,
};

export type ReviewedExecutor = NativeAcpReviewDocument['executors'][number];
export interface ExecutorOptions { model?: string; adapter?: string; cli?: string; node?: string; 'start-check'?: string; proxy?: string }

/** The executors a worker can run, each with the review that pins what the owner has installed. */
export const EXECUTORS = {
  claude: { label: 'Claude', review: reviewedClaude },
  codex: { label: 'Codex', review: reviewedCodex },
} as const;


/** Pins the exact files the owner has now. A later upgrade of either one needs `allow` again. */
export async function reviewedClaude(options: ExecutorOptions, previous?: ReviewedExecutor): Promise<ReviewedExecutor> {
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

export async function reviewedCodex(options: ExecutorOptions, previous?: ReviewedExecutor): Promise<ReviewedExecutor> {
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

export function startOptions(options: ExecutorOptions, previous?: ReviewedExecutor) {
  const model = options.model ?? previous?.model;
  const checkPath = options['start-check'] ? path.resolve(options['start-check']) : pinnedPath(previous?.startCheck);
  const requestedProxy = options.proxy?.trim();
  const proxy = requestedProxy === DEFAULT_CHOICE ? undefined : requestedProxy ?? previous?.proxy;
  return {
    ...(model && { model }), ...(checkPath && { startCheck: pinFile(checkPath) }), ...(proxy !== undefined && { proxy }),
  };
}

export function isWorkerExecutor(value: string): value is keyof typeof EXECUTORS {
  return Object.hasOwn(EXECUTORS, value);
}

export function pinFile(executable: string): { executable: string; sha256: string } {
  return { executable, sha256: sha256File(executable) };
}

export async function versionOf(executable: string, args: string[]): Promise<string> {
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

export function pinnedPath(pin: unknown): string | undefined {
  return (pin as { executable?: string } | undefined)?.executable;
}

export async function findOnPath(name: string): Promise<string | undefined> {
  for (const directory of (process.env.PATH ?? '').split(path.delimiter).filter(path.isAbsolute)) {
    const candidate = path.join(directory, name);
    if (await access(candidate, constants.X_OK).then(() => true, () => false)) return candidate;
  }
  return undefined;
}

export async function currentLogin(): Promise<AgentWorkerLogin> {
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


export async function privateRoot(root: string): Promise<void> {
  await mkdir(root, { recursive: true, mode: 0o700 });
}

export function contains(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}


export function print(message: string): void {
  process.stdout.write(message + '\n');
}

/** The review file the owner's commands edit, started when none exists yet. */
export async function readOrStartReview(storageRoot: string): Promise<NativeAcpReviewDocument> {
  return await readNativeAcpReviewDocument(storageRoot) ??
    { schemaVersion: 1, deviceId: `worker-${randomUUID()}`, executors: [], scopes: [] };
}

/** Pins what the owner has installed for one executor and records it in the review. */
export async function reviewExecutor(
  document: NativeAcpReviewDocument, executor: keyof typeof EXECUTORS, options: ExecutorOptions,
): Promise<ReviewedExecutor> {
  const previous = document.executors.find(({ id }) => id === executor);
  const reviewed = await EXECUTORS[executor].review(options, previous);
  document.executors = [ ...document.executors.filter(({ id }) => id !== executor), reviewed ];
  return reviewed;
}

/** The scope of the current login, added with the one grant the worker uses when it is new. */
export function ensureScope(document: NativeAcpReviewDocument, login: AgentWorkerLogin): NativeAcpReviewDocument['scopes'][number] {
  let scope = document.scopes.find(entry => entry.webId === login.webId && normalizeVerifiedPodRoot(entry.podIri) === login.podIri);
  if (!scope) {
    scope = {
      webId: login.webId, podIri: login.podIri, workspaces: [],
      grant: { credentialRef: agentWorkerCredentialRef(login), version: AGENT_WORKER_GRANT_VERSION },
    };
    document.scopes.push(scope);
  }
  return scope;
}
