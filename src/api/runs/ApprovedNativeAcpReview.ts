import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { homedir } from 'node:os';
import { readPrivateDeviceFile, writePrivateDeviceFile } from './PrivateDeviceFile';
import { createTrustedAgyExecutable } from './AgyAcpCapability';
import type { ReviewedCodexAcpBundle } from './CodexAcpCapability';
import type { AcpRunnerType } from './AgentRuntimeTypes';
import type { AgentExecutablePin } from './AgentProcessSupervisor';
import { MODULE_VERSION_PATTERN, type LibraryLease } from '../../runtime/capability-library';
import { InstalledClaudeAcpAdapter } from './InstalledClaudeAcpAdapter';
import {
  loginReviewedAcpExecutor, reviewedAgyAcpExecutor, reviewedClaudeAcpExecutor, reviewedCodexAcpExecutor, reviewedDshAcpExecutor,
  type ReviewedAcpExecutor, type ReviewedAcpInstallationOptions,
} from './createReviewedAcpInstallation';
import { createLocalDevicePodContext, type LocalDevicePodAccess } from './LocalPiDeviceAccess';
import { runExecutionScopeKey, type RunProjectionScope } from './RunProjectionOutbox';
import { normalizeProviderProxyUrl } from '../service/provider-http-policy';
import { normalizeVerifiedPodRoot } from '../ai-gateway/pod/PodBaseUrlResolver';
import { parseRoutineWorkspaceScope, type RoutineWorkspaceScope } from './RoutineWorkspaceApprovals';
import { TASK_CREDENTIAL_REF_PREFIX } from '../tasks/TaskCredentialStore';

export const NATIVE_ACP_REVIEW_FILENAME = 'native-acp-review.json';
const REVIEW_SIZE_LIMIT = 64 * 1024;

/**
 * The single declaration of executors that may appear in an approved native
 * ACP review. Parsing scopes and executor entries and the login CLI all read
 * this table instead of spelling out executor names separately.
 */
export const APPROVABLE_NATIVE_ACP_EXECUTORS = [ 'agy', 'claude', 'codex', 'dsh' ] as const;
export type ApprovableNativeAcpExecutor = typeof APPROVABLE_NATIVE_ACP_EXECUTORS[number];

export function isApprovableNativeAcpExecutor(value: unknown): value is ApprovableNativeAcpExecutor {
  return typeof value === 'string' && (APPROVABLE_NATIVE_ACP_EXECUTORS as readonly string[]).includes(value);
}

type ReviewOptions = Omit<ReviewedAcpInstallationOptions, 'storageRoot'>;

interface WorkspaceApproval {
  uri: string;
  directory: string;
  executor: AcpRunnerType;
  /** Routine operations the owner chose not to be asked about in this workspace. */
  routine?: RoutineWorkspaceScope;
  /** The owner's name for the vendor account this workspace signs in with; the default account when absent. */
  account?: string;
}

interface ScopeApproval {
  scope: RunProjectionScope;
  grant: LocalDevicePodAccess['grant'];
  workspaces: WorkspaceApproval[];
}

interface ModuleAdapterApproval {
  packageVersion: string;
  sha256: string;
}

type ExecutorApproval =
  | ({ id: 'agy'; version: string; model?: string; models?: readonly string[]; proxy?: string } & AgentExecutablePin)
  | {
    id: 'claude'; version: string; adapter: AgentExecutablePin | ModuleAdapterApproval; cli: AgentExecutablePin;
    /** The reviewed Claude CLI is the separately installed absolute file, not the adapter sibling. */
    cliSource?: 'installed';
    /** The model this Claude starts with; its own default when absent. */
    model?: string;
    /** Additional or full set of models this Claude is approved to run. */
    models?: readonly string[];
    /** The owner's check that must pass before every start of this Claude. */
    startCheck?: AgentExecutablePin;
    /** The proxy this Claude connects through; the host's proxy settings when absent. */
    proxy?: string;
  }
  | ({ id: 'codex'; models?: readonly string[] } & ReviewedCodexAcpBundle)
  | { id: 'dsh'; version: string; node: AgentExecutablePin; entry: AgentExecutablePin; model?: string; models?: readonly string[] };

/** Deduplicated approved models for one executor, keeping `model` first followed by any entries in `models`. */
export function approvedModelsForExecutor(executor: { model?: string; models?: readonly string[] }): string[] {
  const ordered: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: string | undefined) => {
    if (typeof candidate !== 'string') return;
    const value = candidate.trim();
    if (!value || seen.has(value)) return;
    seen.add(value);
    ordered.push(value);
  };
  add(executor.model);
  for (const model of executor.models ?? []) add(model);
  return ordered;
}

interface DeviceReview {
  scopes: Map<string, ScopeApproval>;
  executors: Map<AcpRunnerType, ExecutorApproval>;
}

/** Requires an exact scope authorized in the private machine-owned review. */
export async function loginApprovedNativeAcp(input: {
  reviewRoot: string;
  scope: RunProjectionScope;
  workspace: string;
  executor: AcpRunnerType;
  installAdapter?: boolean;
  signal: AbortSignal;
}): Promise<void> {
  const { reviewRoot, scope, workspace, executor, signal } = input;
  signal.throwIfAborted();
  const raw = await readReview(reviewRoot);
  if (!raw) throw new Error('No native ACP review is installed');
  const review = parseReview(raw, scope.deviceId);
  const approved = review.scopes.get(runExecutionScopeKey(scope));
  const executable = review.executors.get(executor);
  const approval = approved?.workspaces.find(entry => entry.executor === executor && entry.uri === workspace);
  const workdir = await resolveApprovedWorkdir(reviewRoot, approval);
  if (!approved || !workdir || !executable) throw new Error('The selected workspace and executor are not approved');
  const source = reviewedExecutor(executable, review);
  const revalidate = async () => {
    signal.throwIfAborted();
    if (!(await readReview(reviewRoot))?.equals(raw)) {
      throw new Error('The native ACP review changed. Select the workspace again.');
    }
    if (await resolveApprovedWorkdir(reviewRoot, approval) !== workdir) {
      throw new Error('The approved native workspace changed');
    }
    signal.throwIfAborted();
  };
  if (input.installAdapter && !('install' in source)) throw new Error('This review does not authorize an optional Claude ACP package');
  await revalidate();
  const login = (checked: ReviewedAcpExecutor) => loginReviewedAcpExecutor({
    reviewRoot, scope: approved.scope, workspace, workdir, account: approval?.account, executor: checked, signal, revalidate,
  });
  if (!('install' in source)) {
    await login(source);
    return;
  }
  const lease = await (input.installAdapter ? source.install() : source.acquire());
  try {
    await login(lease.library);
  } finally {
    await lease.close();
  }
}

/** The approval file as the owner's own tool edits it. Every read and write goes through the same parser the runtime uses. */
export interface NativeAcpReviewDocument {
  schemaVersion: 1;
  deviceId: string;
  executors: Array<{ id: ApprovableNativeAcpExecutor; version: string; model?: string; models?: readonly string[]; proxy?: string } & Record<string, unknown>>;
  scopes: Array<{
    webId: string;
    podIri: string;
    grant: LocalDevicePodAccess['grant'];
    workspaces: WorkspaceApproval[];
  }>;
}

export async function readNativeAcpReviewDocument(storageRoot: string): Promise<NativeAcpReviewDocument | undefined> {
  const raw = await readReview(storageRoot);
  if (!raw) return undefined;
  const document = JSON.parse(raw.toString('utf8')) as NativeAcpReviewDocument;
  parseReview(raw, text(asRecord(document).deviceId));
  return document;
}

/** Replace the approval file in one step, so a running reader sees either the old approval or the new one. */
export async function writeNativeAcpReviewDocument(storageRoot: string, document: NativeAcpReviewDocument): Promise<void> {
  const raw = Buffer.from(JSON.stringify(document, null, 2) + '\n');
  if (raw.length > REVIEW_SIZE_LIMIT) throw new Error('Native ACP review is too large');
  parseReview(raw, document.deviceId);
  await writePrivateDeviceFile(path.join(storageRoot, NATIVE_ACP_REVIEW_FILENAME), raw);
}

function reviewedExecutor(executor: ExecutorApproval, review: DeviceReview) {
  if (executor.id === 'agy') {
    const { proxy, model: _model, models: _models, ...pinned } = executor;
    const trusted = createTrustedAgyExecutable({
      ...pinned, writableRoots: [...review.scopes.values()].flatMap(scope => scope.workspaces.map(workspace => workspace.directory)),
    });
    return { ...reviewedAgyAcpExecutor(trusted), proxy };
  }
  if (executor.id === 'dsh') {
    return reviewedDshAcpExecutor({ node: executor.node, entry: executor.entry, version: executor.version });
  }
  if (executor.id === 'codex') return reviewedCodexAcpExecutor(executor);
  const { adapter, cli, version, cliSource, model, startCheck, proxy } = executor;
  if ('executable' in adapter) return reviewedClaudeAcpExecutor({ adapter, cli, version, cliSource, model, startCheck, proxy });
  const reference = { packageVersion: adapter.packageVersion, adapterSha256: adapter.sha256, adapterVersion: version };
  const module = new InstalledClaudeAcpAdapter(reference);
  async function bind(admission: Promise<LibraryLease<AgentExecutablePin>>): Promise<LibraryLease<ReviewedAcpExecutor>> {
    const lease = await admission;
    return {
      library: reviewedClaudeAcpExecutor({ adapter: lease.library, cli, version, cliSource, model, startCheck, proxy }),
      close: () => lease.close(),
    };
  }
  return {
    id: 'claude' as const,
    acquire: () => bind(module.load()),
    install: () => bind(module.loadFirstUse({ packageVersion: reference.packageVersion })),
  };
}

/**
 * Work copies the device itself makes for tasks that name a repository. They are not in the review file: the
 * owner approved the repository's registration instead, and the directory of a copy is only ever one this
 * resolver found in its own ledger.
 */
export interface ManagedWorkspaceResolver {
  resolve(input: { workspace: string; executor: AcpRunnerType }): Promise<{ workdir: string; routine?: RoutineWorkspaceScope; repository: string } | undefined>;
  /** The executors the owner allowed for at least one registered repository. */
  harnesses(): Promise<readonly string[]>;
}

/** Read the host's explicit approval. Missing approval leaves optional executors disabled. */
export async function loadApprovedNativeAcpReview(input: Pick<LocalDevicePodAccess, 'taskCredentials' | 'resolvePod'> & {
  storageRoot: string;
  deviceId: string;
  /**
   * Where the owner's Pod grants are read. A workspace's `routine` declaration is only a device
   * ceiling: without this source every request still reaches the owner.
   */
  podGrants?: ReviewOptions['podGrants'];
  /** Where the directory of a work copy comes from. A copy is approved only for a reviewed executor the repository allows. */
  managedWorkspaces?: ManagedWorkspaceResolver;
}): Promise<ReviewOptions | undefined> {
  const raw = await readReview(input.storageRoot);
  if (!raw) return undefined;
  const approved = parseReview(raw, input.deviceId);
  const executors = [...approved.executors.values()].map(executor => reviewedExecutor(executor, approved));

  const readCurrent = async (signal: AbortSignal): Promise<DeviceReview | undefined> => {
    signal.throwIfAborted();
    try {
      const current = await readReview(input.storageRoot);
      if (!current) return undefined;
      return current.equals(raw) ? approved : parseReview(current, input.deviceId);
    } catch {
      return undefined;
    } finally {
      signal.throwIfAborted();
    }
  };
  const matchScope = (scope: RunProjectionScope, current: DeviceReview) => {
    const key = runExecutionScopeKey(scope);
    const prior = approved.scopes.get(key);
    const live = current.scopes.get(key);
    return prior && live && prior.grant.credentialRef === live.grant.credentialRef && prior.grant.version === live.grant.version
      ? { prior, live } : undefined;
  };
  const activeWorkspaces = (scope: RunProjectionScope, executor: AcpRunnerType, current: DeviceReview) => {
    const priorExecutor = approved.executors.get(executor);
    const liveExecutor = current.executors.get(executor);
    if (!priorExecutor || !liveExecutor || JSON.stringify(priorExecutor) !== JSON.stringify(liveExecutor)) return [];
    const pair = matchScope(scope, current);
    return pair?.prior.workspaces.flatMap(entry => {
      const live = pair.live.workspaces.find(candidate =>
        candidate.executor === executor && candidate.uri === entry.uri && candidate.directory === entry.directory);
      if (entry.executor !== executor || !live) return [];
      // A changed routine declaration or account takes effect only when the review is loaded again.
      return JSON.stringify(live.routine) === JSON.stringify(entry.routine) ? [ entry ] : [ { ...entry, routine: undefined } ];
    }) ?? [];
  };
  /** Whether this executor is the one the owner reviewed, unchanged since the review was loaded. */
  const unchangedExecutor = (executor: AcpRunnerType, current: DeviceReview) => {
    const prior = approved.executors.get(executor);
    const live = current.executors.get(executor);
    return Boolean(prior && live && JSON.stringify(prior) === JSON.stringify(live));
  };
  const approvedWorkspace = async ({ scope, workspace, executor, signal }: {
    scope: RunProjectionScope; workspace: string; executor: AcpRunnerType; signal: AbortSignal;
  }): Promise<{ workdir: string; routine?: RoutineWorkspaceScope; account?: string; repository?: string } | undefined> => {
    const current = await readCurrent(signal);
    const approval = current && activeWorkspaces(scope, executor, current).find(entry => entry.uri === workspace);
    const workdir = await resolveApprovedWorkdir(input.storageRoot, approval);
    signal.throwIfAborted();
    if (workdir) {
      return {
        workdir, ...(approval?.routine && { routine: approval.routine }), ...(approval?.account && { account: approval.account }),
      };
    }
    if (!current || !input.managedWorkspaces || !matchScope(scope, current) || !unchangedExecutor(executor, current)) return undefined;
    const copy = await input.managedWorkspaces.resolve({ workspace, executor });
    signal.throwIfAborted();
    return copy && { workdir: copy.workdir, repository: copy.repository, ...(copy.routine && { routine: copy.routine }) };
  };

  return {
    executors,
    ...(input.podGrants && { podGrants: input.podGrants }),
    async resolveContext(scope, signal) {
      const review = await readCurrent(signal);
      const match = review && matchScope(scope, review);
      if (!match) return undefined;
      return createLocalDevicePodContext({ ...input, scope: match.prior.scope, grant: match.prior.grant })(signal);
    },
    async enabledExecutors(scope, signal) {
      const review = await readCurrent(signal);
      if (!review) return [];
      const repositories = new Set(await input.managedWorkspaces?.harnesses() ?? []);
      signal.throwIfAborted();
      return [...approved.executors.keys()].filter(executor => activeWorkspaces(scope, executor, review).length > 0 ||
        (repositories.has(executor) && Boolean(matchScope(scope, review)) && unchangedExecutor(executor, review)));
    },
    async taskWorkspaces(scope, signal) {
      const review = await readCurrent(signal);
      if (!review) return [];
      return [...approved.executors.keys()].flatMap(executor =>
        activeWorkspaces(scope, executor, review).map(({ uri }) => ({ workspace: uri, runner: `acp:${executor}` as const })));
    },
    async authorizeTaskWorkspace(approval) { return Boolean(await approvedWorkspace(approval)); },
    async verifyExecution(approval) {
      if (!await approvedWorkspace(approval)) return false;
      // This authority check is local. Cloud Pod outages must not cancel an accepted turn.
      const scope = approved.scopes.get(runExecutionScopeKey(approval.scope))!;
      const lease = await input.taskCredentials.forRef({ ownerWebId: scope.scope.webId, ...scope.grant });
      approval.signal.throwIfAborted();
      return lease?.credentialRef === scope.grant.credentialRef && lease.version === scope.grant.version;
    },
    resolveWorkspace: approvedWorkspace,
  };
}

async function resolveApprovedWorkdir(storageRoot: string, approval?: WorkspaceApproval): Promise<string | undefined> {
  if (!approval) return undefined;
  const workdir = await realpath(approval.directory).catch(() => undefined);
  if (workdir !== approval.directory || contains(workdir, storageRoot) ||
      contains(storageRoot, workdir) || contains(workdir, homedir()) ||
      !(await lstat(workdir).catch(() => undefined))?.isDirectory()) return undefined;
  return workdir;
}

function parseReview(raw: Buffer, deviceId: string): DeviceReview {
  const document = asRecord(JSON.parse(raw.toString('utf8')));
  if (document.schemaVersion !== 1 || document.deviceId !== deviceId) throw new Error('Invalid native ACP device review');
  const scopes = new Map<string, ScopeApproval>();
  const approvedDirectories: { scope: string; workspace: WorkspaceApproval }[] = [];
  for (const entry of asList(document.scopes)) {
    const scope = parseScope(entry, deviceId);
    const key = runExecutionScopeKey(scope.scope);
    if (scopes.has(key)) throw new Error('Duplicate native ACP scope review');
    for (const workspace of scope.workspaces) {
      if (approvedDirectories.some(previous =>
        (previous.scope !== key || previous.workspace.uri !== workspace.uri) &&
        (contains(workspace.directory, previous.workspace.directory) ||
          contains(previous.workspace.directory, workspace.directory)))) {
        throw new Error('Overlapping native ACP workspace approvals');
      }
      approvedDirectories.push({ scope: key, workspace });
    }
    scopes.set(key, scope);
  }
  return { scopes, executors: parseExecutors(document.executors) };
}

function parseScope(value: unknown, deviceId: string): ScopeApproval {
  const row = asRecord(value);
  const scope = { webId: text(row.webId), podIri: normalizeVerifiedPodRoot(text(row.podIri)), deviceId };
  const grant = asRecord(row.grant);
  const credentialRef = text(grant.credentialRef);
  const version = grant.version;
  if (!credentialRef.startsWith(TASK_CREDENTIAL_REF_PREFIX) || typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) {
    throw new Error('Invalid native ACP scope grant');
  }
  const workspaces = asList(row.workspaces).map((entry): WorkspaceApproval => {
    const workspace = asRecord(entry);
    const uri = normalizeVerifiedPodRoot(text(workspace.uri));
    const directory = absolutePath(workspace.directory);
    const executor = workspace.executor;
    if (!uri.startsWith(scope.podIri) || !isApprovableNativeAcpExecutor(executor)) {
      throw new Error('Invalid native ACP workspace review');
    }
    const routine = workspace.routine === undefined ? undefined : parseRoutineWorkspaceScope(workspace.routine);
    const account = workspace.account === undefined ? undefined : accountName(workspace.account);
    return { uri, directory, executor, ...(routine && { routine }), ...(account && { account }) };
  });
  const keys = new Set(workspaces.map(({ uri, executor }) => JSON.stringify([uri, executor])));
  if (keys.size !== workspaces.length) throw new Error('Duplicate native ACP workspace review');
  return { scope, grant: { credentialRef, version }, workspaces };
}

function parseExecutors(value: unknown): DeviceReview['executors'] {
  const executors: DeviceReview['executors'] = new Map();
  for (const entry of asList(value)) {
    const row = asRecord(entry);
    const version = text(row.version);
    const id = row.id;
    if (!isApprovableNativeAcpExecutor(id)) throw new Error('Unsupported native ACP executor review');
    if (executors.has(id)) throw new Error('Duplicate native ACP executor review');
    const reviewed: ExecutorApproval = id === 'agy'
      ? { id, ...pin(row), version, ...approvedModelFields(row), ...(row.proxy !== undefined && { proxy: proxyAddress(row.proxy) }) }
      : id === 'dsh' ? parseDshReview(row, version)
        : id === 'codex' ? parseCodexReview(row, version) : parseClaudeReview(row, version);
    executors.set(id, reviewed);
  }
  return executors;
}

function parseDshReview(row: Record<string, unknown>, version: string): ExecutorApproval {
  closedShape(row, [ 'id', 'version', 'node', 'entry', 'model', 'models' ]);
  return { id: 'dsh', node: closedPin(row.node), entry: closedPin(row.entry), version, ...approvedModelFields(row) };
}

function parseCodexReview(row: Record<string, unknown>, version: string): ExecutorApproval {
  closedShape(row, [ 'id', 'version', 'node', 'entry', 'cli', 'model', 'models', 'startCheck', 'proxy' ]);
  return {
    id: 'codex', node: closedPin(row.node), entry: closedPin(row.entry), cli: closedPin(row.cli), version,
    ...approvedModelFields(row),
    ...(row.startCheck !== undefined && { startCheck: closedPin(row.startCheck) }),
    ...(row.proxy !== undefined && { proxy: proxyAddress(row.proxy) }),
  };
}

function approvedModelFields(row: Record<string, unknown>): { model?: string; models?: string[] } {
  return {
    ...(row.model !== undefined && { model: text(row.model) }),
    ...(row.models !== undefined && { models: modelList(row.models) }),
  };
}

function modelList(value: unknown): string[] {
  const items = asList(value);
  if (items.length === 0) throw new Error('Invalid native ACP review models');
  const models = items.map(item => text(item));
  if (new Set(models).size !== models.length) throw new Error('Duplicate native ACP review model');
  return models;
}

/** A new field must be reviewed explicitly rather than silently ignored. */
function closedShape(row: Record<string, unknown>, fields: readonly string[]): void {
  if (Object.keys(row).some(key => !fields.includes(key))) throw new Error('Invalid native ACP executor review: unknown field');
}

function closedPin(value: unknown): AgentExecutablePin {
  const row = asRecord(value);
  closedShape(row, [ 'executable', 'sha256' ]);
  return pin(row);
}

function parseClaudeReview(row: Record<string, unknown>, version: string): ExecutorApproval {
  const cli = pin(row.cli);
  const hasCliSource = Object.prototype.hasOwnProperty.call(row, 'cliSource');
  if (hasCliSource && row.cliSource !== 'installed') throw new Error('Invalid native ACP Claude executable source');
  const adapter = asRecord(row.adapter);
  const start = {
    ...approvedModelFields(row),
    ...(row.startCheck !== undefined && { startCheck: pin(row.startCheck) }),
    ...(row.proxy !== undefined && { proxy: proxyAddress(row.proxy) }),
  };
  if (!Object.prototype.hasOwnProperty.call(adapter, 'packageVersion')) {
    return { id: 'claude', adapter: pin(adapter), cli, version, ...(hasCliSource && { cliSource: 'installed' }), ...start };
  }
  const packageVersion = text(adapter.packageVersion);
  if (!hasCliSource || !MODULE_VERSION_PATTERN.test(packageVersion) || Object.prototype.hasOwnProperty.call(adapter, 'executable')) {
    throw new Error('An optional Claude ACP module requires an exact package version and a separately reviewed CLI');
  }
  return { id: 'claude', adapter: { packageVersion, sha256: pinDigest(adapter.sha256) }, cli, version, cliSource: 'installed', ...start };
}

function pin(value: unknown): AgentExecutablePin {
  const row = asRecord(value);
  return { executable: absolutePath(row.executable), sha256: pinDigest(row.sha256) };
}

function pinDigest(value: unknown): string {
  const sha256 = text(value);
  if (!/^[0-9a-f]{64}$/u.test(sha256)) throw new Error('Invalid native ACP executable digest');
  return sha256;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid native ACP review object');
  return value as Record<string, unknown>;
}

function asList(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('Invalid native ACP review list');
  return value;
}

function text(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 4096 || value !== value.trim() || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error('Invalid native ACP review text');
  }
  return value;
}

/** The owner reads this name in the sign-in request, so it is a short label and never a path or an address. */
function accountName(value: unknown): string {
  const name = text(value);
  if (!/^[\p{L}\p{N}](?:[\p{L}\p{M}\p{N} ._-]{0,38}[\p{L}\p{M}\p{N}])?$/u.test(name)) {
    throw new Error('An account name has up to 40 letters, digits, spaces, dots, dashes or underscores');
  }
  return name;
}

/** The address is stored as text and visible to the executor, so it never carries a user name or password. */
function proxyAddress(value: unknown): string {
  try {
    const address = normalizeProviderProxyUrl(text(value));
    if (address && !/[/?]/u.test(address.replace(/^https?:\/\//u, ''))) return address;
  } catch {
    // One message covers every form that is refused.
  }
  throw new Error('A proxy is an http:// or https:// address without a user name, password or path');
}

function absolutePath(value: unknown): string {
  const result = text(value);
  if (!path.isAbsolute(result) || path.normalize(result) !== result) throw new Error('Expected an absolute reviewed path');
  return result;
}

function contains(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function readReview(storageRoot: string): Promise<Buffer | undefined> {
  return readPrivateDeviceFile(storageRoot, NATIVE_ACP_REVIEW_FILENAME, REVIEW_SIZE_LIMIT);
}
