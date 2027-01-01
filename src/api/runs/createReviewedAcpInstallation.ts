import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { getSqliteRuntime, type SqliteDatabase } from '../../storage/SqliteRuntime';
import { AcpAgentRuntime, type AcpAgentRuntimeOptions } from '../chatkit/runtime/AcpAgentRuntime';
import { agyAcpDescriptor, probeAgyAcpCapability, type TrustedAgyExecutable } from './AgyAcpCapability';
import { AgentRuntimeRegistry, type ExternalAgentRuntimeRegistration } from './AgentRuntimeRegistry';
import { REQUIRED_ACP_CAPABILITIES, type AcpRunnerType, type ExternalAgentRuntimeCapability, type TaskExecutorReasonCode } from './AgentRuntimeTypes';
import {
  AgentProcessSupervisor, PATH_FALLBACK, type AgentExecutableDescriptor, type AgentProcessLaunch, type AgentProcessPolicy,
} from './AgentProcessSupervisor';
import {
  claudeAcpDescriptor, claudeAcpExecutableEnvironment, probeClaudeAcpCapability, type ReviewedClaudeAcpBundle,
} from './ClaudeAcpCapability';
import { codexAcpDescriptor, codexAcpFiles, probeCodexAcpCapability, type ReviewedCodexAcpBundle } from './CodexAcpCapability';
import { codexHome, prepareCodexHome, type CodexHomeOptions } from './CodexRunConfiguration';
import { beginCodexLogin } from './CodexLoginTransaction';
import {
  dshAcpDescriptor, dshDependencyRoot, probeDshAcpCapability, type ReviewedDshAcpBundle,
} from './DshAcpCapability';
import { claudeLoginStore, prepareClaudeLoginStore } from './ClaudeLoginStore';
import { prepareDshRun } from './DshRunConfiguration';
import { withRoutineWorkspaceApprovals, withWorkCopyAutonomy, withWorkspaceRoots, type RoutineWorkspaceScope } from './RoutineWorkspaceApprovals';
import { createPodGrantAuthority, POD_GRANT_CACHE_MS, type PodGrantStore } from './WorkerPodGrants';
import type { StoreContext } from '../chatkit/store';
import { openNativeLoginSession, NativeLoginOwnerReviewRequiredError, type NativeRemoteLoginSpec } from './NativeLoginSession';
import { readAcpSessionHistory } from './AcpSessionHistoryReader';
import type { LibraryLease } from '../../runtime/capability-library';
import type { AcpSessionHistoryLimits, AcpSessionHistoryReadResult } from './AcpSessionHistoryReplay';
import { ExternalAgentSessionStore } from './ExternalAgentSessionStore';
import { hasBoundAcpContext, nativeAcpDeviceStorageRoot, nativeAcpScopeStorageDirectory, type LocalAcpInstallation } from './InstalledAcpDevices';
import { LocalStorageLock, LocalStorageLockBusyError } from './PiDurableStorageLock';
import { runExecutionScopeKey, type RunProjectionScope } from './RunProjectionOutbox';
import type { RunModelAccess } from './RunModelAccess';
import { buildSuperAgentControlEnv } from './SuperAgentControlContext';

type Supervisor = Pick<AgentProcessSupervisor, 'launch'>;

/** The interactive login and its non-interactive readback must share one supervisor. */
export type ReviewedAcpLoginSupervisor = Pick<AgentProcessSupervisor, 'launch' | 'launchInteractive'>;

/** Program-owned, documented status command for the executor's native login. */
export interface NativeLoginStatusSpec {
  readonly args: readonly string[];
  /** Throws unless the client confirmed the expected login for exactly this environment. */
  verify(observed: NativeLoginStatusObservation, env: Readonly<Record<string, string>>): void;
}

export interface NativeLoginStatusObservation {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

const NATIVE_LOGIN_STATUS_TIMEOUT_MS = 15_000;
const NATIVE_LOGIN_STATUS_OUTPUT_LIMIT = 64 * 1024;

export function nativeAcpRuntimeRoot(reviewRoot: string): string {
  return path.join(reviewRoot, 'native-acp-runtime');
}

interface ReviewedExecutor extends NativeHomeSpec, Pick<ReviewedAcpExecutor, 'loginArgs' | 'loginStatus' | 'remoteLogin'> {
  descriptor: AgentExecutableDescriptor;
  readOnlyPaths: readonly string[];
}
type NativeHomeSpec = Pick<ReviewedAcpExecutor, 'proxy' | 'nativeEnvironment' | 'sharesLogin' | 'prepareHome' | 'stagedLogin'>;
type LaunchInput = Parameters<NonNullable<AcpAgentRuntimeOptions['supervised']>['resolveLaunch']>[0];

export interface ReviewedAcpExecutor {
  id: AcpRunnerType;
  readOnlyPaths: readonly string[];
  resolveDescriptor(): AgentExecutableDescriptor;
  /** The reviewed client cannot receive caller-configured MCP servers. */
  rejectSessionMcp?: boolean;
  loginArgs?: readonly string[];
  /** Program-owned non-interactive readback of the login the official client wrote. */
  loginStatus?: NativeLoginStatusSpec;
  /** Set when `loginArgs` also works without a terminal: it prints a link and reads a one-time code. */
  remoteLogin?: NativeRemoteLoginSpec;
  /**
   * This client keeps its login in `loginDir`. The directory is shared by the owner's approved
   * workspaces that use one account, so it may only hold login state. Other clients get no access to it.
   */
  sharesLogin?: true;
  /** Official login first clears credentials; verify in a fresh home before publishing. */
  stagedLogin?: true;
  /** The owner's proxy for every start of this client, including its login; the host's proxy settings when absent. */
  proxy?: string;
  /** Adds only reviewed environment values for the exact descriptor already bound for this launch. */
  nativeEnvironment?(home: string, descriptor: AgentExecutableDescriptor, loginDir: string): Record<string, string>;
  /** Puts the program-owned files of the native home in place before every start in it. */
  prepareHome?(home: string, options: CodexHomeOptions): Promise<void>;
  /** Prepares one Run in its private native home and returns the environment that Run needs. */
  prepareRun?(home: string, access: RunModelAccess): Promise<Record<string, string>>;
  probe(supervisor: Supervisor, policy: AgentProcessPolicy): Promise<ExternalAgentRuntimeCapability>;
}

/** An executor whose reviewed descriptor is supplied by an admitted optional module. */
export interface ReviewedAcpExecutorSource {
  readonly id: AcpRunnerType;
  acquire(): Promise<LibraryLease<ReviewedAcpExecutor>>;
}

export function reviewedAgyAcpExecutor(executable: TrustedAgyExecutable, readOnlyPaths: readonly string[] = []): ReviewedAcpExecutor {
  const reviewed = structuredClone(executable);
  return {
    id: 'agy', readOnlyPaths,
    resolveDescriptor: () => agyAcpDescriptor(reviewed),
    probe: (supervisor, policy) => probeAgyAcpCapability({
      executable: reviewed, supervisor, policyFor: () => policy,
    }),
  };
}

export function reviewedClaudeAcpExecutor(bundle: ReviewedClaudeAcpBundle, readOnlyPaths: readonly string[] = []): ReviewedAcpExecutor {
  const reviewed = structuredClone(bundle);
  return {
    id: 'claude', readOnlyPaths, proxy: reviewed.proxy,
    rejectSessionMcp: reviewed.cliSource === 'installed',
    resolveDescriptor: () => claudeAcpDescriptor(reviewed),
    loginArgs: ['--cli', 'auth', 'login'],
    loginStatus: { args: ['--cli', 'auth', 'status'], verify: verifyClaudeLoginStatus },
    remoteLogin: { urlPrefixes: ['https://claude.com/cai/oauth/authorize?'], codeRejectedText: 'Invalid code' },
    sharesLogin: true,
    // An installed CLI additionally receives the exact companion path already bound in
    // the descriptor, so every launch stays on the reviewed file.
    nativeEnvironment: (home, descriptor, loginDir) => ({
      CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
      // Only the login is shared. Claude keys its macOS credential entry, its credential
      // file and its token refresh lock to this directory; conversations, settings and
      // hooks stay in the workspace's own config directory above.
      CLAUDE_SECURESTORAGE_CONFIG_DIR: claudeLoginStore(loginDir),
      // The CLI ignores TMPDIR and would otherwise need the shared host /tmp.
      CLAUDE_CODE_TMPDIR: path.join(home, 'tmp'),
      ...claudeAcpExecutableEnvironment(reviewed, descriptor),
      ...(reviewed.model && { ANTHROPIC_MODEL: reviewed.model }),
    }),
    prepareHome: (_home, { loginDir }) => prepareClaudeLoginStore(loginDir),
    probe: (supervisor, policy) => probeClaudeAcpCapability({
      bundle: reviewed, reviewedDescriptor: policy.descriptor, supervisor, policy,
    }),
  };
}

export function reviewedDshAcpExecutor(bundle: ReviewedDshAcpBundle, readOnlyPaths: readonly string[] = []): ReviewedAcpExecutor {
  const reviewed = structuredClone(bundle);
  return {
    id: 'dsh',
    get readOnlyPaths() {
      return [ ...readOnlyPaths, dshDependencyRoot(dshAcpDescriptor(reviewed)) ];
    },
    rejectSessionMcp: true,
    resolveDescriptor: () => dshAcpDescriptor(reviewed),
    // Shell commands can use the reviewed Node; everything else stays on system paths.
    nativeEnvironment: (home, descriptor) => ({
      DSH_HOME: path.join(home, '.dsh'), PATH: `${path.dirname(descriptor.executable)}:${PATH_FALLBACK}`,
    }),
    prepareRun: prepareDshRun,
    probe: (supervisor, policy) => probeDshAcpCapability({
      bundle: reviewed, reviewedDescriptor: policy.descriptor, supervisor, policy,
    }),
  };
}

export function reviewedCodexAcpExecutor(bundle: ReviewedCodexAcpBundle, readOnlyPaths: readonly string[] = []): ReviewedAcpExecutor {
  const reviewed = structuredClone(bundle);
  const cliArgs = (...args: string[]) => [ codexAcpFiles(codexAcpDescriptor(reviewed)).entry, 'cli', ...args ];
  return {
    id: 'codex', proxy: reviewed.proxy, stagedLogin: true,
    get readOnlyPaths() {
      return [ ...readOnlyPaths, codexAcpFiles(codexAcpDescriptor(reviewed)).packageManifest ];
    },
    rejectSessionMcp: true,
    resolveDescriptor: () => codexAcpDescriptor(reviewed),
    // Device sign-in needs no browser or callback port on this device.
    get loginArgs() { return cliArgs('login', '--device-auth'); },
    get loginStatus() { return { args: cliArgs('login', 'status'), verify: verifyCodexLoginStatus }; },
    remoteLogin: { urlPrefixes: [ 'https://auth.openai.com/codex/device' ], shownCode: /^\s*([A-Z0-9]{4,8}-[A-Z0-9]{4,8})\s*$/mu },
    sharesLogin: true,
    nativeEnvironment: (home, descriptor) => ({
      CODEX_HOME: codexHome(home),
      CODEX_PATH: codexAcpFiles(descriptor).cli,
      // Codex asks before every write and command.
      INITIAL_AGENT_MODE: 'read-only',
      NO_BROWSER: '1',
      PATH: `${path.dirname(descriptor.executable)}:${PATH_FALLBACK}`,
      // The sandbox does not reach the macOS trust service, so Codex reads the system's own certificate file.
      ...(process.platform === 'darwin' && { CODEX_CA_CERTIFICATE: '/etc/ssl/cert.pem' }),
    }),
    prepareHome: (home, options) => prepareCodexHome(home, { ...options, model: reviewed.model }),
    probe: (supervisor, policy) => probeCodexAcpCapability({ supervisor, policy }),
  };
}

/** Run the reviewed login in its scoped store; Codex publishes only after private-home confirmation. */
export async function loginReviewedAcpExecutor(input: {
  reviewRoot: string;
  scope: RunProjectionScope;
  workspace: string;
  workdir: string;
  account?: string;
  executor: ReviewedAcpExecutor;
  signal: AbortSignal;
  revalidate(): Promise<void>;
  /** Test seam; the normal path uses the pinned supervisor for both steps. */
  supervisor?: ReviewedAcpLoginSupervisor;
  /** Test seam; can only shorten the fixed status read timeout. */
  statusTimeoutMs?: number;
}): Promise<void> {
  const { executor, scope, workdir, workspace, signal } = input;
  if (!executor.loginArgs) throw new Error('An isolated credential store has not been verified for this executor');
  if (!executor.loginStatus) throw new Error('No native login status readback is verified for this executor');
  const descriptor = executor.resolveDescriptor();
  const deviceRoot = await privateDirectory(nativeAcpDeviceStorageRoot(input.reviewRoot));
  const scopeDirectory = await privateDirectory(nativeAcpScopeStorageDirectory(deviceRoot, scope));
  const lock = await LocalStorageLock.acquire(scopeDirectory).catch(error => {
    if (error instanceof LocalStorageLockBusyError) throw new Error('The ACP device scope is in use. Stop its Local runtime before signing in.');
    throw error;
  });
  try {
    await input.revalidate();
    const storageRoot = await privateDirectory(nativeAcpRuntimeRoot(input.reviewRoot));
    const homes = await privateDirectory(path.join(storageRoot, 'homes'));
    const nativeHome = await privateDirectory(nativeHomePath(homes, scope, nativeWorkspaceId(workspace, workdir), executor.id));
    const loginDir = await privateDirectory(loginDirectoryPath(storageRoot, scope, executor.id, input.account));
    const readOnlyPaths = await approvedResources(executor.readOnlyPaths, storageRoot);
    if (!readOnlyPaths) throw new Error('The reviewed executor resources could not be opened');
    // Keep project hooks outside login. Codex uses a fresh home so a failed
    // attempt cannot clear the shared authorization used by other workspaces.
    const transaction = executor.stagedLogin ? await beginCodexLogin(storageRoot, loginDir) : undefined;
    const scratch = transaction?.workdir ?? await mkdtemp(path.join(storageRoot, 'login-'));
    const loginHome = transaction?.home ?? nativeHome;
    try {
      const supervisor = input.supervisor ?? new AgentProcessSupervisor();
      await executor.prepareHome?.(loginHome, { workdir: scratch, loginDir, login: Boolean(transaction) });
      const policyFor = (args: readonly string[]) =>
        processPolicy({ ...descriptor, args }, readOnlyPaths, scratch, loginHome, loginDir, executor, Boolean(transaction));
      await runInteractiveLogin(supervisor, policyFor(executor.loginArgs), signal);
      // The status readback is piped, so it never consumes terminal input, and uses
      // the same certified sandbox, scratch cwd and native home as the login.
      const statusPolicy = policyFor(executor.loginStatus.args);
      const observed = await readNativeLoginStatus(supervisor, statusPolicy, signal, input.statusTimeoutMs);
      executor.loginStatus.verify(observed, statusPolicy.env);
      if (transaction) await input.revalidate();
      signal.throwIfAborted();
      transaction?.commitVerified(signal);
    } finally {
      if (transaction) await transaction.close();
      else await rm(scratch, { recursive: true, force: true });
    }
  } finally {
    await lock.release();
  }
}

async function runInteractiveLogin(supervisor: ReviewedAcpLoginSupervisor, policy: AgentProcessPolicy, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const launch = await supervisor.launchInteractive({ ...policy, env: { ...policy.env, TERM: 'xterm-256color' } });
  if (launch.status === 'blocked') throw new Error(`Native login could not start (${launch.code})`);
  const cancel = () => { void launch.terminate().catch(() => undefined); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    if (signal.aborted) cancel();
    const result = await launch.completed;
    signal.throwIfAborted();
    if (result.code !== 0) throw new Error('The native login did not complete');
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

async function readNativeLoginStatus(supervisor: Supervisor, policy: AgentProcessPolicy,
  signal: AbortSignal, timeoutOverrideMs?: number): Promise<NativeLoginStatusObservation> {
  signal.throwIfAborted();
  const launch = await supervisor.launch(policy);
  if (launch.status === 'blocked') throw new Error(`The native login status could not be read (${launch.code})`);
  const timeoutMs = timeoutOverrideMs !== undefined && Number.isFinite(timeoutOverrideMs) && timeoutOverrideMs > 0
    ? Math.min(timeoutOverrideMs, NATIVE_LOGIN_STATUS_TIMEOUT_MS) : NATIVE_LOGIN_STATUS_TIMEOUT_MS;
  return captureStatusOutput(launch, signal, timeoutMs);
}

async function captureStatusOutput(launch: AgentProcessLaunch, signal: AbortSignal,
  timeoutMs: number): Promise<NativeLoginStatusObservation> {
  const chunks = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
  let size = 0;
  let failure: string | undefined;
  let reaping: Promise<void> | undefined;
  // Do not release the caller's writer lock or delete its scratch directory before reaping.
  const stop = (reason: string): void => {
    if (failure) return;
    failure = reason;
    reaping = launch.terminate().catch(() => undefined);
  };
  const collect = (stream: keyof typeof chunks) => (chunk: Buffer): void => {
    if (failure) return;
    size += chunk.length;
    if (size > NATIVE_LOGIN_STATUS_OUTPUT_LIMIT) {
      stop('The native login status was not a bounded document');
      return;
    }
    chunks[stream].push(chunk);
  };
  const [ onStdout, onStderr ] = [ collect('stdout'), collect('stderr') ];
  const onAbort = () => stop('The native login status was cancelled');
  const timer = setTimeout(() => stop('The native login status timed out'), timeoutMs);
  timer.unref?.();
  launch.child.stdout?.on('data', onStdout);
  launch.child.stderr?.on('data', onStderr);
  launch.child.stdin?.end();
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    if (signal.aborted) onAbort();
    const { code } = await launch.completed;
    if (failure) throw new Error(failure);
    // Only the executor's own check reads this. No status content is logged.
    return { code, stdout: Buffer.concat(chunks.stdout).toString('utf8'), stderr: Buffer.concat(chunks.stderr).toString('utf8') };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
    launch.child.stdout?.off('data', onStdout);
    launch.child.stderr?.off('data', onStderr);
    await reaping;
  }
}

/**
 * `claude auth status` is documented as JSON with exit 0 when logged in and 1
 * otherwise. Only a claude.ai subscription login counts as a scoped success here:
 * Console, API-key, helper, third-party and profile credentials are different
 * credential classes and stay unverified.
 */
function verifyClaudeLoginStatus(observed: NativeLoginStatusObservation, env: Readonly<Record<string, string>>): void {
  if (observed.code !== 0) throw new Error('The native login status did not report a completed sign-in');
  let document: unknown;
  try {
    document = JSON.parse(observed.stdout);
  } catch {
    throw new Error('The native login status was not valid JSON; the scoped login is unconfirmed');
  }
  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    throw new Error('The native login status was malformed; the scoped login is unconfirmed');
  }
  const status = document as Record<string, unknown>;
  if (status.loggedIn !== true) throw new Error('The official client reported no active login');
  if (status.authMethod !== 'claude.ai') {
    throw new Error('The official client reported a different authentication method');
  }
  // Only the exact directory programmed into the native environment proves the
  // reported login belongs to this workspace and not to the host or a sibling.
  if (!env.CLAUDE_CONFIG_DIR || status.configDirectory !== env.CLAUDE_CONFIG_DIR) {
    throw new Error('The official client reported a different configuration directory');
  }
}

/** `codex login status` names the kind of login on stderr. An API key is a different credential class. */
function verifyCodexLoginStatus({ code, stdout, stderr }: NativeLoginStatusObservation): void {
  const lines = `${stdout}\n${stderr}`.split('\n').map(line => line.trim());
  if (code !== 0 || !lines.includes('Logged in using ChatGPT')) throw new Error('The official client reported no ChatGPT login');
}

export interface ReviewedAcpInstallationOptions {
  storageRoot: string;
  executors: readonly (ReviewedAcpExecutor | ReviewedAcpExecutorSource)[];
  resolveContext: LocalAcpInstallation['resolveContext'];
  authorizeTaskWorkspace?: LocalAcpInstallation['authorizeTaskWorkspace'];
  enabledExecutors?: LocalAcpInstallation['enabledExecutors'];
  taskWorkspaces?: LocalAcpInstallation['taskWorkspaces'];
  verifyExecution?: LocalAcpInstallation['verifyExecution'];
  /** Resolves a previously approved local workspace. The Run body never supplies a local path. */
  resolveWorkspace(input: {
    scope: RunProjectionScope; executor: AcpRunnerType; workspace: string;
    threadId: string; runId: string; attemptId: string; signal: AbortSignal;
  }): Promise<{ workdir: string; routine?: RoutineWorkspaceScope; account?: string; repository?: string } | undefined>;
  /**
   * Where the owner's Pod grants are read, as the owner (`resolveContext`). The device's `routine`
   * declaration is only a ceiling: without this source, or without a grant in the Pod, every
   * request still reaches the owner.
   */
  podGrants?: PodGrantStore<StoreContext>;
  /** Test seam; can only shorten how long one read of the Pod grants answers (never beyond 60 seconds). */
  podGrantCacheMs?: number;
  supervisor?: Supervisor;
  /** Bounds for one in-memory history read; the defaults are fixed and bounded. */
  sessionHistoryLimits?: Partial<AcpSessionHistoryLimits>;
}

/** Converts reviewed local artifacts and an explicit host policy to installed native runtimes. */
export async function createReviewedAcpInstallation(options: ReviewedAcpInstallationOptions): Promise<LocalAcpInstallation> {
  const ids = new Set(options.executors.map(executor => executor.id));
  if (ids.size !== options.executors.length) throw new Error('Duplicate reviewed ACP executor');
  const storageRoot = await privateDirectory(options.storageRoot);
  const homes = await privateDirectory(path.join(storageRoot, 'homes'));
  const supervisor = options.supervisor ?? new AgentProcessSupervisor();
  const registrations: ExternalAgentRuntimeRegistration[] = [];
  const unavailableBackend: ExternalAgentRuntimeRegistration['backend'] = {
    async *start() { yield { type: 'error', message: 'This device requires a native ACP executor' }; },
  };
  const reviewed = new Map<AcpRunnerType, ReviewedExecutor>();
  const leases: LibraryLease<ReviewedAcpExecutor>[] = [];
  let db: SqliteDatabase | undefined;
  let closed = false;
  let closing: Promise<void> | undefined;

  function close(): Promise<void> {
    if (closing) return closing;
    closed = true;
    closing = (async () => {
      try {
        db?.close();
      } finally {
        await Promise.all(leases.map(lease => lease.close()));
      }
    })();
    return closing;
  }

  const approvedWorkdir = async (input: Parameters<ReviewedAcpInstallationOptions['resolveWorkspace']>[0]) => {
    if (closed || input.signal.aborted) return undefined;
    const allowed = await options.resolveWorkspace(input);
    if (closed || input.signal.aborted || !allowed || !path.isAbsolute(allowed.workdir)) return undefined;
    const workdir = await realpath(allowed.workdir).catch(() => undefined);
    return workdir && !contains(storageRoot, workdir) && !contains(workdir, storageRoot)
      ? { workdir, routine: allowed.routine, account: allowed.account, repository: allowed.repository } : undefined;
  };
  const grantAuthority = options.podGrants && createPodGrantAuthority({
    store: options.podGrants, resolveContext: (scope, signal) => options.resolveContext(scope, signal),
    ...(options.podGrantCacheMs !== undefined && Number.isFinite(options.podGrantCacheMs) && options.podGrantCacheMs > 0 &&
      { ttlMs: Math.min(options.podGrantCacheMs, POD_GRANT_CACHE_MS) }),
  });
  const sessionStore = (scope: RunProjectionScope, workspaceId: string, executor: AcpRunnerType, threadId: string) => {
    db ??= getSqliteRuntime().openDatabase(path.join(storageRoot, 'sessions.sqlite'));
    return new ExternalAgentSessionStore(db, {
      ...scope, workspaceId, executorId: executor, conversationId: createHash('sha256').update(threadId).digest('hex'),
    });
  };

  async function register(source: ReviewedAcpInstallationOptions['executors'][number]): Promise<void> {
    const { id } = source;
    let executor: ReviewedAcpExecutor;
    if ('acquire' in source) {
      try {
        const lease = await source.acquire();
        leases.push(lease);
        executor = lease.library;
      } catch (error) {
        const missing = (error as { code?: unknown } | undefined)?.code === 'module_not_staged';
        registrations.push({
          id, backend: unavailableBackend,
          capability: unavailable(id, [], 'The reviewed ACP adapter module could not be admitted',
            missing ? 'not-installed' : 'review-missing'),
        });
        return;
      }
    } else {
      executor = source;
    }
    if (executor.id !== id) {
      registrations.push({
        id, backend: unavailableBackend,
        capability: unavailable(id, [], 'The reviewed ACP adapter did not match this executor'),
      });
      return;
    }
    const inventory = resolveReviewedInventory(executor);
    if ('failure' in inventory) {
      registrations.push({ id, capability: inventory.failure, backend: unavailableBackend });
      return;
    }
    const { descriptor } = inventory;
    const readOnlyPaths = await approvedResources(executor.readOnlyPaths, storageRoot);
    const capability = readOnlyPaths
      ? await probe(executor, supervisor, descriptor, readOnlyPaths, storageRoot)
      : unavailable(id, descriptor.args, 'Reviewed resources overlap private storage or could not be opened');
    // A history read needs the same signed-off executable and a successful
    // probe; an unavailable executor never starts a client for display either.
    if (readOnlyPaths && capability.status === 'available') {
      const { proxy, nativeEnvironment, sharesLogin, prepareHome, stagedLogin, loginArgs, loginStatus, remoteLogin } = executor;
      reviewed.set(id, { descriptor, readOnlyPaths, proxy, nativeEnvironment, sharesLogin, prepareHome, stagedLogin, loginArgs, loginStatus, remoteLogin });
    }
    registrations.push({
      id,
      capability,
      backend: new AcpAgentRuntime({ supervised: {
        supervisor,
        // A separately installed Claude CLI must not receive session MCP servers
        // or their credentials through this installation's launch policy.
        ...(executor.rejectSessionMcp ? { rejectSessionMcp: true } : {}),
        validateDescriptor: candidate => candidate === descriptor ? undefined : 'Executor descriptor changed',
        resolveLaunch: async (input: LaunchInput) => {
          const binding = input.localExecution;
          if (!readOnlyPaths || closed || input.signal.aborted || input.runnerType !== id || !binding || !input.runId ||
              input.worktree || !hasBoundAcpContext(input.context, binding.scope)) return undefined;
          const { scope, attemptId } = binding;
          const approvedWorkspace = await approvedWorkdir({
            scope, workspace: input.workspace, threadId: input.threadId, runId: input.runId,
            attemptId, executor: id, signal: input.signal,
          });
          if (!approvedWorkspace) return undefined;
          const { workdir, routine, account, repository } = approvedWorkspace;

          const workspaceId = nativeWorkspaceId(input.workspace, workdir);
          // Files a worker leaves in its home must not be loaded by a SuperAgent that holds control.
          const homeRole = executor.prepareRun && binding.superAgentControl ? `${id}-superagent` : id;
          const nativeHome = await privateDirectory(nativeHomePath(homes, scope, workspaceId, homeRole));
          const loginDir = await privateDirectory(loginDirectoryPath(storageRoot, scope, id, account));
          if (closed || input.signal.aborted) return undefined;
          const store = sessionStore(scope, workspaceId, id, input.threadId);
          const previous = store.read(attemptId);
          // Only a completed sign-in may relaunch an attempt, and only while it is still the current one.
          if (previous.status !== (input.continuesAttempt ? 'current' : 'stale')) return undefined;
          const expectedPredecessor = previous.status === 'current'
            ? previous.binding.predecessorAttemptId : previous.currentAttemptId;

          const basePolicy = processPolicy(descriptor, readOnlyPaths, workdir, nativeHome, loginDir, executor);
          await executor.prepareHome?.(nativeHome, { workdir, loginDir });
          if (executor.prepareRun && !binding.modelAccess) return undefined;
          const runEnv = await executor.prepareRun?.(nativeHome, binding.modelAccess!) ?? {};
          const controlEnv = buildSuperAgentControlEnv(binding.superAgentControl, basePolicy.env.PATH ?? PATH_FALLBACK);
          const hasControl = Object.keys(controlEnv).length > 0;
          const policy: AgentProcessPolicy = {
            ...basePolicy, env: { ...basePolicy.env, ...runEnv, ...controlEnv },
            directLoopback: Boolean(executor.prepareRun) || hasControl,
            envAllowlist: [ ...basePolicy.envAllowlist ?? [], ...Object.keys(runEnv), ...Object.keys(controlEnv) ],
            // The command and its credential follow the confirmed SuperAgent environment, never a worker's.
            ...(hasControl && binding.superAgentControl && {
              readOnlyPaths: [ ...new Set([ ...readOnlyPaths, ...binding.superAgentControl.cliReadOnlyPaths ?? [],
                binding.superAgentControl.credentialFile ]) ],
            }),
          };
          const roots = { workspace: workdir, scratch: path.join(nativeHome, 'tmp') };
          return {
            policy,
            nativeSession: { store, attempt: { attemptId, expectedPredecessor } },
            // In a copy made for this task nothing inside it is asked. In the owner's own directory
            // routine work is answered directly only while the owner's declaration for this workspace
            // (the device ceiling) and a grant in the owner's Pod both allow it; everything else
            // still reaches the owner through the Run's bridge. The judgement sees the operation
            // and the task's target, never the executor.
            permissionBridge: binding.permissionBridge && (repository
              ? withWorkCopyAutonomy(withWorkspaceRoots(binding.permissionBridge, roots), roots)
              : withRoutineWorkspaceApprovals(
                withWorkspaceRoots(binding.permissionBridge, roots), roots, routine,
                grantAuthority && ((actions, signal) => grantAuthority.authorize(
                  scope, { targets: [ input.workspace ], actions }, signal)))),
          };
        },
      } }),
    });
  }

  try {
    for (const source of options.executors) await register(source);
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Native ACP initialization and cleanup failed');
    }
    throw error;
  }

  return {
    registry: new AgentRuntimeRegistry(unavailableBackend, registrations),
    resolveContext: options.resolveContext,
    authorizeTaskWorkspace: options.authorizeTaskWorkspace,
    enabledExecutors: options.enabledExecutors,
    taskWorkspaces: options.taskWorkspaces,
    verifyExecution: options.verifyExecution,
    async hasNativeSession(input) {
      const workdir = (await approvedWorkdir(input))?.workdir;
      return Boolean(workdir && !closed && !input.signal.aborted &&
        sessionStore(input.scope, nativeWorkspaceId(input.workspace, workdir), input.executor, input.threadId).hasConfirmedSession());
    },
    async loginAccount(input) {
      return (await approvedWorkdir(input))?.account;
    },
    async openLogin(input) {
      const signedOff = reviewed.get(input.executor);
      const { loginArgs, loginStatus, remoteLogin } = signedOff ?? {};
      if (!signedOff || !loginArgs || !loginStatus || !remoteLogin) return undefined;
      const { workdir, account } = await approvedWorkdir(input) ?? {};
      if (!workdir) return undefined;
      // The device owns the scope. Codex additionally serializes publication of
      // the shared account while authenticating in a fresh restricted home.
      const nativeHome = await privateDirectory(
        nativeHomePath(homes, input.scope, nativeWorkspaceId(input.workspace, workdir), input.executor));
      const loginDir = await privateDirectory(loginDirectoryPath(storageRoot, input.scope, input.executor, account));
      // Keep project hooks and settings outside the login sandbox.
      const transaction = signedOff.stagedLogin ? await beginCodexLogin(storageRoot, loginDir) : undefined;
      const scratch = transaction?.workdir ?? await mkdtemp(path.join(storageRoot, 'login-'));
      const loginHome = transaction?.home ?? nativeHome;
      const cancel = new AbortController();
      const signal = AbortSignal.any([input.signal, cancel.signal]);
      const cleanup = () => transaction ? transaction.close() : rm(scratch, { recursive: true, force: true });
      try {
        await signedOff.prepareHome?.(loginHome, { workdir: scratch, loginDir, login: Boolean(transaction) });
        const policyFor = (args: readonly string[]) =>
          processPolicy({ ...signedOff.descriptor, args }, signedOff.readOnlyPaths, scratch, loginHome, loginDir, signedOff, Boolean(transaction));
        const statusPolicy = policyFor(loginStatus.args);
        const launch = await supervisor.launch(policyFor(loginArgs));
        if (launch.status === 'blocked') throw new Error(`Native login could not start (${launch.code})`);
        const session = await openNativeLoginSession({
          launch, spec: remoteLogin, signal,
          confirm: async () => loginStatus.verify(
            await readNativeLoginStatus(supervisor, statusPolicy, signal), statusPolicy.env),
        });
        if (!transaction) return { ...session, close: () => session.close().finally(cleanup) };
        const finished = session.finished.then(async accepted => {
          if (!accepted || signal.aborted) return false;
          const current = await approvedWorkdir(input);
          if (closed || current?.workdir !== workdir || current.account !== account) return false;
          signal.throwIfAborted();
          transaction.commitVerified(signal);
          return true;
        }).catch(error => {
          if (error instanceof NativeLoginOwnerReviewRequiredError) throw error;
          return false;
        });
        // Observe rejection even before the bridge attaches; callers still receive it.
        void finished.catch(() => undefined);
        return {
          ...session, finished,
          settle: async () => { await session.settle(); return await finished ? 'accepted' : 'failed'; },
          submit: async code => {
            const result = await session.submit(code);
            return result === 'accepted' && !await finished ? 'failed' : result;
          },
          close: async () => {
            cancel.abort();
            try { await session.close(); await finished; } finally { await cleanup(); }
          },
        };
      } catch (error) {
        await cleanup();
        throw error;
      }
    },
    async readSessionHistory(input) {
      const signedOff = reviewed.get(input.executor);
      if (!signedOff) return historyUnavailable('this executor is not available for display history');
      if (!isAttemptId(input.attemptId)) return historyMissing('the execution attempt is invalid');
      const { workdir, account } = await approvedWorkdir(input) ?? {};
      if (!workdir || closed || input.signal.aborted) {
        return historyUnavailable('the approved workspace is unavailable');
      }
      const workspaceId = nativeWorkspaceId(input.workspace, workdir);
      // The exact live binding is the only authority for the native session id;
      // the caller supplies an attempt, never a session id.
      const store = sessionStore(input.scope, workspaceId, input.executor, input.threadId);
      const bound = store.read(input.attemptId);
      if (bound.status !== 'current') return historyMissing('this attempt is no longer the live binding');
      const sessionId = bound.binding.nativeSessionId;
      if (!sessionId || bound.binding.sessionAttemptId !== input.attemptId) {
        return historyMissing('this attempt has no confirmed native session');
      }

      // Same descriptor, workspace directory and native home as the signed-off
      // launch policy captured at installation time.
      const directory = nativeHomePath(homes, input.scope, workspaceId, input.executor);
      const nativeHome = await existingPrivateDirectory(directory).catch(() => undefined);
      const loginDir = await privateDirectory(loginDirectoryPath(storageRoot, input.scope, input.executor, account)).catch(() => undefined);
      if (!nativeHome || !loginDir) return historyUnavailable('the native session storage is unavailable');
      if (closed || input.signal.aborted) return historyUnavailable('the installation is closing');

      // Display history is a convenience surface: a launch or protocol failure
      // becomes `unavailable` and never escapes as a request failure.
      const readHistory = async () => {
        // The same conversation may be running, so its home stays as it is.
        await signedOff.prepareHome?.(nativeHome, { workdir, loginDir, shared: true });
        return readAcpSessionHistory({
          policy: processPolicy(signedOff.descriptor, signedOff.readOnlyPaths, workdir, nativeHome, loginDir, signedOff),
          supervisor,
          sessionId,
          signal: input.signal,
          limits: options.sessionHistoryLimits,
        });
      };
      const result: AcpSessionHistoryReadResult = await readHistory().catch(() => historyUnavailable('the native session history could not be read'));
      // The binding may have been replaced while the agent was replaying. The
      // display must never mix one attempt's history with another's, so the
      // items are discarded rather than returned.
      const after = store.read(input.attemptId);
      if (closed || input.signal.aborted || after.status !== 'current' ||
          after.binding.nativeSessionId !== sessionId) {
        return historyUnavailable(result.reason ?? 'the execution attempt changed during the read');
      }
      return result;
    },
    close,
  };
}

async function probe(executor: ReviewedAcpExecutor, supervisor: Supervisor, descriptor: AgentExecutableDescriptor,
  readOnlyPaths: readonly string[], storageRoot: string): Promise<ExternalAgentRuntimeCapability> {
  const probeDir = await mkdtemp(path.join(storageRoot, 'probe-'));
  try {
    const workdir = await privateDirectory(path.join(probeDir, 'workspace'));
    const home = await privateDirectory(path.join(probeDir, 'session'));
    // A probe never sees the owner's login.
    const loginDir = await privateDirectory(path.join(probeDir, 'login'));
    await executor.prepareHome?.(home, { workdir, loginDir });
    const capability = await executor.probe(supervisor, processPolicy(descriptor, readOnlyPaths, workdir, home, loginDir, executor));
    const identity = capability.executable;
    if (capability.id === executor.id && (capability.status !== 'available' ||
        (identity?.id === descriptor.id && identity.path === descriptor.executable &&
          identity.version === descriptor.version.expected && JSON.stringify(capability.argv) === JSON.stringify(descriptor.args)))) {
      return capability;
    }
  } catch {
    // A failed executor probe leaves other reviewed executors available independently.
  } finally {
    await rm(probeDir, { recursive: true, force: true });
  }
  return unavailable(executor.id, descriptor.args, 'Reviewed executor could not confirm its ACP installation');
}

function resolveReviewedInventory(executor: ReviewedAcpExecutor):
  { descriptor: AgentExecutableDescriptor } | { failure: ExternalAgentRuntimeCapability } {
  try {
    return { descriptor: structuredClone(executor.resolveDescriptor()) };
  } catch (error) {
    // The review can outlive its installed files. Keep its status and leave sibling executors usable.
    const missing = error instanceof Error && (error as NodeJS.ErrnoException).code === 'ENOENT';
    return { failure: missing
      ? unavailable(executor.id, [], 'A reviewed executable is no longer installed', 'not-installed')
      : unavailable(executor.id, [], 'The reviewed executable inventory could not be verified'),
    };
  }
}

function unavailable(id: AcpRunnerType, argv: readonly string[], reason: string,
  reasonCode: TaskExecutorReasonCode = 'review-missing'): ExternalAgentRuntimeCapability {
  return {
    id, protocol: 'acp', argv, executable: null, status: 'unavailable',
    lifecycle: { installed: false, probed: false, authenticated: 'unknown', verified: false },
    capabilities: [], missingCapabilities: REQUIRED_ACP_CAPABILITIES, unsupportedCapabilities: [],
    reasonCode,
    reason,
  };
}

async function approvedResources(paths: readonly string[], storageRoot: string): Promise<string[] | undefined> {
  const resolved = await Promise.all(paths.map(directory => realpath(directory))).catch(() => undefined);
  if (!resolved || resolved.some(directory => contains(directory, storageRoot) || contains(storageRoot, directory))) return undefined;
  return resolved;
}

function historyMissing(reason: string): AcpSessionHistoryReadResult {
  return { status: 'missing', items: [], reason };
}

function historyUnavailable(reason: string): AcpSessionHistoryReadResult {
  return { status: 'unavailable', items: [], reason };
}

function isAttemptId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 &&
    value.trim() === value && !/[\u0000-\u001f\u007f]/u.test(value);
}

function nativeWorkspaceId(workspace: string, workdir: string): string {
  return createHash('sha256').update(JSON.stringify([workspace, workdir])).digest('hex');
}

function nativeHomePath(homes: string, scope: RunProjectionScope, workspaceId: string, owner: string): string {
  const identity = JSON.stringify([runExecutionScopeKey(scope), workspaceId, owner]);
  return path.join(homes, createHash('sha256').update(identity).digest('hex'));
}

/** One login per owner, device, executor and named account, whatever the workspace. */
function loginDirectoryPath(storageRoot: string, scope: RunProjectionScope, executor: AcpRunnerType, account?: string): string {
  const identity = JSON.stringify([runExecutionScopeKey(scope), executor, ...(account ? [account] : [])]);
  return path.join(storageRoot, 'logins', createHash('sha256').update(identity).digest('hex'));
}

function processPolicy(descriptor: AgentExecutableDescriptor, readOnlyPaths: readonly string[], workdir: string,
  sessionDir: string, loginDir: string, executor: NativeHomeSpec, stagedLogin = false): AgentProcessPolicy {
  const env = executor.nativeEnvironment?.(sessionDir, descriptor, loginDir) ?? {};
  return {
    descriptor, workdir, sessionDir, ...(executor.sharesLogin && !stagedLogin && { loginDir }), bindings: { workspaceRoot: workdir, sessionRoot: sessionDir },
    readOnlyPaths, env, envAllowlist: Object.keys(env), ...(executor.proxy && { proxy: executor.proxy }),
  };
}

async function privateDirectory(directory: string): Promise<string> {
  if (!path.isAbsolute(directory)) throw new Error('Native ACP storage must be an absolute directory');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  return existingPrivateDirectory(directory);
}

async function existingPrivateDirectory(directory: string): Promise<string> {
  const stat = await lstat(directory);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0) throw new Error('Native ACP storage must be private');
  return realpath(directory);
}

function contains(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}
