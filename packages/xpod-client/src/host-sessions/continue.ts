import { execFile, spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { migrateAntigravityAppSessionToCli } from './antigravity-migrate.js';
import { defaultContinuationQueue, type PerSessionContinuationQueue } from './continue-queue.js';
import { parseJsonLines, isRecord, asNonEmptyString } from './fs-utils.js';
import { redactSecrets, sanitizeSingleLine, truncateText } from './redaction.js';

const execFileAsync = promisify(execFile);

export type HostHarnessId =
  | 'claude-code'
  | 'codex'
  | 'antigravity'
  | 'opencode'
  | 'pi'
  | (string & {});

export type ContinueMode = 'resume' | 'takeover' | 'fork';

export interface HostSessionCapabilities {
  resumable: boolean;
  canTakeover: boolean;
  canFork: boolean;
  canMigrate?: boolean;
  canContinueWhileActive?: boolean;
  /** When true, a resume against an active session is held in the per-session queue until the session goes idle. */
  canQueueUntilIdle?: boolean;
}

export interface HostSessionActionCapabilities {
  canTakeover: boolean;
  canFork: boolean;
  canMigrate?: boolean;
  canContinueWhileActive?: boolean;
  /** When true, a resume against an active session is held in the per-session queue until the session goes idle. */
  canQueueUntilIdle?: boolean;
}

export type ContinueStrategy =
  | 'native-resume'
  | 'native-fork'
  | 'pod-handoff'
  | 'native-queue'
  | 'serialized-resume';

export const DEFAULT_ACTIVE_WITHIN_SECONDS = 30;
export const DEFAULT_QUEUE_UNTIL_IDLE_MAX_WAIT_MS = 10 * 60_000;
export const MAX_QUEUE_UNTIL_IDLE_WAIT_MS = 30 * 60_000;
export const DEFAULT_QUEUE_UNTIL_IDLE_POLL_MS = 1_000;
export const DEFAULT_TAKEOVER_SIGTERM_WAIT_MS = 3_000;
export const DEFAULT_TAKEOVER_FLUSH_WAIT_MS = 300;
export const DEFAULT_CONTINUE_TIMEOUT_MS = 120_000;
export const DEFAULT_MAX_STDOUT_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_STDERR_BYTES = 256 * 1024;
export const DEFAULT_HANDOFF_CONTEXT_CHARS = 4_000;
export const MAX_NATIVE_SESSION_ID_LENGTH = 128;

const SAFE_NATIVE_SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u;
const SAFE_MODEL_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/u;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u;

export interface HostHarnessModelOption {
  id: string;
  name: string;
}

export interface CreateSessionCommandInput {
  prompt: string;
  cwd: string;
  model?: string;
}

export interface ContinueCommandInput {
  nativeSessionId: string;
  prompt: string;
  mode: ContinueMode;
  model?: string;
  sessionActive?: boolean;
  sourcePath?: string;
  cwd?: string;
  allowedSessionRoots?: readonly string[];
  handoffContext?: string;
  /** True when `prepareContinue` migrated the session natively before invoking `buildCommand`. */
  migrated?: boolean;
}

export interface ContinueCommandSpec {
  harnessId: string;
  strategy: ContinueStrategy;
  executable: string;
  args: string[];
  prompt: string;
  usedHandoff: boolean;
  note?: string;
}

export interface ParsedContinueOutput {
  replyText: string;
  newNativeSessionId?: string;
  nativeSessionIdentityConflict?: boolean;
  nativeSessionIdentityConfirmed?: boolean;
  model?: string;
  queued?: boolean;
  queuedMessageId?: string;
}

export interface HostHarnessSessionContinuationAdapter {
  readonly harnessId: HostHarnessId;
  readonly displayName?: string;
  readonly supportsResume: boolean;
  readonly supportsTakeover: boolean;
  readonly supportsFork: boolean;
  /** Declarative flag indicating this harness can start a brand-new session. */
  readonly supportsCreate?: boolean;
  /** Declarative flag indicating concurrent continuations may be dispatched while a session is active. */
  readonly supportsConcurrentContinue?: boolean;
  /** Declarative flag: resume against an active session may wait (queued per session) until it goes idle instead of failing with 409. */
  readonly supportsQueueUntilIdle?: boolean;
  /** Adapter-preferred max wait for queue-until-idle (bounded by MAX_QUEUE_UNTIL_IDLE_WAIT_MS). */
  readonly queueUntilIdleMaxWaitMs?: number;
  /** When true and continuing an active session, check for external owning CLI processes first and fail closed with 409 session_busy. */
  readonly requiresExternalOwnerCheckWhenActive?: boolean;
  /** When true, always check for external owning processes on resume regardless of transcript mtime, and fail closed with 409 session_busy. */
  readonly requiresExternalOwnerCheckOnResume?: boolean;
  /** Optional adapter-specific external owner lookup (e.g. session registry + process table). */
  findExternalOwners?(input: ExternalOwnerLookupInput): Promise<ExternalSessionOwner[]>;
  /** Alternate executable basenames matched during process ownership checks (e.g. wrapper target binaries). */
  readonly executableAliases?: readonly string[];
  /** Declarative UI/API capabilities resolved for a specific session source path. */
  resolveCapabilities?(input: { sourcePath?: string }): HostSessionCapabilities;
  /** Optional runtime probe merged over static capabilities (e.g. local daemon socket availability). */
  probeRuntimeCapabilities?(input: { sourcePath?: string }): Promise<Partial<HostSessionCapabilities>> | Partial<HostSessionCapabilities>;
  /** Optional host-side discovery of models supported by this harness CLI. */
  discoverModels?(): Promise<HostHarnessModelOption[]>;
  /** Resume must confirm the original native identity, including at Pod persistence. */
  readonly preservesNativeSessionIdentityOnResume?: boolean;
  readonly executorId?: string;
  /** Optional host-side preparation hook run before `buildCommand` (e.g. migrating an App-only session into CLI storage). */
  prepareContinue?(input: ContinueCommandInput): Promise<{ migrated?: boolean; sourcePath?: string; note?: string } | void>;
  buildCommand(input: ContinueCommandInput): ContinueCommandSpec;
  buildCreateCommand?(input: CreateSessionCommandInput): ContinueCommandSpec;
  parseOutput(stdout: string): ParsedContinueOutput;
}

export interface ActiveWriteCheckResult {
  busy: boolean;
  sourcePath?: string;
  mtimeMs?: number;
  ageSeconds?: number;
  activeWithinSeconds: number;
}

export interface ContinueRunnerInput {
  executable: string;
  args: string[];
  cwd?: string;
  timeoutMs: number;
  maxStdoutBytes: number;
  maxStderrBytes: number;
}

export interface ContinueRunnerOutput {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated?: boolean;
}

export type ContinueCommandRunner = (input: ContinueRunnerInput) => Promise<ContinueRunnerOutput>;

export interface ContinueExecutionSuccess {
  ok: true;
  harnessId: string;
  mode: ContinueMode;
  strategy: ContinueStrategy;
  nativeSessionId: string;
  newNativeSessionId?: string;
  model?: string;
  queued?: boolean;
  queuedMessageId?: string;
  migrated?: boolean;
  replyText: string;
  usedHandoff: boolean;
  dryRun: boolean;
  exitCode: number | null;
  activeCheck: ActiveWriteCheckResult;
  command: {
    executable: string;
    args: string[];
    note?: string;
  };
}

export interface ContinueExecutionBusyConflict {
  ok: false;
  code: 'session_busy';
  status: 409;
  sessionStatus: 'active';
  suggestion: 'fork_or_wait';
  capabilities: HostSessionActionCapabilities;
  message: string;
  harnessId: string;
  mode: ContinueMode;
  nativeSessionId: string;
  activeCheck: ActiveWriteCheckResult;
}

export interface ContinueExecutionError {
  ok: false;
  code: string;
  status: number;
  message: string;
  harnessId: string;
  mode: ContinueMode;
  nativeSessionId: string;
  activeCheck?: ActiveWriteCheckResult;
  command?: {
    executable: string;
    args: string[];
    note?: string;
  };
}

export type ContinueExecutionResult =
  | ContinueExecutionSuccess
  | ContinueExecutionBusyConflict
  | ContinueExecutionError;

export interface ExternalSessionOwner {
  pid: number;
  ownerKind: 'remote-control' | 'cli';
  detail?: string;
}

export interface ExternalOwnerLookupInput {
  nativeSessionId: string;
  sourcePath?: string;
  cwd?: string;
  executable: string;
  executableAliases?: readonly string[];
  selfPid?: number;
  parentPid?: number;
  configDir?: string;
  findProcesses?: (input: FindOwningProcessesInput) => Promise<number[]>;
  isAlive?: (pid: number) => boolean;
}

export interface TakeoverProcessControl {
  findProcesses?: (input: FindOwningProcessesInput) => Promise<number[]>;
  findExternalOwners?: (input: ExternalOwnerLookupInput) => Promise<ExternalSessionOwner[]>;
  killProcess?: (pid: number, signal: NodeJS.Signals | 0) => void;
  isAlive?: (pid: number) => boolean;
  configDir?: string;
  sleep?: (ms: number) => Promise<void>;
  sigtermWaitMs?: number;
  flushWaitMs?: number;
  selfPid?: number;
  parentPid?: number;
}

export interface FindOwningProcessesInput {
  executable: string;
  executableAliases?: readonly string[];
  nativeSessionId: string;
  sourcePath?: string;
  selfPid?: number;
  parentPid?: number;
  execCommand?: (file: string, args: string[]) => Promise<{ stdout: string }>;
  failClosedOnPsError?: boolean;
}

export interface ExecuteContinuationOptions {
  harnessId: string;
  nativeSessionId: string;
  prompt: string;
  mode?: ContinueMode;
  model?: string;
  sourcePath?: string;
  cwd?: string;
  handoffContext?: string;
  activeWithinSeconds?: number;
  allowedSessionRoots?: readonly string[];
  timeoutMs?: number;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
  dryRun?: boolean;
  nowMs?: number;
  registry?: HostHarnessContinuationRegistry;
  queue?: PerSessionContinuationQueue;
  runner?: ContinueCommandRunner;
  takeover?: TakeoverProcessControl;
  /** Queue-until-idle tuning (only used when the adapter declares canQueueUntilIdle). Injectable for tests. */
  queueUntilIdle?: {
    maxWaitMs?: number;
    pollIntervalMs?: number;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
  };
}

export interface CreateSessionExecutionSuccess {
  ok: true;
  harnessId: string;
  cwd: string;
  newNativeSessionId?: string;
  model?: string;
  replyText: string;
  exitCode: number | null;
  command: {
    executable: string;
    args: string[];
    note?: string;
  };
}

export interface CreateSessionExecutionError {
  ok: false;
  code: 'invalid_request' | 'create_unsupported' | 'execution_timeout' | 'execution_failed';
  status: number;
  message: string;
  harnessId: string;
  command?: {
    executable: string;
    args: string[];
    note?: string;
  };
}

export type CreateSessionExecutionResult =
  | CreateSessionExecutionSuccess
  | CreateSessionExecutionError;

export interface ExecuteCreateSessionOptions {
  harnessId: string;
  prompt: string;
  cwd?: string;
  defaultCwd?: string;
  model?: string;
  timeoutMs?: number;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
  registry?: HostHarnessContinuationRegistry;
  runner?: ContinueCommandRunner;
}

/**
 * Strictly validate an optional model identifier before placing it into argv.
 */
export function validateModelName(raw?: string): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    throw new Error('Invalid model: must be a string');
  }
  const value = raw.trim();
  if (!value) return undefined;
  if (value.startsWith('-') || !SAFE_MODEL_NAME_RE.test(value)) {
    throw new Error('Invalid model: contains disallowed characters');
  }
  return value;
}

/**
 * Strictly validate a native session ID before placing it into argv.
 * Rejects leading '-' (flag injection), whitespace, control chars, and path traversal.
 */
export function validateNativeSessionId(raw: string): string {
  if (typeof raw !== 'string') {
    throw new Error('Invalid nativeSessionId: must be a string');
  }
  const value = raw.trim();
  if (!value) {
    throw new Error('Invalid nativeSessionId: must be non-empty');
  }
  if (value.startsWith('-')) {
    throw new Error('Invalid nativeSessionId: must not start with "-"');
  }
  if (value.includes('..')) {
    throw new Error('Invalid nativeSessionId: path traversal is not allowed');
  }
  if (value.length > MAX_NATIVE_SESSION_ID_LENGTH) {
    throw new Error(`Invalid nativeSessionId: exceeds maximum length of ${MAX_NATIVE_SESSION_ID_LENGTH}`);
  }
  if (!SAFE_NATIVE_SESSION_ID_RE.test(value)) {
    throw new Error('Invalid nativeSessionId: contains disallowed characters');
  }
  return value;
}

export function buildHandoffPrompt(
  prompt: string,
  handoffContext?: string,
  maxContextChars = DEFAULT_HANDOFF_CONTEXT_CHARS,
): string {
  const cleanPrompt = prompt.trim();
  const rawContext = handoffContext?.trim();
  if (!rawContext) return cleanPrompt;
  const boundedContext = truncateText(redactSecrets(rawContext), maxContextChars);
  return [
    'Continuing from synced Pod session context (redacted):',
    '```text',
    boundedContext,
    '```',
    '',
    'User request:',
    cleanPrompt,
  ].join('\n');
}

function canonicalizePath(target: string): string {
  const resolved = path.resolve(target);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function isPathInsideRoots(candidatePath: string, roots: readonly string[]): boolean {
  if (!candidatePath || !path.isAbsolute(candidatePath)) return false;
  if (/[\u0000-\u001f\u007f]/u.test(candidatePath)) return false;
  const canonicalCandidate = canonicalizePath(candidatePath);
  for (const root of roots) {
    if (!root || !path.isAbsolute(root)) continue;
    const canonicalRoot = canonicalizePath(root);
    const prefix = canonicalRoot.endsWith(path.sep) ? canonicalRoot : `${canonicalRoot}${path.sep}`;
    if (canonicalCandidate === canonicalRoot || canonicalCandidate.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

export function defaultPiSessionRoots(homeDir = os.homedir()): string[] {
  return [path.join(homeDir, '.pi', 'agent', 'sessions')];
}

export function defaultAntigravityCliBrainRoots(homeDir = os.homedir()): string[] {
  return [path.join(homeDir, '.gemini', 'antigravity-cli', 'brain')];
}

export function defaultAntigravityAppBrainRoots(homeDir = os.homedir()): string[] {
  return [path.join(homeDir, '.gemini', 'antigravity', 'brain')];
}

export function redactCommandArgsForDisplay(args: readonly string[], rawPrompt: string): string[] {
  const summary = summarizePromptForDisplay(rawPrompt);
  return args.map((arg) => {
    if (rawPrompt) {
      if (arg === `--message=${rawPrompt}` || (arg.startsWith('--message=') && arg.slice('--message='.length).includes(rawPrompt))) {
        return '--message=<prompt-redacted>';
      }
      if (arg === `-p=${rawPrompt}` || (arg.startsWith('-p=') && arg.slice('-p='.length).includes(rawPrompt))) {
        return '-p=<prompt-redacted>';
      }
      if (arg === rawPrompt || arg.includes(rawPrompt)) {
        return summary;
      }
    }
    return redactSecrets(arg);
  });
}

export function summarizePromptForDisplay(prompt: string): string {
  const clean = sanitizeSingleLine(prompt, 60);
  if (!clean) return '<prompt:0 chars>';
  return `<prompt:${prompt.length} chars "${clean}">`;
}

export async function checkSessionActiveWrite(
  sourcePath: string | undefined,
  activeWithinSeconds = DEFAULT_ACTIVE_WITHIN_SECONDS,
  nowMs = Date.now(),
): Promise<ActiveWriteCheckResult> {
  const threshold = Number.isFinite(activeWithinSeconds) && activeWithinSeconds >= 0
    ? activeWithinSeconds
    : DEFAULT_ACTIVE_WITHIN_SECONDS;
  if (!sourcePath?.trim()) {
    return { busy: false, activeWithinSeconds: threshold };
  }
  try {
    const info = await stat(sourcePath);
    if (!info.isFile()) {
      return { busy: false, sourcePath, activeWithinSeconds: threshold };
    }
    const ageMs = Math.max(0, nowMs - info.mtimeMs);
    const ageSeconds = Math.round((ageMs / 1000) * 100) / 100;
    return {
      busy: threshold > 0 && ageMs <= threshold * 1000,
      sourcePath,
      mtimeMs: info.mtimeMs,
      ageSeconds,
      activeWithinSeconds: threshold,
    };
  } catch {
    return { busy: false, sourcePath, activeWithinSeconds: threshold };
  }
}

export async function validateWorkingDirectory(
  cwd?: string,
  options: { requireAbsolute?: boolean } = {},
): Promise<string | undefined> {
  if (cwd === undefined) return undefined;
  if (CONTROL_CHAR_RE.test(cwd)) {
    throw new Error('Working directory must not contain control characters');
  }
  const trimmed = cwd.trim();
  if (!trimmed) return undefined;
  if (options.requireAbsolute && !path.isAbsolute(trimmed)) {
    throw new Error(`Working directory must be an absolute path: ${trimmed}`);
  }
  const resolved = path.resolve(trimmed);
  let info;
  try {
    info = await stat(resolved);
  } catch {
    throw new Error(`Working directory does not exist: ${resolved}`);
  }
  if (!info.isDirectory()) {
    throw new Error(`Working directory is not a directory: ${resolved}`);
  }
  return resolved;
}

function assertPrompt(prompt: string): string {
  if (typeof prompt !== 'string' || !prompt.trim()) {
    throw new Error('Continuation prompt must be a non-empty string');
  }
  return prompt;
}

function extractClaudeTextContent(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      parts.push(block.text.trim());
    }
  }
  return parts.join('\n\n').trim();
}

const CLAUDE_REMOTE_CONTROL_BRIDGE_RE = /(?:^|[/\\_-])bridge-cse[_-]/u;

export function isClaudeRemoteControlBridgeSource(sourcePath?: string): boolean {
  if (!sourcePath?.trim()) return false;
  return CLAUDE_REMOTE_CONTROL_BRIDGE_RE.test(sourcePath.trim());
}

export interface ClaudeSessionRegistryLookupOptions {
  configDir?: string;
  sourcePath?: string;
  selfPid?: number;
  parentPid?: number;
  isAlive?: (pid: number) => boolean;
}

export function claudeBridgeIdMatchesSourcePath(bridgeSessionId: string, sourcePath?: string): boolean {
  if (!sourcePath?.trim()) return false;
  const suffix = bridgeSessionId.startsWith('session_')
    ? bridgeSessionId.slice('session_'.length)
    : bridgeSessionId;
  if (!suffix) return false;
  return sourcePath.includes(`cse_${suffix}`) || sourcePath.includes(`cse-${suffix}`);
}

/**
 * Reads `<configDir>/sessions/*.json` written by live Claude Code CLI / Remote Control
 * processes. Returns live owner records matching `nativeSessionId` (or `sourcePath` bridge ID).
 * Returns `[]` only when the `sessions/` directory does not exist (`ENOENT`); other directory
 * read errors propagate so callers can fail closed.
 */
export function readClaudeSessionRegistryEntries(
  options: Pick<ClaudeSessionRegistryLookupOptions, 'configDir' | 'selfPid' | 'parentPid' | 'isAlive'> = {},
): Array<{ pid: number; sessionId?: string; bridgeSessionId?: string; ownerKind: 'remote-control' | 'cli' }> {
  const configDir = options.configDir?.trim()
    || process.env.CLAUDE_CONFIG_DIR?.trim()
    || path.join(os.homedir(), '.claude');
  const sessionsDir = path.join(configDir, 'sessions');
  const selfPid = options.selfPid ?? process.pid;
  const parentPid = options.parentPid ?? process.ppid;
  const isAlive = options.isAlive ?? ((pid: number) => defaultIsAlive(pid, (p, sig) => { process.kill(p, sig); }));

  let names: string[];
  try {
    names = readdirSync(sessionsDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return [];
    }
    throw error;
  }

  const entries: Array<{ pid: number; sessionId?: string; bridgeSessionId?: string; ownerKind: 'remote-control' | 'cli' }> = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    let raw: string;
    try {
      raw = readFileSync(path.join(sessionsDir, name), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;
    const pid = typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) ? parsed.pid : -1;
    if (pid <= 1 || pid === selfPid || pid === parentPid) continue;
    if (!isAlive(pid)) continue;
    const sessionId = asNonEmptyString(parsed.sessionId);
    const bridgeSessionId = asNonEmptyString(parsed.bridgeSessionId);
    if (!sessionId && !bridgeSessionId) continue;
    entries.push({
      pid,
      ...(sessionId ? { sessionId } : {}),
      ...(bridgeSessionId ? { bridgeSessionId } : {}),
      ownerKind: bridgeSessionId ? 'remote-control' : 'cli',
    });
  }
  return entries;
}

export function findClaudeSessionRegistryOwners(
  nativeSessionId: string,
  options: ClaudeSessionRegistryLookupOptions = {},
): ExternalSessionOwner[] {
  const entries = readClaudeSessionRegistryEntries(options);
  const owners: ExternalSessionOwner[] = [];
  for (const entry of entries) {
    const matchesSession = entry.sessionId === nativeSessionId;
    const matchesBridge = entry.bridgeSessionId !== undefined
      && claudeBridgeIdMatchesSourcePath(entry.bridgeSessionId, options.sourcePath);
    if (!matchesSession && !matchesBridge) continue;
    owners.push({
      pid: entry.pid,
      ownerKind: entry.ownerKind,
      ...(entry.bridgeSessionId ? { detail: entry.bridgeSessionId } : {}),
    });
  }
  return owners;
}

export class ClaudeCodeContinuationAdapter implements HostHarnessSessionContinuationAdapter {
  readonly harnessId: HostHarnessId = 'claude-code';
  readonly displayName = 'Claude Code';
  readonly supportsResume = true;
  readonly supportsTakeover = true;
  readonly supportsFork = true;
  readonly supportsCreate = true;
  readonly supportsQueueUntilIdle = false;
  readonly requiresExternalOwnerCheckOnResume = true;
  readonly executorId = 'claude-acp';

  resolveCapabilities(input?: { sourcePath?: string }): HostSessionCapabilities {
    if (isClaudeRemoteControlBridgeSource(input?.sourcePath)) {
      return { resumable: false, canTakeover: false, canFork: true, canQueueUntilIdle: false };
    }
    return { resumable: true, canTakeover: true, canFork: true, canQueueUntilIdle: false };
  }

  async findExternalOwners(input: ExternalOwnerLookupInput): Promise<ExternalSessionOwner[]> {
    const byPid = new Map<number, ExternalSessionOwner>();
    const registryOwners = findClaudeSessionRegistryOwners(input.nativeSessionId, {
      configDir: input.configDir,
      sourcePath: input.sourcePath,
      selfPid: input.selfPid,
      parentPid: input.parentPid,
      isAlive: input.isAlive,
    });
    for (const owner of registryOwners) {
      byPid.set(owner.pid, owner);
    }
    const find = input.findProcesses ?? findOwningProcesses;
    const pids = await find({
      executable: input.executable,
      executableAliases: input.executableAliases,
      nativeSessionId: input.nativeSessionId,
      sourcePath: input.sourcePath,
      selfPid: input.selfPid,
      parentPid: input.parentPid,
      failClosedOnPsError: true,
    });
    const isBridge = isClaudeRemoteControlBridgeSource(input.sourcePath);
    for (const pid of pids) {
      const existing = byPid.get(pid);
      if (!existing) {
        byPid.set(pid, {
          pid,
          ownerKind: isBridge ? 'remote-control' : 'cli',
        });
      } else if (isBridge && existing.ownerKind !== 'remote-control') {
        byPid.set(pid, { ...existing, ownerKind: 'remote-control' });
      }
    }
    return [...byPid.values()];
  }

  buildCreateCommand(input: CreateSessionCommandInput): ContinueCommandSpec {
    const prompt = assertPrompt(input.prompt);
    const model = validateModelName(input.model);
    const args = ['-p', '--output-format', 'stream-json', '--verbose'];
    if (model) {
      args.push('--model', model);
    }
    args.push('--', prompt);
    return {
      harnessId: this.harnessId,
      strategy: 'native-resume',
      executable: 'claude',
      args,
      prompt,
      usedHandoff: false,
    };
  }

  buildCommand(input: ContinueCommandInput): ContinueCommandSpec {
    const sessionId = validateNativeSessionId(input.nativeSessionId);
    const prompt = assertPrompt(input.prompt);
    const model = validateModelName(input.model);
    if (input.mode === 'fork') {
      const args = ['--resume', sessionId, '--fork-session', '-p', '--output-format', 'stream-json', '--verbose'];
      if (model) args.push('--model', model);
      args.push('--', prompt);
      return {
        harnessId: this.harnessId,
        strategy: 'native-fork',
        executable: 'claude',
        args,
        prompt,
        usedHandoff: false,
      };
    }
    const args = ['--resume', sessionId, '-p', '--output-format', 'stream-json', '--verbose'];
    if (model) args.push('--model', model);
    args.push('--', prompt);
    return {
      harnessId: this.harnessId,
      strategy: 'native-resume',
      executable: 'claude',
      args,
      prompt,
      usedHandoff: false,
    };
  }

  parseOutput(stdout: string): ParsedContinueOutput {
    const records = parseJsonLines(stdout);
    if (records.length === 0) {
      return { replyText: redactSecrets(stdout.trim()) };
    }

    let newNativeSessionId: string | undefined;
    let model: string | undefined;
    let resultText: string | undefined;
    const assistantParts: string[] = [];
    const deltaParts: string[] = [];

    for (const record of records) {
      const sid = asNonEmptyString(record.session_id) ?? asNonEmptyString(record.sessionId);
      if (sid) newNativeSessionId = sid;

      const directModel = asNonEmptyString(record.model);
      if (directModel) model = directModel;

      if (record.type === 'result' && typeof record.result === 'string' && record.result.trim()) {
        resultText = record.result.trim();
        continue;
      }

      if (record.type === 'assistant' && isRecord(record.message)) {
        const msgModel = asNonEmptyString(record.message.model);
        if (msgModel) model = msgModel;
        const text = extractClaudeTextContent(record.message.content);
        if (text) assistantParts.push(text);
        continue;
      }

      if (record.type === 'content_block_delta' && isRecord(record.delta) && typeof record.delta.text === 'string') {
        deltaParts.push(record.delta.text);
      }
    }

    const rawReply = resultText ?? (assistantParts.length > 0 ? assistantParts.join('\n\n') : deltaParts.join(''));
    return {
      replyText: redactSecrets(rawReply.trim()),
      ...(newNativeSessionId ? { newNativeSessionId } : {}),
      ...(model ? { model } : {}),
    };
  }
}

export interface CodexContinuationAdapterOptions {
  isAppServerRunning?: () => Promise<boolean> | boolean;
  socketPath?: string;
  supportsQueueResume?: () => Promise<boolean> | boolean;
}

const CODEX_QUEUED_OUTPUT_RE = /^Queued message\s+(\S+)\s+for thread\s+([^\s.]+)\.?$/iu;
const CLI_DEPRECATION_WARNING_BANNER_RE = /^Warning:\s+\[features\]\.[^\n]*(?:\n(?!\s*\n)[^\n]*)*\n*/gmu;

function stripCliDeprecationWarnings(text: string): string {
  return text.replace(CLI_DEPRECATION_WARNING_BANNER_RE, '').trim();
}

const DEFAULT_EXTRA_CLI_BIN_DIRS = [
  '.local/bin',
  '.bun/bin',
  '.npm-global/bin',
];
const SYSTEM_EXTRA_CLI_BIN_DIRS = ['/opt/homebrew/bin', '/usr/local/bin'];

/**
 * Returns an env copy whose PATH appends standard user/system CLI bin directories
 * (`~/.local/bin`, `~/.bun/bin`, `~/.npm-global/bin`, `/opt/homebrew/bin`, `/usr/local/bin`)
 * when not already present, so launchd/daemon workers can locate `claude`, `codex`, `agy`, etc.
 */
export function buildAugmentedCliEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): NodeJS.ProcessEnv {
  const delimiter = path.delimiter || ':';
  const current = (baseEnv.PATH ?? '').split(delimiter).filter(Boolean);
  const seen = new Set(current);
  const additions: string[] = [];
  for (const rel of DEFAULT_EXTRA_CLI_BIN_DIRS) {
    if (!homeDir) continue;
    const candidate = path.join(homeDir, rel);
    if (!seen.has(candidate)) {
      seen.add(candidate);
      additions.push(candidate);
    }
  }
  for (const candidate of SYSTEM_EXTRA_CLI_BIN_DIRS) {
    if (!seen.has(candidate)) {
      seen.add(candidate);
      additions.push(candidate);
    }
  }
  if (additions.length === 0) return baseEnv;
  return {
    ...baseEnv,
    PATH: [...current, ...additions].join(delimiter),
  };
}
const CODEX_SOCKET_CACHE_TTL_MS = 2_000;
const CODEX_QUEUE_HELP_TIMEOUT_MS = 3_000;
const CODEX_QUEUE_RESUME_FLAG_RE = /(?:^|[\s,])--resume(?:\s|$)/mu;

function defaultCodexAppServerSocketPath(): string {
  return path.join(os.homedir(), '.codex', 'app-server-control', 'app-server-control.sock');
}

function isLocalUnixSocket(socketPath: string): boolean {
  try {
    return existsSync(socketPath) && statSync(socketPath).isSocket();
  } catch {
    return false;
  }
}

async function defaultProbeCodexQueueResume(): Promise<boolean> {
  try {
    const result = await execFileAsync('codex', ['queue', '--help'], {
      encoding: 'utf8',
      maxBuffer: 256 * 1024,
      timeout: CODEX_QUEUE_HELP_TIMEOUT_MS,
      env: buildAugmentedCliEnv(),
    });
    return CODEX_QUEUE_RESUME_FLAG_RE.test(result.stdout);
  } catch {
    return false;
  }
}

export class CodexContinuationAdapter implements HostHarnessSessionContinuationAdapter {
  readonly harnessId: HostHarnessId = 'codex';
  readonly displayName = 'Codex';
  readonly supportsResume = true;
  readonly supportsTakeover = true;
  readonly supportsFork = false;
  readonly supportsCreate = true;
  readonly supportsConcurrentContinue = true;
  readonly preservesNativeSessionIdentityOnResume = true;
  readonly executorId = 'codex-acp';

  private readonly socketPath: string;
  private readonly isAppServerRunningFn: () => Promise<boolean> | boolean;
  private readonly supportsQueueResumeFn: () => Promise<boolean> | boolean;
  private socketCache?: { value: boolean; expiresAt: number };
  private queueResumeSupported?: boolean;
  private queueResumeProbePromise?: Promise<boolean>;

  constructor(options: CodexContinuationAdapterOptions = {}) {
    this.socketPath = options.socketPath ?? defaultCodexAppServerSocketPath();
    this.isAppServerRunningFn = options.isAppServerRunning ?? (() => {
      const now = Date.now();
      if (this.socketCache && this.socketCache.expiresAt > now) {
        return this.socketCache.value;
      }
      const value = isLocalUnixSocket(this.socketPath);
      this.socketCache = { value, expiresAt: now + CODEX_SOCKET_CACHE_TTL_MS };
      return value;
    });
    this.supportsQueueResumeFn = options.supportsQueueResume ?? defaultProbeCodexQueueResume;
  }

  private async probeQueueResumeSupport(): Promise<boolean> {
    if (this.queueResumeSupported !== undefined) {
      return this.queueResumeSupported;
    }
    if (!this.queueResumeProbePromise) {
      this.queueResumeProbePromise = Promise.resolve()
        .then(() => this.supportsQueueResumeFn())
        .then((value) => Boolean(value))
        .catch(() => false)
        .then((resolved) => {
          this.queueResumeSupported = resolved;
          return resolved;
        });
    }
    return this.queueResumeProbePromise;
  }

  resolveCapabilities(): HostSessionCapabilities {
    return { resumable: true, canTakeover: true, canFork: true, canContinueWhileActive: true };
  }

  async probeRuntimeCapabilities(): Promise<Partial<HostSessionCapabilities>> {
    const [appServerRunning] = await Promise.all([
      Promise.resolve().then(() => this.isAppServerRunningFn()).then(Boolean).catch(() => false),
      this.probeQueueResumeSupport(),
    ]);
    return { canContinueWhileActive: appServerRunning };
  }

  buildCreateCommand(input: CreateSessionCommandInput): ContinueCommandSpec {
    const prompt = assertPrompt(input.prompt);
    const model = validateModelName(input.model);
    const args = ['exec', '--json', '--skip-git-repo-check'];
    if (model) {
      args.push('--model', model);
    }
    args.push('--', prompt);
    return {
      harnessId: this.harnessId,
      strategy: 'native-resume',
      executable: 'codex',
      args,
      prompt,
      usedHandoff: false,
    };
  }

  buildCommand(input: ContinueCommandInput): ContinueCommandSpec {
    const sessionId = validateNativeSessionId(input.nativeSessionId);
    const prompt = assertPrompt(input.prompt);
    if (input.mode === 'fork') {
      const seededPrompt = buildHandoffPrompt(prompt, input.handoffContext);
      return {
        harnessId: this.harnessId,
        strategy: 'pod-handoff',
        executable: 'codex',
        args: ['exec', seededPrompt, '--json'],
        prompt: seededPrompt,
        usedHandoff: true,
        note: 'Codex does not support native session fork; falling back to bounded Pod-context handoff.',
      };
    }
    if (input.mode === 'resume' && input.sessionActive === true) {
      const args = ['queue', '--thread', sessionId];
      if (this.queueResumeSupported === true) {
        args.push('--resume');
      }
      args.push(`--message=${prompt}`);
      return {
        harnessId: this.harnessId,
        strategy: 'native-queue',
        executable: 'codex',
        args,
        prompt,
        usedHandoff: false,
      };
    }
    const model = validateModelName(input.model);
    const args = ['exec', 'resume', sessionId, '--json', '--skip-git-repo-check'];
    if (model) args.push('--model', model);
    args.push('--', prompt);
    return {
      harnessId: this.harnessId,
      strategy: 'native-resume',
      executable: 'codex',
      args,
      prompt,
      usedHandoff: false,
    };
  }

  parseOutput(stdout: string): ParsedContinueOutput {
    const records = parseJsonLines(stdout);
    if (records.length === 0) {
      const trimmed = stripCliDeprecationWarnings(stdout.trim());
      const queuedMatch = trimmed.match(CODEX_QUEUED_OUTPUT_RE);
      if (queuedMatch?.[1] && queuedMatch[2]) {
        return {
          replyText: '',
          queued: true,
          queuedMessageId: queuedMatch[1],
          newNativeSessionId: queuedMatch[2],
          nativeSessionIdentityConfirmed: true,
        };
      }
      return { replyText: redactSecrets(trimmed) };
    }

    const officialSessionIds = new Set<string>();
    const compatibilitySessionIds = new Set<string>();
    let officialIdentityConflict = false;
    let model: string | undefined;
    const replyParts: string[] = [];

    for (const record of records) {
      const sid = asNonEmptyString(record.thread_id)
        ?? asNonEmptyString(record.session_id)
        ?? asNonEmptyString(record.sessionId);
      if (sid) compatibilitySessionIds.add(sid);
      if (record.type === 'thread.started') {
        const threadId = asNonEmptyString(record.thread_id);
        if (threadId) officialSessionIds.add(threadId);
        const declaredIds = [record.thread_id, record.session_id, record.sessionId]
          .map(asNonEmptyString).filter((id): id is string => Boolean(id));
        if (new Set(declaredIds).size > 1) officialIdentityConflict = true;
      }

      const directModel = asNonEmptyString(record.model);
      if (directModel) model = directModel;

      if (record.type === 'item.completed' && isRecord(record.item)) {
        const itemType = asNonEmptyString(record.item.type);
        if ((itemType === 'agent_message' || itemType === 'message') && typeof record.item.text === 'string' && record.item.text.trim()) {
          replyParts.push(record.item.text.trim());
          continue;
        }
      }

      if (record.type === 'response_item' && isRecord(record.payload) && record.payload.role === 'assistant') {
        const text = extractClaudeTextContent(record.payload.content);
        if (text) {
          replyParts.push(text);
          continue;
        }
        if (Array.isArray(record.payload.content)) {
          const outParts = record.payload.content
            .filter((b): b is Record<string, unknown> => isRecord(b) && (b.type === 'output_text' || b.type === 'text') && typeof b.text === 'string')
            .map((b) => (b.text as string).trim())
            .filter(Boolean);
          if (outParts.length > 0) {
            replyParts.push(outParts.join('\n\n'));
            continue;
          }
        }
      }

      if (typeof record.message === 'string' && record.message.trim() && record.type === 'agent_message') {
        replyParts.push(record.message.trim());
        continue;
      }

      if (isRecord(record.payload) && record.payload.type === 'agent_message' && typeof record.payload.message === 'string' && record.payload.message.trim()) {
        replyParts.push(record.payload.message.trim());
      }
    }

    const rawReply = replyParts.length > 0 ? replyParts[replyParts.length - 1]! : '';
    const sessionIds = officialSessionIds.size > 0 ? officialSessionIds : compatibilitySessionIds;
    const newNativeSessionId = [...sessionIds].at(-1);
    const nativeSessionIdentityConflict = officialIdentityConflict || officialSessionIds.size > 1;
    return {
      replyText: redactSecrets(rawReply.trim()),
      ...(newNativeSessionId ? { newNativeSessionId } : {}),
      nativeSessionIdentityConfirmed: officialSessionIds.size === 1 && !nativeSessionIdentityConflict,
      ...(nativeSessionIdentityConflict ? { nativeSessionIdentityConflict: true } : {}),
      ...(model ? { model } : {}),
    };
  }
}

export interface PiContinuationAdapterOptions {
  allowedSessionRoots?: readonly string[];
  fileExists?: (filePath: string) => boolean;
}

export class PiContinuationAdapter implements HostHarnessSessionContinuationAdapter {
  readonly harnessId: HostHarnessId = 'pi';
  readonly displayName = 'Pi';
  readonly supportsResume = true;
  readonly supportsTakeover = true;
  readonly supportsFork = false;
  readonly supportsCreate = false;
  readonly executorId = 'pi';

  resolveCapabilities(): HostSessionCapabilities {
    return { resumable: true, canTakeover: true, canFork: true };
  }

  private readonly defaultRoots: readonly string[];
  private readonly fileExists: (filePath: string) => boolean;

  constructor(options: PiContinuationAdapterOptions = {}) {
    this.defaultRoots = options.allowedSessionRoots ?? defaultPiSessionRoots();
    this.fileExists = options.fileExists ?? existsSync;
  }

  buildCommand(input: ContinueCommandInput): ContinueCommandSpec {
    validateNativeSessionId(input.nativeSessionId);
    const prompt = assertPrompt(input.prompt);
    if (input.mode === 'fork') {
      const seededPrompt = buildHandoffPrompt(prompt, input.handoffContext);
      return {
        harnessId: this.harnessId,
        strategy: 'pod-handoff',
        executable: 'pi',
        args: ['-p', seededPrompt],
        prompt: seededPrompt,
        usedHandoff: true,
        note: 'Pi does not support native session fork; falling back to bounded Pod-context handoff.',
      };
    }

    const sourcePath = input.sourcePath?.trim();
    if (!sourcePath) {
      throw new Error('Pi session resume requires a verified sourcePath inside the allowed session root');
    }
    const roots = input.allowedSessionRoots ?? this.defaultRoots;
    if (!isPathInsideRoots(sourcePath, roots)) {
      throw new Error('Pi session sourcePath is outside the allowed host session root');
    }
    if (!this.fileExists(sourcePath)) {
      throw new Error(`Pi session file does not exist: ${sourcePath}`);
    }

    return {
      harnessId: this.harnessId,
      strategy: 'native-resume',
      executable: 'pi',
      args: ['--session', sourcePath, '-p', prompt],
      prompt,
      usedHandoff: false,
    };
  }

  parseOutput(stdout: string): ParsedContinueOutput {
    return {
      replyText: redactSecrets(stdout.trim()),
    };
  }
}

export interface AntigravityContinuationAdapterOptions {
  cliBrainRoots?: readonly string[];
  appBrainRoots?: readonly string[];
  listModels?: () => Promise<HostHarnessModelOption[]>;
}

const ANTIGRAVITY_MODELS_CACHE_TTL_MS = 60_000;
const ANTIGRAVITY_MODELS_TIMEOUT_MS = 5_000;

export function sanitizeHarnessModelOptions(raw: readonly HostHarnessModelOption[]): HostHarnessModelOption[] {
  const seen = new Set<string>();
  const models: HostHarnessModelOption[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry.id !== 'string') continue;
    let id: string | undefined;
    try {
      id = validateModelName(entry.id);
    } catch {
      continue;
    }
    if (!id || seen.has(id)) continue;
    const rawName = typeof entry.name === 'string' ? entry.name : id;
    const name = sanitizeSingleLine(rawName, 160) || id;
    seen.add(id);
    models.push({ id, name });
  }
  return models;
}

export function parseAgyModelsOutput(stdout: string): HostHarnessModelOption[] {
  const parsed: HostHarnessModelOption[] = [];
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    const tabIdx = line.indexOf('\t');
    if (tabIdx <= 0) continue;
    const rawId = line.slice(0, tabIdx).trim();
    const rawName = line.slice(tabIdx + 1).trim();
    if (!rawId || !rawName) continue;
    parsed.push({ id: rawId, name: rawName });
  }
  return sanitizeHarnessModelOptions(parsed);
}

async function defaultListAgyModels(): Promise<HostHarnessModelOption[]> {
  try {
    const result = await execFileAsync('agy', ['models'], {
      encoding: 'utf8',
      maxBuffer: 1024 * 1024,
      timeout: ANTIGRAVITY_MODELS_TIMEOUT_MS,
      env: buildAugmentedCliEnv(),
    });
    return parseAgyModelsOutput(result.stdout);
  } catch {
    return [];
  }
}

export type DefaultContinuationRegistryOptions =
  PiContinuationAdapterOptions & AntigravityContinuationAdapterOptions;

function extractAntigravityRecordText(record: Record<string, unknown>): string {
  if (typeof record.response === 'string' && record.response.trim()) {
    return record.response.trim();
  }
  if (typeof record.result === 'string' && record.result.trim()) {
    return record.result.trim();
  }
  if (record.type === 'assistant' && isRecord(record.message)) {
    const text = extractClaudeTextContent(record.message.content);
    if (text) return text;
  }
  if (typeof record.text === 'string' && record.text.trim()) {
    return record.text.trim();
  }
  return '';
}

const ANTIGRAVITY_APP_BRAIN_SEGMENT_RE = /(?:^|\/)\.gemini\/antigravity\/brain(?:$|\/)/u;

/**
 * Antigravity (`agy` CLI) natively supports non-interactive resume via
 * `agy --resume <conversation_id> -p=<prompt> --output-format json` for CLI
 * conversations stored under `~/.gemini/antigravity-cli/brain`. Desktop App
 * conversations under `~/.gemini/antigravity/brain` are not directly loadable
 * by the top-level `agy` CLI (which rejects `--app-data-dir`), so those and
 * `fork` requests fall back to bounded Pod-context handoff into a new CLI
 * conversation.
 */
export class AntigravityContinuationAdapter implements HostHarnessSessionContinuationAdapter {
  readonly harnessId: HostHarnessId = 'antigravity';
  readonly displayName = 'Antigravity';
  readonly supportsResume = true;
  readonly supportsTakeover = true;
  readonly supportsFork = false;
  readonly supportsCreate = true;
  readonly supportsConcurrentContinue = true;
  readonly requiresExternalOwnerCheckWhenActive = true;
  readonly executableAliases = ['agy.real'] as const;
  readonly executorId = 'agy-acp';

  private readonly cliBrainRoots: readonly string[];
  private readonly appBrainRoots: readonly string[];
  private readonly listModelsFn: () => Promise<HostHarnessModelOption[]>;
  private modelsCache?: { value: HostHarnessModelOption[]; expiresAt: number };
  private modelsPromise?: Promise<HostHarnessModelOption[]>;

  constructor(options: AntigravityContinuationAdapterOptions = {}) {
    this.cliBrainRoots = options.cliBrainRoots ?? defaultAntigravityCliBrainRoots();
    this.appBrainRoots = options.appBrainRoots ?? defaultAntigravityAppBrainRoots();
    this.listModelsFn = options.listModels ?? defaultListAgyModels;
  }

  async discoverModels(): Promise<HostHarnessModelOption[]> {
    const now = Date.now();
    if (this.modelsCache && this.modelsCache.expiresAt > now) {
      return this.modelsCache.value;
    }
    if (this.modelsPromise) {
      return this.modelsPromise;
    }
    const pending = (async () => {
      try {
        const raw = await this.listModelsFn();
        const models = Array.isArray(raw) ? sanitizeHarnessModelOptions(raw) : [];
        this.modelsCache = { value: models, expiresAt: Date.now() + ANTIGRAVITY_MODELS_CACHE_TTL_MS };
        return models;
      } catch {
        this.modelsCache = { value: [], expiresAt: Date.now() + ANTIGRAVITY_MODELS_CACHE_TTL_MS };
        return [];
      }
    })();
    this.modelsPromise = pending;
    return pending.finally(() => {
      if (this.modelsPromise === pending) {
        this.modelsPromise = undefined;
      }
    });
  }

  private isAppOnlySession(sourcePath?: string): boolean {
    const trimmed = sourcePath?.trim();
    if (!trimmed) return false;
    if (isPathInsideRoots(trimmed, this.cliBrainRoots)) return false;
    if (isPathInsideRoots(trimmed, this.appBrainRoots)) return true;
    const normalized = path.posix.normalize(trimmed.replace(/\\/gu, '/'));
    return ANTIGRAVITY_APP_BRAIN_SEGMENT_RE.test(normalized);
  }

  resolveCapabilities(input: { sourcePath?: string }): HostSessionCapabilities {
    if (this.isAppOnlySession(input.sourcePath)) {
      return { resumable: false, canTakeover: false, canFork: true, canMigrate: true, canContinueWhileActive: false };
    }
    return { resumable: true, canTakeover: true, canFork: true, canContinueWhileActive: true };
  }

  async prepareContinue(input: ContinueCommandInput): Promise<{ migrated?: boolean; sourcePath?: string; note?: string } | void> {
    if (input.mode !== 'fork' || !this.isAppOnlySession(input.sourcePath) || !input.sourcePath) {
      return undefined;
    }
    return migrateAntigravityAppSessionToCli({
      nativeSessionId: input.nativeSessionId,
      sourcePath: input.sourcePath,
      appBrainRoots: this.appBrainRoots,
      cliBrainRoots: this.cliBrainRoots,
    });
  }

  buildCreateCommand(input: CreateSessionCommandInput): ContinueCommandSpec {
    const prompt = assertPrompt(input.prompt);
    const model = validateModelName(input.model);
    const args = [...(model ? ['--model', model] : []), `-p=${prompt}`, '--output-format', 'json'];
    return {
      harnessId: this.harnessId,
      strategy: 'native-resume',
      executable: 'agy',
      args,
      prompt,
      usedHandoff: false,
    };
  }

  buildCommand(input: ContinueCommandInput): ContinueCommandSpec {
    const sessionId = validateNativeSessionId(input.nativeSessionId);
    const prompt = assertPrompt(input.prompt);
    const isAppOnlySession = this.isAppOnlySession(input.sourcePath);

    if (!isAppOnlySession && (input.mode === 'resume' || input.mode === 'takeover' || input.migrated === true)) {
      const model = validateModelName(input.model);
      return {
        harnessId: this.harnessId,
        strategy: input.sessionActive ? 'serialized-resume' : 'native-resume',
        executable: 'agy',
        args: ['--resume', sessionId, ...(model ? ['--model', model] : []), `-p=${prompt}`, '--output-format', 'json'],
        prompt,
        usedHandoff: false,
      };
    }

    const seededPrompt = buildHandoffPrompt(prompt, input.handoffContext);
    const note = isAppOnlySession
      ? 'Antigravity Desktop App sessions are not directly loadable by the top-level agy CLI; starting a new agy CLI session with bounded Pod-context handoff.'
      : 'Antigravity does not support native session fork; falling back to bounded Pod-context handoff.';
    return {
      harnessId: this.harnessId,
      strategy: 'pod-handoff',
      executable: 'agy',
      args: ['-p', seededPrompt, '--output-format', 'json'],
      prompt: seededPrompt,
      usedHandoff: true,
      note,
    };
  }

  parseOutput(stdout: string): ParsedContinueOutput {
    const trimmed = stdout.trim();
    if (!trimmed) {
      return { replyText: '' };
    }

    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed)) {
        const newNativeSessionId = asNonEmptyString(parsed.conversation_id)
          ?? asNonEmptyString(parsed.session_id)
          ?? asNonEmptyString(parsed.sessionId);
        const model = asNonEmptyString(parsed.model);
        const replyText = typeof parsed.response === 'string'
          ? parsed.response.trim()
          : (typeof parsed.result === 'string' ? parsed.result.trim() : '');
        if (replyText || newNativeSessionId || model) {
          return {
            replyText: redactSecrets(replyText),
            ...(newNativeSessionId ? { newNativeSessionId } : {}),
            ...(model ? { model } : {}),
          };
        }
      }
    } catch {
      // Fall through to NDJSON and plain-text parsing.
    }

    const records = parseJsonLines(trimmed);
    if (records.length > 0) {
      let newNativeSessionId: string | undefined;
      let model: string | undefined;
      let finalReply: string | undefined;
      const assistantParts: string[] = [];

      for (const record of records) {
        const sid = asNonEmptyString(record.conversation_id)
          ?? asNonEmptyString(record.session_id)
          ?? asNonEmptyString(record.sessionId);
        if (sid) newNativeSessionId = sid;

        const directModel = asNonEmptyString(record.model)
          ?? (isRecord(record.message) ? asNonEmptyString(record.message.model) : undefined);
        if (directModel) model = directModel;

        if (typeof record.response === 'string' && record.response.trim()) {
          finalReply = record.response.trim();
          continue;
        }
        if (typeof record.result === 'string' && record.result.trim()) {
          finalReply = record.result.trim();
          continue;
        }
        const text = extractAntigravityRecordText(record);
        if (text) assistantParts.push(text);
      }

      const rawReply = finalReply ?? assistantParts.join('\n\n');
      if (rawReply.trim() || newNativeSessionId || model) {
        return {
          replyText: redactSecrets(rawReply.trim()),
          ...(newNativeSessionId ? { newNativeSessionId } : {}),
          ...(model ? { model } : {}),
        };
      }
    }

    return {
      replyText: redactSecrets(trimmed),
    };
  }
}

export class OpenCodeContinuationAdapter implements HostHarnessSessionContinuationAdapter {
  readonly harnessId: HostHarnessId = 'opencode';
  readonly displayName = 'OpenCode';
  readonly supportsResume = false;
  readonly supportsTakeover = false;
  readonly supportsFork = false;
  readonly supportsCreate = false;

  resolveCapabilities(): HostSessionCapabilities {
    return { resumable: false, canTakeover: false, canFork: true };
  }

  buildCommand(input: ContinueCommandInput): ContinueCommandSpec {
    validateNativeSessionId(input.nativeSessionId);
    const prompt = assertPrompt(input.prompt);
    const seededPrompt = buildHandoffPrompt(prompt, input.handoffContext);
    return {
      harnessId: this.harnessId,
      strategy: 'pod-handoff',
      executable: 'opencode',
      args: ['run', seededPrompt],
      prompt: seededPrompt,
      usedHandoff: true,
      note: 'OpenCode does not support native session resume; using bounded Pod-context handoff.',
    };
  }

  parseOutput(stdout: string): ParsedContinueOutput {
    return {
      replyText: redactSecrets(stdout.trim()),
    };
  }
}

export class HostHarnessContinuationRegistry {
  private readonly adapters = new Map<string, HostHarnessSessionContinuationAdapter>();

  register(adapter: HostHarnessSessionContinuationAdapter): this {
    this.adapters.set(adapter.harnessId, adapter);
    return this;
  }

  get(harnessId: string): HostHarnessSessionContinuationAdapter | undefined {
    return this.adapters.get(harnessId);
  }

  list(): HostHarnessSessionContinuationAdapter[] {
    return [...this.adapters.values()];
  }
}

export function createDefaultContinuationRegistry(
  options: DefaultContinuationRegistryOptions = {},
): HostHarnessContinuationRegistry {
  return new HostHarnessContinuationRegistry()
    .register(new ClaudeCodeContinuationAdapter())
    .register(new CodexContinuationAdapter())
    .register(new AntigravityContinuationAdapter(options))
    .register(new OpenCodeContinuationAdapter())
    .register(new PiContinuationAdapter(options));
}

function appendBoundedBuffer(
  chunks: Buffer[],
  state: { bytes: number; truncated: boolean },
  chunk: Buffer | string,
  limit: number,
): void {
  const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
  if (state.bytes >= limit) {
    state.truncated = true;
    return;
  }
  const remaining = limit - state.bytes;
  if (buf.length > remaining) {
    chunks.push(Buffer.from(buf.subarray(0, remaining)));
    state.bytes += remaining;
    state.truncated = true;
    return;
  }
  chunks.push(Buffer.from(buf));
  state.bytes += buf.length;
}

export function createDefaultContinueRunner(): ContinueCommandRunner {
  return (input: ContinueRunnerInput) => new Promise<ContinueRunnerOutput>((resolve, reject) => {
    const child = spawn(input.executable, input.args, {
      cwd: input.cwd,
      env: buildAugmentedCliEnv(),
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const stdoutState = { bytes: 0, truncated: false };
    const stderrState = { bytes: 0, truncated: false };
    let timedOut = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      killTimer = setTimeout(() => child.kill('SIGKILL'), 2_000);
      killTimer.unref?.();
    }, Math.max(1, input.timeoutMs));
    timer.unref?.();

    const finish = (err: Error | null, exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (err) {
        reject(err);
        return;
      }
      resolve({
        exitCode,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        timedOut,
        truncated: stdoutState.truncated || stderrState.truncated,
      });
    };

    child.stdout?.on('data', (chunk: Buffer | string) => {
      appendBoundedBuffer(stdoutChunks, stdoutState, chunk, input.maxStdoutBytes);
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      appendBoundedBuffer(stderrChunks, stderrState, chunk, input.maxStderrBytes);
    });
    child.once('error', (error) => finish(error, null));
    child.once('close', (code) => finish(null, code));
  });
}

const GUI_OR_HELPER_PROCESS_RE = /\.app\/Contents\/|\belectron\b|--type=(?:renderer|gpu-process|utility|zygote|crashpad)|helper\s*\(/iu;
const XPOD_PROCESS_RE = /(?:^|[\s/\\_-])xpod(?:$|[\s/\\._-])/iu;

function commandMatchesExecutable(commandLine: string, executable: string): boolean {
  const escaped = executable.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const firstToken = commandLine.trim().split(/\s+/u, 1)[0] ?? '';
  const base = path.posix.basename(firstToken.replace(/\\/gu, '/'));
  if (base === executable) return true;
  if (base === 'node' || base === 'bun' || base === 'npx' || base === 'bunx') {
    const tokens = commandLine.trim().split(/\s+/u);
    const secondToken = (tokens[1] ?? '').replace(/\\/gu, '/');
    const scriptRe = new RegExp(`(?:^|/)${escaped}(?:$|/|\\.[cm]?js$)`, 'u');
    return scriptRe.test(secondToken);
  }
  return false;
}

function isSafeTakeoverCandidate(
  pid: number,
  commandLine: string,
  executables: readonly string[],
  selfPid: number,
  parentPid: number,
): boolean {
  if (!Number.isInteger(pid) || pid <= 1 || pid === selfPid || pid === parentPid) return false;
  if (!commandLine.trim()) return false;
  if (XPOD_PROCESS_RE.test(commandLine)) return false;
  if (GUI_OR_HELPER_PROCESS_RE.test(commandLine)) return false;
  return executables.some((executable) => commandMatchesExecutable(commandLine, executable));
}

/**
 * Locate CLI processes that own a session by matching the adapter executable
 * (or declared `executableAliases`) AND either an open handle on `sourcePath`
 * (`lsof`) or `nativeSessionId` in argv (`ps`). Excludes self, parent, xpod,
 * and Electron/GUI app processes.
 */
export async function findOwningProcesses(input: FindOwningProcessesInput): Promise<number[]> {
  const selfPid = input.selfPid ?? process.pid;
  const parentPid = input.parentPid ?? process.ppid;
  const executables = [input.executable, ...(input.executableAliases ?? [])];
  const execCommand = input.execCommand ?? (async (file: string, args: string[]) => {
    const result = await execFileAsync(file, args, { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: 5_000 });
    return { stdout: result.stdout };
  });

  const openPids = new Set<number>();
  if (input.sourcePath?.trim()) {
    try {
      const { stdout } = await execCommand('lsof', ['-F', 'pcn', '--', input.sourcePath.trim()]);
      for (const line of stdout.split(/\r?\n/u)) {
        if (line.startsWith('p')) {
          const parsed = Number.parseInt(line.slice(1), 10);
          if (Number.isInteger(parsed) && parsed > 1) openPids.add(parsed);
        }
      }
    } catch {
      // lsof exits non-zero when no process holds the file open (or is unavailable).
    }
  }

  let psStdout = '';
  try {
    const result = await execCommand('ps', ['-ax', '-o', 'pid=,command=']);
    psStdout = result.stdout;
  } catch (error) {
    if (input.failClosedOnPsError) {
      throw error instanceof Error ? error : new Error(String(error));
    }
    return [];
  }

  const matched = new Set<number>();
  for (const line of psStdout.split(/\r?\n/u)) {
    const match = line.match(/^\s*(\d+)\s+(.*)$/u);
    if (!match) continue;
    const pid = Number.parseInt(match[1]!, 10);
    const commandLine = match[2] ?? '';
    if (!isSafeTakeoverCandidate(pid, commandLine, executables, selfPid, parentPid)) continue;
    if (openPids.has(pid) || commandLine.includes(input.nativeSessionId)) {
      matched.add(pid);
    }
  }
  return [...matched];
}

function defaultIsAlive(pid: number, killProcess: (pid: number, signal: NodeJS.Signals | 0) => void): boolean {
  try {
    killProcess(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

export async function terminateOwningProcesses(
  pids: readonly number[],
  options: Pick<TakeoverProcessControl, 'killProcess' | 'sleep' | 'sigtermWaitMs' | 'flushWaitMs'> = {},
): Promise<{ terminatedPids: number[]; killedPids: number[] }> {
  if (pids.length === 0) return { terminatedPids: [], killedPids: [] };
  const killProcess = options.killProcess ?? ((pid, signal) => { process.kill(pid, signal); });
  const sleep = options.sleep ?? ((ms) => new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  }));
  const sigtermWaitMs = Math.max(0, options.sigtermWaitMs ?? DEFAULT_TAKEOVER_SIGTERM_WAIT_MS);
  const flushWaitMs = Math.max(0, options.flushWaitMs ?? DEFAULT_TAKEOVER_FLUSH_WAIT_MS);

  const terminatedPids: number[] = [];
  const killedPids: number[] = [];

  for (const pid of pids) {
    try {
      killProcess(pid, 'SIGTERM');
      terminatedPids.push(pid);
    } catch {
      // Process may have exited already.
    }
  }

  let remaining = terminatedPids.filter((pid) => defaultIsAlive(pid, killProcess));
  let waitedMs = 0;
  const stepMs = 50;
  while (remaining.length > 0 && waitedMs < sigtermWaitMs) {
    const delayMs = Math.min(stepMs, sigtermWaitMs - waitedMs);
    await sleep(delayMs);
    waitedMs += delayMs;
    remaining = remaining.filter((pid) => defaultIsAlive(pid, killProcess));
  }

  for (const pid of remaining) {
    try {
      killProcess(pid, 'SIGKILL');
      killedPids.push(pid);
    } catch {
      // Process exited between liveness check and SIGKILL.
    }
  }

  if (flushWaitMs > 0) {
    await sleep(flushWaitMs);
  }
  return { terminatedPids, killedPids };
}

export async function resolveEffectiveHostSessionCapabilities(
  adapter: HostHarnessSessionContinuationAdapter,
  input: { sourcePath?: string } = {},
): Promise<HostSessionCapabilities> {
  const base: HostSessionCapabilities = adapter.resolveCapabilities?.({ sourcePath: input.sourcePath }) ?? {
    resumable: adapter.supportsResume,
    canTakeover: adapter.supportsTakeover,
    canFork: true,
  };
  if (adapter.supportsQueueUntilIdle === true && base.canQueueUntilIdle === undefined) {
    base.canQueueUntilIdle = true;
  }
  if (!adapter.probeRuntimeCapabilities) {
    return base;
  }
  try {
    const probed = await adapter.probeRuntimeCapabilities({ sourcePath: input.sourcePath });
    return { ...base, ...probed };
  } catch {
    return {
      ...base,
      ...(base.canContinueWhileActive !== undefined ? { canContinueWhileActive: false } : {}),
    };
  }
}

export async function executeContinuation(
  options: ExecuteContinuationOptions,
): Promise<ContinueExecutionResult> {
  const mode: ContinueMode = options.mode === 'fork'
    ? 'fork'
    : options.mode === 'takeover'
      ? 'takeover'
      : 'resume';
  const harnessId = options.harnessId.trim().toLowerCase();
  const registry = options.registry ?? createDefaultContinuationRegistry();
  const adapter = registry.get(harnessId);

  if (!adapter) {
    return {
      ok: false,
      code: 'unsupported_harness',
      status: 400,
      message: `No continuation adapter registered for harness "${harnessId}"`,
      harnessId,
      mode,
      nativeSessionId: options.nativeSessionId,
    };
  }

  let nativeSessionId: string;
  try {
    nativeSessionId = validateNativeSessionId(options.nativeSessionId);
  } catch (error) {
    return {
      ok: false,
      code: 'invalid_session_id',
      status: 400,
      message: error instanceof Error ? error.message : 'Invalid nativeSessionId',
      harnessId,
      mode,
      nativeSessionId: options.nativeSessionId,
    };
  }

  const queue = options.queue ?? defaultContinuationQueue;
  return queue.enqueue(`${harnessId}:${nativeSessionId}`, async () => {
    const capabilities = await resolveEffectiveHostSessionCapabilities(adapter, { sourcePath: options.sourcePath });
    // Adapters enforcing single-owner resume refuse resume outright when non-resumable
    // (instead of falling through to a pod-handoff strategy like Antigravity Desktop App).
    if (mode === 'resume' && !capabilities.resumable && adapter.requiresExternalOwnerCheckOnResume === true) {
      const message = harnessId === 'claude-code' && isClaudeRemoteControlBridgeSource(options.sourcePath)
        ? '该会话由 Claude Remote Control 远程托管，无法原地续聊，请使用 FORK 模式基于当前上下文新开分支继续。'
        : `Session "${nativeSessionId}" is not resumable in place for harness "${harnessId}".${capabilities.canFork ? ' Use --mode fork to continue on a new branch.' : ''}`;
      return {
        ok: false,
        code: 'session_busy',
        status: 409,
        sessionStatus: 'active',
        suggestion: 'fork_or_wait',
        capabilities: {
          canTakeover: capabilities.canTakeover,
          canFork: capabilities.canFork,
          canContinueWhileActive: false,
          ...(capabilities.canQueueUntilIdle === false ? { canQueueUntilIdle: false } : {}),
        },
        message,
        harnessId,
        mode,
        nativeSessionId,
        activeCheck: {
          busy: true,
          ...(options.sourcePath ? { sourcePath: options.sourcePath } : {}),
          activeWithinSeconds: options.activeWithinSeconds ?? DEFAULT_ACTIVE_WITHIN_SECONDS,
        },
      };
    }
    if (mode === 'takeover' && !capabilities.canTakeover) {
      const message = harnessId === 'claude-code' && isClaudeRemoteControlBridgeSource(options.sourcePath)
        ? '该会话由 Claude Remote Control 远程托管，无法直接结束接管，请使用 FORK 模式基于当前上下文新开分支继续。'
        : `Session takeover is not supported for harness "${harnessId}" with this session source.`;
      return {
        ok: false,
        code: 'takeover_unsupported',
        status: 400,
        message,
        harnessId,
        mode,
        nativeSessionId,
      };
    }

    let validatedCwd: string | undefined;
    try {
      validatedCwd = await validateWorkingDirectory(options.cwd);
    } catch (error) {
      return {
        ok: false,
        code: 'invalid_cwd',
        status: 400,
        message: error instanceof Error ? error.message : 'Invalid working directory',
        harnessId,
        mode,
        nativeSessionId,
      };
    }

    const activeWithinSeconds = options.activeWithinSeconds ?? DEFAULT_ACTIVE_WITHIN_SECONDS;
    let activeCheck = await checkSessionActiveWrite(
      options.sourcePath,
      activeWithinSeconds,
      options.nowMs ?? Date.now(),
    );

    // Queue-until-idle: hold inside the per-session queue (never killing anything) until the
    // session has been quiet for the active window. The loop only exits on a fresh idle check,
    // so the spawn below always follows an up-to-date check.
    if (
      mode === 'resume'
      && activeCheck.busy
      && capabilities.canContinueWhileActive !== true
      && capabilities.canQueueUntilIdle === true
    ) {
      const tuning = options.queueUntilIdle ?? {};
      const now = tuning.now ?? Date.now;
      const sleep = tuning.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
      const requestedMax = tuning.maxWaitMs ?? adapter.queueUntilIdleMaxWaitMs ?? DEFAULT_QUEUE_UNTIL_IDLE_MAX_WAIT_MS;
      const maxWaitMs = Math.min(MAX_QUEUE_UNTIL_IDLE_WAIT_MS, Math.max(0, Number.isFinite(requestedMax) ? requestedMax : DEFAULT_QUEUE_UNTIL_IDLE_MAX_WAIT_MS));
      const pollMs = Math.max(1, tuning.pollIntervalMs ?? DEFAULT_QUEUE_UNTIL_IDLE_POLL_MS);
      const startedAt = now();
      while (activeCheck.busy) {
        const elapsed = now() - startedAt;
        if (elapsed >= maxWaitMs) {
          return {
            ok: false,
            code: 'session_busy',
            status: 409,
            sessionStatus: 'active',
            suggestion: 'fork_or_wait',
            capabilities: {
              canTakeover: capabilities.canTakeover,
              canFork: capabilities.canFork,
              canContinueWhileActive: false,
              canQueueUntilIdle: true,
            },
            message: `Session "${nativeSessionId}" stayed active for ${Math.round(elapsed / 1000)}s while queued for idle (max wait ${Math.round(maxWaitMs / 1000)}s). The message was not sent; retry later or use --mode fork.`,
            harnessId,
            mode,
            nativeSessionId,
            activeCheck,
          };
        }
        await sleep(Math.min(pollMs, maxWaitMs - elapsed));
        activeCheck = await checkSessionActiveWrite(options.sourcePath, activeWithinSeconds, now());
      }
    }

    const sessionActive = mode === 'resume' && activeCheck.busy;
    const shouldCheckOwnersOnResume = mode === 'resume'
      && (adapter.requiresExternalOwnerCheckOnResume === true
        || (sessionActive && adapter.requiresExternalOwnerCheckWhenActive === true));

    let effectiveSourcePath = options.sourcePath;
    let migrated = false;
    let migrationNote: string | undefined;
    if (adapter.prepareContinue && !options.dryRun && mode === 'fork') {
      try {
        const prepared = await adapter.prepareContinue({
          nativeSessionId,
          prompt: options.prompt,
          mode,
          ...(options.model !== undefined ? { model: options.model } : {}),
          sessionActive,
          sourcePath: options.sourcePath,
          cwd: validatedCwd,
          allowedSessionRoots: options.allowedSessionRoots,
          handoffContext: options.handoffContext,
        });
        if (prepared?.sourcePath) {
          effectiveSourcePath = prepared.sourcePath;
        }
        if (prepared?.migrated === true) {
          migrated = true;
        }
        if (prepared?.note) {
          migrationNote = prepared.note;
        }
      } catch (error) {
        return {
          ok: false,
          code: 'migration_failed',
          status: 500,
          message: redactSecrets(error instanceof Error ? error.message : String(error)),
          harnessId,
          mode,
          nativeSessionId,
          activeCheck,
        };
      }
    }

    let spec: ContinueCommandSpec | undefined;
    const buildSpec = (): ContinueCommandSpec => adapter.buildCommand({
      nativeSessionId,
      prompt: options.prompt,
      mode: mode === 'takeover' ? 'resume' : mode,
      ...(options.model !== undefined ? { model: options.model } : {}),
      sessionActive,
      sourcePath: effectiveSourcePath,
      cwd: validatedCwd,
      allowedSessionRoots: options.allowedSessionRoots,
      handoffContext: options.handoffContext,
      ...(migrated ? { migrated: true } : {}),
    });

    if (shouldCheckOwnersOnResume) {
      try {
        spec = buildSpec();
      } catch (error) {
        return {
          ok: false,
          code: 'invalid_continuation_request',
          status: 400,
          message: redactSecrets(error instanceof Error ? error.message : String(error)),
          harnessId,
          mode,
          nativeSessionId,
          activeCheck,
        };
      }
      const lookupInput: ExternalOwnerLookupInput = {
        nativeSessionId,
        sourcePath: options.sourcePath,
        cwd: validatedCwd,
        executable: spec.executable,
        executableAliases: adapter.executableAliases,
        selfPid: options.takeover?.selfPid,
        parentPid: options.takeover?.parentPid,
        configDir: options.takeover?.configDir,
        findProcesses: options.takeover?.findProcesses,
        isAlive: options.takeover?.isAlive,
      };
      let owners: ExternalSessionOwner[];
      try {
        if (options.takeover?.findExternalOwners) {
          owners = await options.takeover.findExternalOwners(lookupInput);
        } else if (adapter.findExternalOwners) {
          owners = await adapter.findExternalOwners(lookupInput);
        } else {
          const find = options.takeover?.findProcesses ?? findOwningProcesses;
          const pids = await find({
            executable: spec.executable,
            executableAliases: adapter.executableAliases,
            nativeSessionId,
            sourcePath: options.sourcePath,
            selfPid: options.takeover?.selfPid,
            parentPid: options.takeover?.parentPid,
            failClosedOnPsError: true,
          });
          owners = pids.map((pid) => ({ pid, ownerKind: 'cli' as const }));
        }
      } catch (error) {
        const detail = redactSecrets(sanitizeSingleLine(error instanceof Error ? error.message : String(error), 200));
        return {
          ok: false,
          code: 'session_busy',
          status: 409,
          sessionStatus: 'active',
          suggestion: 'fork_or_wait',
          capabilities: {
            canTakeover: capabilities.canTakeover,
            canFork: capabilities.canFork,
            canContinueWhileActive: false,
            ...(capabilities.canQueueUntilIdle === false ? { canQueueUntilIdle: false } : {}),
          },
          message: `Unable to verify external process ownership for session "${nativeSessionId}"${detail ? ` (${detail})` : ''}. Refusing concurrent resume; wait for it to exit or retry with --mode fork${capabilities.canTakeover ? ' or --mode takeover' : ''}.`,
          harnessId,
          mode,
          nativeSessionId,
          activeCheck,
        };
      }
      if (owners.length > 0) {
        const pids = owners.map((o) => o.pid);
        const hasRemoteControl = owners.some((o) => o.ownerKind === 'remote-control');
        return {
          ok: false,
          code: 'session_busy',
          status: 409,
          sessionStatus: 'active',
          suggestion: 'fork_or_wait',
          capabilities: {
            canTakeover: hasRemoteControl ? false : capabilities.canTakeover,
            canFork: capabilities.canFork,
            canContinueWhileActive: false,
            ...(capabilities.canQueueUntilIdle === false ? { canQueueUntilIdle: false } : {}),
          },
          message: hasRemoteControl
            ? `该会话由 Claude Remote Control 远程托管（PID ${pids.join(', ')}），无法原地续聊，请使用 FORK 模式基于当前上下文新开分支继续。`
            : `Session "${nativeSessionId}" is currently owned by an active external process (PID ${pids.join(', ')}). In-place resume is blocked; wait for it to exit or retry with --mode fork${capabilities.canTakeover ? ' or --mode takeover' : ''}.`,
          harnessId,
          mode,
          nativeSessionId,
          activeCheck,
        };
      }
    }

    if (sessionActive && capabilities.canContinueWhileActive !== true) {
      return {
        ok: false,
        code: 'session_busy',
        status: 409,
        sessionStatus: 'active',
        suggestion: 'fork_or_wait',
        capabilities: {
          canTakeover: capabilities.canTakeover,
          canFork: capabilities.canFork,
          canContinueWhileActive: false,
        },
        message: `Session "${nativeSessionId}" was written ${activeCheck.ageSeconds ?? 0}s ago (within ${activeCheck.activeWithinSeconds}s active window). Wait for it to finish or retry with --mode fork or --mode takeover.`,
        harnessId,
        mode,
        nativeSessionId,
        activeCheck,
      };
    }

    if (!spec) {
      try {
        spec = buildSpec();
      } catch (error) {
        return {
          ok: false,
          code: 'invalid_continuation_request',
          status: 400,
          message: redactSecrets(error instanceof Error ? error.message : String(error)),
          harnessId,
          mode,
          nativeSessionId,
          activeCheck,
        };
      }
    }

    const effectiveNote = spec.note ?? migrationNote;
    let displayCommand = {
      executable: spec.executable,
      args: redactCommandArgsForDisplay(spec.args, spec.prompt),
      ...(effectiveNote ? { note: effectiveNote } : {}),
    };

    if (options.dryRun) {
      return {
        ok: true,
        harnessId,
        mode,
        strategy: spec.strategy,
        nativeSessionId,
        replyText: '',
        usedHandoff: spec.usedHandoff,
        dryRun: true,
        exitCode: null,
        activeCheck,
        command: displayCommand,
      };
    }

    if (mode === 'takeover') {
      const lookupInput: ExternalOwnerLookupInput = {
        nativeSessionId,
        sourcePath: options.sourcePath,
        cwd: validatedCwd,
        executable: spec.executable,
        executableAliases: adapter.executableAliases,
        selfPid: options.takeover?.selfPid,
        parentPid: options.takeover?.parentPid,
        configDir: options.takeover?.configDir,
        findProcesses: options.takeover?.findProcesses,
        isAlive: options.takeover?.isAlive,
      };
      let pids: number[];
      if (options.takeover?.findExternalOwners || adapter.findExternalOwners) {
        const owners = options.takeover?.findExternalOwners
          ? await options.takeover.findExternalOwners(lookupInput)
          : await adapter.findExternalOwners!(lookupInput);
        if (owners.some((o) => o.ownerKind === 'remote-control')) {
          return {
            ok: false,
            code: 'takeover_unsupported',
            status: 400,
            message: '该会话由 Claude Remote Control 远程托管，无法直接结束接管，请使用 FORK 模式基于当前上下文新开分支继续。',
            harnessId,
            mode,
            nativeSessionId,
          };
        }
        pids = owners.map((o) => o.pid);
      } else {
        const find = options.takeover?.findProcesses ?? findOwningProcesses;
        pids = await find({
          executable: spec.executable,
          executableAliases: adapter.executableAliases,
          nativeSessionId,
          sourcePath: options.sourcePath,
          selfPid: options.takeover?.selfPid,
          parentPid: options.takeover?.parentPid,
        });
      }
      if (pids.length > 0) {
        await terminateOwningProcesses(pids, options.takeover);
      }
    }

    const runner = options.runner ?? createDefaultContinueRunner();
    let runResult: ContinueRunnerOutput;
    try {
      runResult = await runner({
        executable: spec.executable,
        args: spec.args,
        cwd: validatedCwd,
        timeoutMs: options.timeoutMs ?? DEFAULT_CONTINUE_TIMEOUT_MS,
        maxStdoutBytes: options.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES,
        maxStderrBytes: options.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES,
      });
    } catch (error) {
      return {
        ok: false,
        code: 'execution_failed',
        status: 500,
        message: redactSecrets(error instanceof Error ? error.message : String(error)),
        harnessId,
        mode,
        nativeSessionId,
        activeCheck,
        command: displayCommand,
      };
    }

    if (runResult.timedOut) {
      return {
        ok: false,
        code: 'execution_timeout',
        status: 504,
        message: `Continuation command "${spec.executable}" timed out`,
        harnessId,
        mode,
        nativeSessionId,
        activeCheck,
        command: displayCommand,
      };
    }

    if (
      runResult.exitCode !== 0
      && mode === 'resume'
      && !sessionActive
      && spec.strategy === 'native-resume'
      && capabilities.canContinueWhileActive === true
      && /thread-store conflict/iu.test(`${runResult.stderr}\n${runResult.stdout}`)
    ) {
      try {
        const queueSpec = adapter.buildCommand({
          nativeSessionId,
          prompt: options.prompt,
          mode: 'resume',
          ...(options.model !== undefined ? { model: options.model } : {}),
          sessionActive: true,
          sourcePath: options.sourcePath,
          cwd: validatedCwd,
          allowedSessionRoots: options.allowedSessionRoots,
          handoffContext: options.handoffContext,
        });
        if (queueSpec.strategy === 'native-queue') {
          const fallbackDisplayCommand = {
            executable: queueSpec.executable,
            args: redactCommandArgsForDisplay(queueSpec.args, queueSpec.prompt),
            ...(queueSpec.note ? { note: queueSpec.note } : {}),
          };
          const fallbackResult = await runner({
            executable: queueSpec.executable,
            args: queueSpec.args,
            cwd: validatedCwd,
            timeoutMs: options.timeoutMs ?? DEFAULT_CONTINUE_TIMEOUT_MS,
            maxStdoutBytes: options.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES,
            maxStderrBytes: options.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES,
          });
          spec = queueSpec;
          displayCommand = fallbackDisplayCommand;
          runResult = fallbackResult;
          if (runResult.timedOut) {
            return {
              ok: false,
              code: 'execution_timeout',
              status: 504,
              message: `Continuation command "${spec.executable}" timed out`,
              harnessId,
              mode,
              nativeSessionId,
              activeCheck,
              command: displayCommand,
            };
          }
        }
      } catch {
        // Fall through to report the original exit failure cleanly.
      }
    }

    if (runResult.exitCode !== 0) {
      const stderrSummary = sanitizeSingleLine(runResult.stderr, 240);
      return {
        ok: false,
        code: 'execution_failed',
        status: 502,
        message: `Continuation command "${spec.executable}" exited with code ${runResult.exitCode}${stderrSummary ? `: ${stderrSummary}` : ''}`,
        harnessId,
        mode,
        nativeSessionId,
        activeCheck,
        command: displayCommand,
      };
    }

    const parsed = adapter.parseOutput(runResult.stdout);
    const isQueued = spec.strategy === 'native-queue' && parsed.queued === true;
    const identityConfirmed = Boolean(parsed.nativeSessionIdentityConfirmed)
      && (spec.strategy === 'native-queue' || parsed.queued !== true);
    if ((mode === 'resume' || mode === 'takeover') && adapter.preservesNativeSessionIdentityOnResume
      && (!identityConfirmed || parsed.nativeSessionIdentityConflict || parsed.newNativeSessionId !== nativeSessionId)) {
      return {
        ok: false,
        code: 'session_identity_unconfirmed',
        status: 502,
        message: 'Native continuation did not confirm the requested session identity; its reply was not accepted.',
        harnessId,
        mode,
        nativeSessionId,
        activeCheck,
        command: displayCommand,
      };
    }
    return {
      ok: true,
      harnessId,
      mode,
      strategy: spec.strategy,
      nativeSessionId,
      ...(parsed.newNativeSessionId ? { newNativeSessionId: parsed.newNativeSessionId } : {}),
      ...(parsed.model ? { model: parsed.model } : {}),
      ...(isQueued ? { queued: true } : {}),
      ...(isQueued && parsed.queuedMessageId ? { queuedMessageId: parsed.queuedMessageId } : {}),
      ...(migrated ? { migrated: true } : {}),
      replyText: redactSecrets(parsed.replyText),
      usedHandoff: spec.usedHandoff,
      dryRun: false,
      exitCode: runResult.exitCode,
      activeCheck,
      command: displayCommand,
    };
  });
}

/**
 * Start a brand-new host harness session in a validated absolute working directory.
 * Always spawns with `shell: false`, bounds output, redacts secrets, and fails
 * cleanly with structured `invalid_request` / `create_unsupported` errors.
 */
export async function executeCreateSession(
  options: ExecuteCreateSessionOptions,
): Promise<CreateSessionExecutionResult> {
  const harnessId = typeof options.harnessId === 'string' ? options.harnessId.trim().toLowerCase() : '';
  if (!harnessId) {
    return {
      ok: false,
      code: 'invalid_request',
      status: 400,
      message: 'harnessId must be a non-empty string',
      harnessId,
    };
  }

  if (typeof options.prompt !== 'string' || !options.prompt.trim()) {
    return {
      ok: false,
      code: 'invalid_request',
      status: 400,
      message: 'prompt must be a non-empty string',
      harnessId,
    };
  }

  let rawCwd: string;
  if (options.cwd !== undefined) {
    if (typeof options.cwd !== 'string') {
      return {
        ok: false,
        code: 'invalid_request',
        status: 400,
        message: 'cwd must be a non-empty absolute directory path',
        harnessId,
      };
    }
    if (CONTROL_CHAR_RE.test(options.cwd)) {
      return {
        ok: false,
        code: 'invalid_request',
        status: 400,
        message: 'Working directory must not contain control characters',
        harnessId,
      };
    }
    rawCwd = options.cwd.trim() || options.defaultCwd?.trim() || process.cwd();
  } else {
    rawCwd = options.defaultCwd?.trim() || process.cwd();
  }

  let validatedCwd: string | undefined;
  try {
    validatedCwd = await validateWorkingDirectory(rawCwd, { requireAbsolute: true });
  } catch (error) {
    return {
      ok: false,
      code: 'invalid_request',
      status: 400,
      message: redactSecrets(error instanceof Error ? error.message : 'Invalid working directory'),
      harnessId,
    };
  }
  if (!validatedCwd) {
    return {
      ok: false,
      code: 'invalid_request',
      status: 400,
      message: 'cwd must be a non-empty absolute directory path',
      harnessId,
    };
  }

  const registry = options.registry ?? createDefaultContinuationRegistry();
  const adapter = registry.get(harnessId);
  if (!adapter || !adapter.supportsCreate || !adapter.buildCreateCommand) {
    return {
      ok: false,
      code: 'create_unsupported',
      status: 400,
      message: `Creating a new session is not supported for harness "${harnessId}"`,
      harnessId,
    };
  }

  let spec: ContinueCommandSpec;
  try {
    spec = adapter.buildCreateCommand({
      prompt: options.prompt,
      cwd: validatedCwd,
      ...(options.model !== undefined ? { model: options.model } : {}),
    });
  } catch (error) {
    return {
      ok: false,
      code: 'invalid_request',
      status: 400,
      message: redactSecrets(error instanceof Error ? error.message : String(error)),
      harnessId,
    };
  }

  const displayCommand = {
    executable: spec.executable,
    args: redactCommandArgsForDisplay(spec.args, spec.prompt),
    ...(spec.note ? { note: spec.note } : {}),
  };

  const runner = options.runner ?? createDefaultContinueRunner();
  let runResult: ContinueRunnerOutput;
  try {
    runResult = await runner({
      executable: spec.executable,
      args: spec.args,
      cwd: validatedCwd,
      timeoutMs: options.timeoutMs ?? DEFAULT_CONTINUE_TIMEOUT_MS,
      maxStdoutBytes: options.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES,
      maxStderrBytes: options.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES,
    });
  } catch (error) {
    return {
      ok: false,
      code: 'execution_failed',
      status: 500,
      message: redactSecrets(error instanceof Error ? error.message : String(error)),
      harnessId,
      command: displayCommand,
    };
  }

  if (runResult.timedOut) {
    return {
      ok: false,
      code: 'execution_timeout',
      status: 504,
      message: `Session creation command "${spec.executable}" timed out`,
      harnessId,
      command: displayCommand,
    };
  }

  if (runResult.exitCode !== 0) {
    const stderrSummary = redactSecrets(sanitizeSingleLine(runResult.stderr, 240));
    return {
      ok: false,
      code: 'execution_failed',
      status: 502,
      message: `Session creation command "${spec.executable}" exited with code ${runResult.exitCode}${stderrSummary ? `: ${stderrSummary}` : ''}`,
      harnessId,
      command: displayCommand,
    };
  }

  const parsed = adapter.parseOutput(runResult.stdout);
  return {
    ok: true,
    harnessId,
    cwd: validatedCwd,
    ...(parsed.newNativeSessionId ? { newNativeSessionId: parsed.newNativeSessionId } : {}),
    ...(parsed.model ? { model: parsed.model } : {}),
    replyText: redactSecrets(parsed.replyText),
    exitCode: runResult.exitCode,
    command: displayCommand,
  };
}
