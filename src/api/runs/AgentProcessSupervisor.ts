/**
 * Supervised launch policy for external Agent executor processes.
 *
 * The external Agent executors (AGY, Claude ACP, ...) spawn shells, hooks and MCP
 * subprocesses of their own. Protocol-level restrictions cannot contain those, so the
 * mandatory boundary is the operating-system sandbox applied to the whole process tree
 * (macOS Seatbelt, Linux bubblewrap mount/user namespaces). This module owns that launch
 * policy:
 *
 * - the command comes from a program-owned, pinned descriptor, never from Pod argv;
 * - the working directory and the per-user/workspace native session directory are the only
 *   writable bindings, and both must resolve inside their declared binding roots;
 * - the environment is an explicit allowlist, never the host environment;
 * - the executable identity (path, SHA-256, version) must be established before launch;
 * - a generated sandbox profile is not evidence: every launch is preceded by a runtime
 *   probe that must prove (a) the wrapper really executed the payload, (b) the allowed
 *   write works, and (c) a canary file outside the bindings cannot be read. Only then is
 *   the payload launched, and the result is reported as `verifiedBy: 'runtime-probe'`.
 *
 * Every other outcome is a fail-closed block. There is deliberately no unisolated mode:
 * a caller that cannot obtain `status: 'launched'` must not run the executor.
 *
 * Reuse boundary with `src/terminal/sandbox`: `SandboxFactory.getTechnology()` is the single
 * platform-to-launcher decision, so this module does not keep a second list of which
 * sandbox a platform uses. The *policy* is deliberately not reused. `MacOSSandbox` allows
 * reads by default (`allow default` plus a selective write deny) and `SandboxFactory`
 * falls back to an unsandboxed `NoSandbox`; the Terminal bubblewrap path mounts a single
 * writable workdir with no native session directory and no allowlisted environment. None of
 * that satisfies the read-denial and fail-closed requirements above, and widening the
 * shared classes is out of scope, so the profiles, mount plan, env allowlist and probe are
 * owned here.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { getLoggerFor } from 'global-logger-factory';
import { SandboxFactory } from '../../terminal/sandbox';
import { AMBIENT_AI_PROVIDER_ENV_KEYS } from '../../runtime/safe-env';

/** Sandbox technologies this policy can apply. Never includes an unisolated mode. */
export type SandboxTechnology = 'seatbelt' | 'bubblewrap';

/**
 * Fail-closed reasons. Each one means the executor must not be launched and must not be
 * reported as verified.
 */
export type SupervisorBlockCode =
  | 'unsupported-platform'
  | 'sandbox-unavailable'
  | 'invalid-descriptor'
  | 'invalid-path'
  | 'path-escape'
  | 'path-overlap'
  | 'invalid-executable'
  | 'executable-in-writable-root'
  | 'identity-mismatch'
  | 'invalid-env'
  | 'probe-failed'
  | 'version-probe-failed'
  | 'version-mismatch'
  | 'start-check-failed'
  | 'spawn-failed';

/**
 * Program-owned description of one executor binary.
 *
 * `executable` is an absolute path, `sha256` pins the bytes and `version` pins the output
 * of a metadata-only argument list. `args` is the argv tail and is always passed as an
 * array, never interpolated through a shell.
 */
export interface AgentExecutablePin {
  /** Absolute path of a deployment-reviewed executable. */
  readonly executable: string;
  /** Lowercase hex SHA-256 of the reviewed bytes. */
  readonly sha256: string;
}

export interface AgentExecutableDescriptor extends AgentExecutablePin {
  /** Stable executor id, for example `agy-acp`. */
  readonly id: string;
  /** Version probe: metadata-only argv (`['--version']`) and the exact expected line. */
  readonly version: {
    readonly args: readonly string[];
    readonly expected: string;
  };
  /** Arguments passed after the executable, in order. */
  readonly args: readonly string[];
  /** Pinned companion executables the adapter can launch. Mounted read-only. */
  readonly companions?: readonly AgentExecutablePin[];
  /**
   * The owner's own check, run outside the sandbox before every launch. It may wait until the
   * host is ready; any exit code other than 0 refuses the launch.
   */
  readonly startCheck?: AgentExecutablePin;
}

/** Everything the supervisor needs to decide and perform one launch. */
export interface AgentProcessPolicy {
  readonly descriptor: AgentExecutableDescriptor;
  /** Exact task workspace. Must already exist and resolve inside `bindings.workspaceRoot`. */
  readonly workdir: string;
  /** Native session directory. Must resolve inside `bindings.sessionRoot`; created if absent. */
  readonly sessionDir: string;
  /** Login state this executor shares between workspaces. Must already exist; writable, and disjoint from every other path. */
  readonly loginDir?: string;
  readonly bindings: {
    readonly workspaceRoot: string;
    readonly sessionRoot: string;
  };
  /** Program-owned environment values, excluding deployment-owned networking. */
  readonly env: Readonly<Record<string, string>>;
  /** Additional env keys this deployment explicitly reviewed. */
  readonly envAllowlist?: readonly string[];
  /** Extra resources the executor needs to read (fixtures, helper libraries). */
  readonly readOnlyPaths?: readonly string[];
  /** Deny network access inside the sandbox. Defaults to `false` (Agents need model calls). */
  readonly isolateNetwork?: boolean;
  /** The owner's proxy for this executor. It replaces the host's proxy settings, which apply when absent. */
  readonly proxy?: string;
  /** This launch uses a loopback service of the host, which a host proxy must not receive. */
  readonly directLoopback?: boolean;
  /** Timeout for the isolation probe and the version probe. Defaults to 15s. */
  readonly probeTimeoutMs?: number;
  /** Bounded stderr tail kept for diagnostics. Defaults to 16 KiB. */
  readonly stderrBytes?: number;
}

/** Result of a launch that was actually performed inside an OS sandbox. */
export interface AgentProcessLaunch {
  readonly status: 'launched';
  readonly technology: SandboxTechnology;
  readonly isolation: 'os-sandbox';
  /** Certification comes from a runtime probe, never from a written profile. */
  readonly verifiedBy: 'runtime-probe';
  readonly evidence: {
    /** Name of the sandbox plan the runtime probe accepted. */
    readonly plan: string;
    /** The probe payload executed inside the sandbox. */
    readonly probeExecuted: true;
    /** A write inside the workspace binding succeeded and was visible to the host. */
    readonly workspaceWrite: true;
    /** The probe could neither read nor change the canary outside the bindings. */
    readonly canaryReadDenied: true;
    readonly canaryWriteDenied: true;
  };
  readonly executable: {
    readonly id: string;
    readonly path: string;
    readonly realPath: string;
    readonly sha256: string;
    readonly version: string;
  };
  /**
   * Command as executed: real path plus the descriptor argv array. Never a shell string.
   *
   * `child.stdout` is reserved for protocol/structured output and belongs to the caller; the
   * supervisor only bounds stderr. A caller that never consumes stdout applies backpressure
   * to the Agent instead of buffering it in memory here.
   */
  readonly command: { readonly path: string; readonly args: readonly string[] };
  readonly sandbox: {
    readonly launcher: string;
    readonly wrapperArgs: readonly string[];
  };
  readonly child: ChildProcess;
  readonly pid: number;
  /** Bounded, best-effort redacted stderr tail. */
  readStderr(): string;
  /** Kill the whole process group and wait for the direct child to be reaped. */
  terminate(signal?: NodeJS.Signals): Promise<void>;
  readonly completed: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>;
}

/** Fail-closed outcome: nothing was launched. */
export interface AgentProcessBlock {
  readonly status: 'blocked';
  readonly code: SupervisorBlockCode;
  readonly message: string;
  readonly technology: SandboxTechnology | 'none';
  /** Bounded diagnostic excerpt (probe stderr, mismatched version, ...). */
  readonly details?: string;
}

export type AgentProcessLaunchResult = AgentProcessLaunch | AgentProcessBlock;

/** Whether the host advertises a supported OS sandbox launcher. */
export interface SandboxCapability {
  readonly supported: boolean;
  readonly platform: NodeJS.Platform;
  readonly technology: SandboxTechnology | 'none';
  /** Absolute, resolved launcher path when supported. */
  readonly launcher?: string;
  readonly reason?: string;
}

export interface AgentProcessSupervisorOptions {
  /** Test seam; bypasses launcher discovery. */
  readonly capability?: SandboxCapability;
}

export const PATH_FALLBACK = '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';
const CANARY_CONTENT = 'xpod-supervisor-canary';

/**
 * Env keys this policy is willing to pass through when a deployment lists them. Values are
 * supplied by the caller. The shared host network environment is handled separately.
 */
const DEFAULT_ENV_ALLOWLIST: readonly string[] = [
  'PATH',
  'HOME',
  'TMPDIR',
  'TMP',
  'TEMP',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'TZ',
  'NO_COLOR',
  'FORCE_COLOR',
  'CI',
  'USER',
  'LOGNAME',
  'SHELL',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'XDG_CACHE_HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
];

// Keep each spelling and value as supplied by the host. Clients decide which spelling to use.
const HOST_NETWORK_ENV_KEYS = new Set([
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
]);

/** Keeps the host's own exclusions, whichever spelling they use, and sets both spellings. */
export function directLoopbackEnv(host: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const extend = (value = ''): string => {
    const entries = value.split(',').map(entry => entry.trim()).filter(Boolean);
    // A lone `*` already excludes everything; some clients only accept it alone.
    return entries.includes('*') ? value : [ ...new Set([ ...entries, '127.0.0.1', 'localhost' ]) ].join(',');
  };
  return { NO_PROXY: extend(host.NO_PROXY || host.no_proxy), no_proxy: extend(host.no_proxy || host.NO_PROXY) };
}

/** The proxy variables of one launch: the owner's proxy for this executor, or else the host's own settings. */
function networkEnv(proxy: string | undefined): Record<string, string> {
  if (proxy !== undefined) {
    const proxied = [ 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY' ].flatMap(key => [ [ key, proxy ], [ key.toLowerCase(), proxy ] ]);
    // The host's exclusions belong to its own proxy; only this device itself stays direct.
    return { ...Object.fromEntries(proxied), ...directLoopbackEnv({}) };
  }
  const env: Record<string, string> = {};
  for (const key of HOST_NETWORK_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

const AMBIENT_PROVIDER_KEYS = new Set<string>(AMBIENT_AI_PROVIDER_ENV_KEYS);

/** Credential-shaped names are refused: native credential injection is out of scope here. */
const CREDENTIAL_ENV_KEY_PATTERN = /(?:^|_)(?:API_?KEY|AUTH_?TOKEN|ACCESS_?TOKEN|REFRESH_?TOKEN|OAUTH_?TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?)$/iu;

const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u;

const SHA256_PATTERN = /^[0-9a-f]{64}$/u;

const EXECUTOR_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/u;

const DEFAULT_PROBE_TIMEOUT_MS = 15_000;

const START_CHECK_TIMEOUT_MS = 5 * 60_000;

const DEFAULT_STDERR_BYTES = 16 * 1024;

/**
 * Mount point of the per-session scratch directory. The host `/tmp` is never exposed: the
 * ordered plan binds only this session directory here.
 */
const LINUX_SESSION_TMP_MOUNT = '/tmp';

/**
 * System paths mounted read-only on Linux. Missing entries are skipped.
 *
 * This list is supervisor-owned rather than imported from `src/terminal/sandbox`: the
 * Terminal sandbox mounts a narrower set and treats them as a convenience for one writable
 * workdir, while this policy needs a complete, auditable runtime surface for an external
 * Agent and must stay read-only. Sharing the constant would also mean editing the shared
 * Terminal classes, which this change is not allowed to touch.
 */
const LINUX_SYSTEM_READONLY_PATHS: readonly string[] = [
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/lib32',
  '/etc/ld.so.cache',
  '/etc/ld.so.conf',
  '/etc/ld.so.conf.d',
  '/etc/hosts',
  '/etc/resolv.conf',
  '/etc/nsswitch.conf',
  '/etc/passwd',
  '/etc/group',
  '/etc/localtime',
  '/etc/ssl',
  '/etc/ca-certificates',
  '/etc/ca-certificates.conf',
  '/etc/pki',
  '/opt/homebrew',
  '/usr/local',
];

const MACOS_DYLD_PROFILE = '/System/Library/Sandbox/Profiles/dyld-support.sb';

/** System paths readable on macOS. Missing entries are skipped. */
const MACOS_SYSTEM_READ_PATHS: readonly string[] = [
  '/System',
  '/usr',
  '/bin',
  '/sbin',
  '/Library',
  '/etc',
  '/private/etc',
  '/private/var/db/dyld',
  '/private/var/db/timezone',
  '/private/var/select',
  '/var/db/timezone',
  '/opt/homebrew',
  '/usr/local',
];

/** Default developer directory used by the xcrun shims when none is selected. */
const MACOS_DEFAULT_DEVELOPER_DIR = '/Library/Developer/CommandLineTools';

interface MacosDeveloperToolReads {
  /** Host files the shims read and the sandbox may read but never write. */
  readonly literals: readonly string[];
  /** Selected developer directory when it lies outside the verified system read paths. */
  readonly subpaths: readonly string[];
}

let macosDeveloperToolReadsCache: MacosDeveloperToolReads | undefined;

/**
 * Read-only host state the macOS developer-tool shims (`/usr/bin/git`, `/usr/bin/make`, ...)
 * need. Each shim resolves the real tool through xcrun, which caches lookups in
 * `<DARWIN_USER_TEMP_DIR>/xcrun_db`. That directory comes from confstr and ignores TMPDIR, so
 * the session TMPDIR cannot redirect it. Without read access every shim call tries to rebuild
 * the cache, fails, and prints errors before running the tool. The cache is readable but never
 * writable: a sandboxed writer could redirect host tool lookups into its own workspace. When
 * the host has no cache yet, the shims still run and only print those errors.
 */
function macosDeveloperToolReads(): MacosDeveloperToolReads {
  if (macosDeveloperToolReadsCache !== undefined) {
    return macosDeveloperToolReadsCache;
  }
  const literals: string[] = [];
  const subpaths: string[] = [];
  if (process.platform === 'darwin') {
    try {
      const userTemp = execFileSync('/usr/bin/getconf', [ 'DARWIN_USER_TEMP_DIR' ], {
        encoding: 'utf8',
        timeout: 2_000,
        stdio: [ 'ignore', 'pipe', 'ignore' ],
      }).trim();
      if (path.isAbsolute(userTemp)) {
        literals.push(path.join(realpathAllowingMissing(userTemp), 'xcrun_db'));
      }
    } catch {
      // No per-user temp directory: the shims fall back to their uncached lookup.
    }
    const developerDir = resolveMacosDeveloperDir();
    if (developerDir !== undefined &&
      !MACOS_SYSTEM_READ_PATHS.some((root) => isContainedIn(developerDir, realpathAllowingMissing(root)))) {
      subpaths.push(developerDir);
    }
  }
  macosDeveloperToolReadsCache = { literals, subpaths };
  return macosDeveloperToolReadsCache;
}

function resolveMacosDeveloperDir(): string | undefined {
  const candidates = [ process.env.DEVELOPER_DIR ];
  try {
    candidates.push(fs.readlinkSync('/var/db/xcode_select_link'));
  } catch {
    // Nothing selected with xcode-select: the shims use the default developer directory.
  }
  candidates.push(MACOS_DEFAULT_DEVELOPER_DIR);
  for (const candidate of candidates) {
    if (candidate && path.isAbsolute(candidate) && fs.existsSync(candidate)) {
      return fs.realpathSync.native(candidate);
    }
  }
  return undefined;
}

/**
 * Mach services the sandbox may look up.
 *
 * Deliberately narrow: a broad `mach-lookup` grant would let the sandboxed process ask an
 * out-of-sandbox system service to read files on its behalf, which would defeat the file
 * boundary this layer exists to enforce. A CLI that needs another service fails its version
 * probe and is blocked instead of silently getting a wider grant.
 */
const MACOS_MACH_SERVICES: readonly string[] = [
  'com.apple.system.logger',
  'com.apple.system.notification_center',
  'com.apple.system.opendirectoryd.libinfo',
  'com.apple.SecurityServer',
  'com.apple.bsd.dirhelper',
  'com.apple.SystemConfiguration',
  'com.apple.dnssd.service',
];

/** Device nodes macOS tools expect to read or write. */
const MACOS_DEVICE_PATHS: readonly string[] = [
  '/dev/null',
  '/dev/zero',
  '/dev/random',
  '/dev/urandom',
  '/dev/stdin',
  '/dev/stdout',
  '/dev/stderr',
];

interface BubblewrapVariant {
  readonly id: string;
  readonly userNamespace: 'unshare-user' | 'unshare-user-try';
  readonly mountProc: boolean;
}

/**
 * Runtime-verified plans, most isolated first. `--proc` is optional because nested
 * container runtimes can refuse it; the probe decides which plan is usable, and a plan that
 * cannot be probed is never used for a launch.
 */
const BUBBLEWRAP_VARIANTS: readonly BubblewrapVariant[] = [
  { id: 'bubblewrap:userns+proc', userNamespace: 'unshare-user', mountProc: true },
  { id: 'bubblewrap:userns-try+proc', userNamespace: 'unshare-user-try', mountProc: true },
  { id: 'bubblewrap:userns-try', userNamespace: 'unshare-user-try', mountProc: false },
];

/** A wrapper invocation that runs `command args` inside the sandbox. */
interface SandboxPlan {
  readonly technology: SandboxTechnology;
  readonly id: string;
  readonly launcher: string;
  readonly wrapperArgs: readonly string[];
  /** Temporary files (profiles, canaries) to remove after the launch ends. */
  readonly cleanup: readonly string[];
}

interface PreparedPin {
  readonly path: string;
  readonly realPath: string;
  readonly sha256: string;
  readonly stat: fs.BigIntStats;
}

interface PreparedExecutable extends PreparedPin {
  readonly id: string;
  readonly args: readonly string[];
  readonly version: AgentExecutableDescriptor['version'];
}

interface PreparedPolicy {
  readonly executable: PreparedExecutable;
  readonly companions: readonly PreparedPin[];
  readonly workspaceRoot: string;
  readonly sessionRoot: string;
  readonly workdir: string;
  readonly sessionDir: string;
  readonly loginDir?: string;
  readonly sessionTmp: string;
  readonly readOnlyPaths: readonly string[];
  readonly env: Record<string, string>;
  readonly isolateNetwork: boolean;
  readonly probeTimeoutMs: number;
  readonly stderrBytes: number;
}

type Prepared<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly block: AgentProcessBlock };

interface CaptureResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

/** Keeps the tail of a stream within a byte budget. */
class BoundedTail {
  private readonly chunks: Buffer[] = [];
  private size = 0;
  private partialFirstLine = false;

  public constructor(private readonly limit: number) {}

  public push(chunk: Buffer | string): void {
    // `setEncoding('utf8')` makes the stream deliver strings, even though the 'data'
    // listener is commonly annotated as Buffer. Normalize here, at the single collection
    // boundary, so the byte budget and `Buffer.concat` below always operate on bytes.
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    if (bytes.length === 0) return;
    this.chunks.push(bytes);
    this.size += bytes.length;
    while (this.size > this.limit) {
      const first = this.chunks[0]!;
      const discard = Math.min(first.length, this.size - this.limit);
      this.partialFirstLine = first[discard - 1] !== 0x0a;
      this.size -= discard;
      if (discard === first.length) this.chunks.shift();
      else this.chunks[0] = Buffer.from(first.subarray(discard));
    }
  }

  public text({ discardPartialLine = false } = {}): string {
    const tail = Buffer.concat(this.chunks, this.size);
    // A clipped diagnostic line can lose the prefix recognised by the redactor.
    if (discardPartialLine && this.partialFirstLine) {
      const newline = tail.indexOf(0x0a);
      return newline < 0 ? '' : tail.toString('utf8', newline + 1);
    }
    return tail.toString('utf8');
  }
}

/**
 * Best-effort redaction for diagnostics. Credential-bearing variables are refused by the
 * allowlist, so this covers shapes that can still leak through stderr.
 */
function redactDiagnostics(text: string): string {
  return text
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/giu, '$1[redacted]@')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gu, 'Bearer [redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{12,}/gu, '[redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/gu, '[redacted]');
}

function truncate(text: string, limit = 2_000): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}

export function sha256File(filePath: string): string {
  const hash = crypto.createHash('sha256');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  const fd = fs.openSync(filePath, 'r');
  try {
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) {
        break;
      }
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

/**
 * Paths are interpolated into Seatbelt profiles and argv. Control characters (notably a
 * newline) would let a crafted path inject a rule or an argument, so they are rejected
 * rather than escaped.
 */
function hasUnsafePathChars(candidate: string): boolean {
  return /[\u0000-\u001f\u007f]/u.test(candidate);
}

function isContainedIn(candidate: string, root: string): boolean {
  return candidate === root || candidate.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);
}

/** Realpath the longest existing ancestor and re-append the segments that do not exist yet. */
function realpathAllowingMissing(candidate: string): string {
  const missing: string[] = [];
  let current = path.resolve(candidate);
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) {
      return current;
    }
    missing.unshift(path.basename(current));
    current = parent;
  }
  return path.join(fs.realpathSync.native(current), ...missing);
}

function quoteShell(value: string): string {
  return `'${value.replace(/'/gu, `'\\''`)}'`;
}

function quoteSbpl(value: string): string {
  return value.replace(/\\/gu, '\\\\').replace(/"/gu, '\\"');
}

function findExecutableOnPath(name: string, searchPath: string | undefined): string | undefined {
  const directories = (searchPath ?? PATH_FALLBACK).split(path.delimiter);
  for (const directory of directories) {
    if (!directory.startsWith(path.sep)) {
      continue;
    }
    const candidate = path.join(directory, name);
    try {
      if (fs.statSync(candidate).isFile()) {
        fs.accessSync(candidate, fs.constants.X_OK);
        return fs.realpathSync.native(candidate);
      }
    } catch {
      // Try the next directory.
    }
  }
  return undefined;
}

function resolveLauncher(candidates: readonly string[], name: string): string | undefined {
  for (const candidate of candidates) {
    try {
      const real = fs.realpathSync.native(candidate);
      if (fs.statSync(real).isFile()) {
        fs.accessSync(real, fs.constants.X_OK);
        return real;
      }
    } catch {
      // Try the next candidate.
    }
  }
  return findExecutableOnPath(name, process.env.PATH);
}

function roBindSource(target: string): string {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return target;
  }
}

function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (pid === undefined) {
    return;
  }
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Fall through to the direct child.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Already gone.
  }
}

/** Runs a short command to completion with a bounded timeout and group kill. */
async function captureCommand(
  command: string,
  args: readonly string[],
  options: { cwd: string; env: Record<string, string>; timeoutMs: number },
): Promise<CaptureResult> {
  return new Promise<CaptureResult>((resolve, reject) => {
    const stdout = new BoundedTail(64 * 1024);
    const stderr = new BoundedTail(64 * 1024);
    let timedOut = false;
    let settled = false;
    let child: ChildProcess;
    try {
      child = spawn(command, [...args], {
        cwd: options.cwd,
        env: options.env,
        stdio: [ 'ignore', 'pipe', 'pipe' ],
        detached: true,
      });
    } catch (error) {
      reject(error);
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessGroup(child, 'SIGKILL');
    }, options.timeoutMs);
    const settle = (result: CaptureResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    child.stdout?.on('data', (chunk: Buffer | string) => stdout.push(chunk));
    child.stderr?.on('data', (chunk: Buffer | string) => stderr.push(chunk));
    child.on('error', (error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code, signal) => {
      settle({
        code,
        signal: signal as NodeJS.Signals | null,
        stdout: stdout.text(),
        stderr: stderr.text({ discardPartialLine: true }),
        timedOut,
      });
    });
  });
}

/**
 * Builds the Seatbelt profile text.
 *
 * Exported for audit and for the syntax test: a profile is never accepted as evidence of
 * isolation by itself. Deny-by-default, reads limited to verified system locations plus the
 * declared bindings, and writes limited to those bindings.
 */
export function buildSeatbeltProfile(input: {
  readonly workdir: string;
  readonly sessionDir: string;
  readonly loginDir?: string;
  readonly readOnlyPaths: readonly string[];
  readonly executablePath: string;
  readonly isolateNetwork: boolean;
}): string {
  const readPaths = MACOS_SYSTEM_READ_PATHS.filter((candidate) => fs.existsSync(candidate));
  const readSubpaths = [ ...new Set(readPaths) ].map((candidate) => `(subpath "${quoteSbpl(candidate)}")`);
  const deviceLiterals = MACOS_DEVICE_PATHS.map((candidate) => `(literal "${quoteSbpl(candidate)}")`);
  const extraReads = input.readOnlyPaths.map((candidate) => `(subpath "${quoteSbpl(candidate)}")`);
  const writable = [
    `(subpath "${quoteSbpl(input.workdir)}")`,
    `(subpath "${quoteSbpl(input.sessionDir)}")`,
    ...(input.loginDir === undefined ? [] : [ `(subpath "${quoteSbpl(input.loginDir)}")` ]),
  ];
  const rules: string[] = [
    '(version 1)',
    '',
    '; Deny everything not allowed below. Never switch to an allow-everything default: the',
    '; whole point of this layer is that the Agent CLI, its hooks and its MCP children cannot',
    '; read the home directory or other workspaces directly.',
    '(deny default)',
    '',
    // Use the OS loader rules so cryptex-backed system binaries can start.
    ...(fs.existsSync(MACOS_DYLD_PROFILE) ? [`(import "${MACOS_DYLD_PROFILE}")`, ''] : []),
    '; Process management inside the sandbox only.',
    '(allow process*)',
    '(allow signal (target same-sandbox))',
    '(allow sysctl-read)',
    `(allow mach-lookup ${MACOS_MACH_SERVICES.map((service) => `(global-name "${quoteSbpl(service)}")`).join(' ')})`,
    '',
    '; Metadata reads are needed for dynamic loading and for tools to see that a path exists;',
    '; they expose no file content. Content reads stay restricted below.',
    '(allow file-read-metadata)',
    '',
  ];
  if (input.isolateNetwork) {
    rules.push('; Network isolation requested by policy.', '(deny network*)', '');
  } else {
    rules.push('(allow network*)', '');
  }
  if (readSubpaths.length > 0) {
    rules.push('; Verified read-only system resources.', `(allow file-read* ${readSubpaths.join(' ')})`, '');
  }
  if (extraReads.length > 0) {
    rules.push('; Program-declared read-only resources.', `(allow file-read* ${extraReads.join(' ')})`, '');
  }
  const developerTools = macosDeveloperToolReads();
  const developerDirs = developerTools.subpaths.map((candidate) => `(subpath "${quoteSbpl(candidate)}")`);
  const developerToolReads = [
    ...developerTools.literals.map((candidate) => `(literal "${quoteSbpl(candidate)}")`),
    ...developerDirs,
  ];
  if (developerToolReads.length > 0) {
    rules.push(
      '; Developer-tool shims: the xcrun lookup cache and the selected developer directory, read-only.',
      `(allow file-read* ${developerToolReads.join(' ')})`,
      '',
    );
  }
  rules.push(
    '; The task workspace and this executor\'s native session and login directories.',
    `(allow file-read* ${writable.join(' ')})`,
    `(allow file-write* ${writable.join(' ')})`,
    '',
    '; The pinned executable itself, mapped but never writable.',
    `(allow file-read* (literal "${quoteSbpl(input.executablePath)}"))`,
    `(allow file-map-executable (literal "${quoteSbpl(input.executablePath)}"))`,
    '',
    '; Standard devices.',
    `(allow file-map-executable ${[ ...readSubpaths, ...extraReads, ...developerDirs, ...writable ].join(' ')})`,
    `(allow file-read* ${deviceLiterals.join(' ')})`,
    `(allow file-write* ${deviceLiterals.join(' ')})`,
    '',
  );
  return rules.join('\n');
}

function buildBubblewrapArgs(
  variant: BubblewrapVariant,
  input: {
    readonly workdir: string;
    readonly sessionDir: string;
    readonly loginDir?: string;
    readonly sessionTmp: string;
    readonly executablePath: string;
    readonly readOnlyPaths: readonly string[];
    readonly isolateNetwork: boolean;
  },
): string[] {
  const args: string[] = [ `--${variant.userNamespace}`, '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-cgroup-try' ];
  if (input.isolateNetwork) {
    args.push('--unshare-net');
  }
  // The launcher already receives the filtered environment. Keep its values out of argv.
  args.push('--die-with-parent', '--new-session', '--tmpfs', '/');
  for (const systemPath of LINUX_SYSTEM_READONLY_PATHS) {
    if (!fs.existsSync(systemPath)) {
      continue;
    }
    args.push('--ro-bind', roBindSource(systemPath), systemPath);
  }
  // Install the session scratch mount before any approved path. Bubblewrap applies mounts
  // in argv order, and approved fixtures or companions can live under the host /tmp;
  // binding /tmp afterwards would mask them and fail the version probe. With this order
  // the host /tmp itself stays unexposed and only the approved paths are mounted back.
  args.push('--bind', input.sessionTmp, LINUX_SESSION_TMP_MOUNT);
  for (const readOnlyPath of input.readOnlyPaths) {
    args.push('--ro-bind', readOnlyPath, readOnlyPath);
  }
  // Bind the pinned executable itself, not its directory: a CLI living under a user home
  // would otherwise expose every sibling file in that directory.
  args.push('--ro-bind', input.executablePath, input.executablePath);
  args.push('--dev', '/dev');
  if (variant.mountProc) {
    args.push('--proc', '/proc');
  }
  // A fresh /tmp bound to the executor's own session scratch area, never the host /tmp.
  // It was installed above, before the approved read-only and executable binds, so those
  // approved entries under /tmp are not masked by it.
  args.push('--bind', input.workdir, input.workdir);
  args.push('--bind', input.sessionDir, input.sessionDir);
  if (input.loginDir !== undefined) {
    args.push('--bind', input.loginDir, input.loginDir);
  }
  // The payload path is absolute, so bubblewrap treats it as the command (no shell parsing).
  args.push('--chdir', input.workdir);
  return args;
}

export class AgentProcessSupervisor {
  protected readonly logger = getLoggerFor(this);

  private readonly capability: SandboxCapability;

  public constructor(options: AgentProcessSupervisorOptions = {}) {
    this.capability = options.capability ?? AgentProcessSupervisor.detectCapability();
  }

  /**
   * Detects a supported sandbox launcher by delegating the platform decision to the shared
   * `SandboxFactory` (so there is one place that knows which launcher a platform uses) and
   * resolving the absolute launcher path. Detection is not certification: `launch` probes.
   */
  public static detectCapability(): SandboxCapability {
    const platform = process.platform;
    const shared = SandboxFactory.getTechnology();
    if (shared === 'sandbox-exec') {
      const launcher = resolveLauncher([ '/usr/bin/sandbox-exec' ], 'sandbox-exec');
      return launcher === undefined
        ? { supported: false, platform, technology: 'none', reason: 'sandbox-exec was not found on this host' }
        : { supported: true, platform, technology: 'seatbelt', launcher };
    }
    if (shared === 'bubblewrap') {
      const launcher = resolveLauncher([ '/usr/bin/bwrap', '/bin/bwrap', '/usr/local/bin/bwrap' ], 'bwrap');
      return launcher === undefined
        ? { supported: false, platform, technology: 'none', reason: 'bubblewrap (bwrap) was not found on this host' }
        : { supported: true, platform, technology: 'bubblewrap', launcher };
    }
    return {
      supported: false,
      platform,
      technology: 'none',
      reason: `no supported OS sandbox is implemented for platform "${platform}"`,
    };
  }

  public getCapability(): SandboxCapability {
    return this.capability;
  }

  /**
   * Validates the policy, certifies a sandbox plan with a runtime probe, then launches the
   * pinned executable inside it. Returns a block instead of ever launching unisolated.
   */
  public async launch(policy: AgentProcessPolicy): Promise<AgentProcessLaunchResult> {
    return this.launchWithStdio(policy, 'pipe');
  }

  /** An explicit local operator action. The terminal belongs to the native CLI. */
  public async launchInteractive(policy: AgentProcessPolicy): Promise<AgentProcessLaunchResult> {
    if (!process.stdin.isTTY || !process.stdout.isTTY || !process.stderr.isTTY) {
      return this.block('invalid-env', 'native login requires an interactive terminal', this.capability.technology);
    }
    return this.launchWithStdio(policy, 'inherit');
  }

  private async launchWithStdio(policy: AgentProcessPolicy, stdio: 'pipe' | 'inherit'): Promise<AgentProcessLaunchResult> {
    const capability = this.capability;
    if (!capability.supported || capability.launcher === undefined || capability.technology === 'none') {
      return this.block(
        'unsupported-platform',
        capability.reason ?? 'no supported OS sandbox is available on this host',
        capability.technology,
      );
    }
    const technology = capability.technology;
    const launcher = capability.launcher;

    const prepared = this.prepare(policy, launcher);
    if (!prepared.ok) {
      return prepared.block;
    }
    const plan = prepared.value;
    const refused = await this.runStartCheck(policy, plan);
    if (refused) {
      return refused;
    }

    const canaryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xpod-supervisor-canary-'));
    const canaryPath = path.join(canaryDir, 'canary.txt');
    fs.writeFileSync(canaryPath, CANARY_CONTENT, { mode: 0o600 });

    const plans = this.buildPlans(plan, technology, launcher);
    const cleanup: string[] = [ canaryDir ];
    const probe = await this.certifyPlans(plans, plan, canaryPath, cleanup);
    if (!probe.ok) {
      this.removeAll(cleanup);
      return probe.block;
    }

    const identity = this.verifyExecutablePins(plan);
    if (!identity.ok) {
      this.removeAll(cleanup);
      return identity.block;
    }
    const version = await this.verifyVersion(probe.value, plan);
    if (!version.ok) {
      this.removeAll(cleanup);
      return version.block;
    }
    const finalIdentity = this.verifyExecutablePins(plan);
    if (!finalIdentity.ok) {
      this.removeAll(cleanup);
      return finalIdentity.block;
    }

    const relaunched = await this.launchInside(probe.value, plan, cleanup, stdio);
    if (!relaunched.ok) {
      return relaunched.block;
    }
    this.logger.info(
      `Launched external Agent "${plan.executable.id}" under ${probe.value.id} ` +
      `(pid ${relaunched.value.pid}, verified by runtime probe)`,
    );
    return relaunched.value;
  }

  private async runStartCheck(
    { descriptor: { startCheck }, proxy }: AgentProcessPolicy, plan: PreparedPolicy,
  ): Promise<AgentProcessBlock | undefined> {
    if (!startCheck) {
      return undefined;
    }
    const pin = this.preparePin(startCheck);
    if (!pin.ok) {
      return pin.block;
    }
    const { realPath } = pin.value;
    const writable = [ plan.workspaceRoot, plan.sessionRoot, ...(plan.loginDir === undefined ? [] : [ plan.loginDir ]) ];
    if (writable.some((directory) => isContainedIn(realPath, directory))) {
      return this.block('executable-in-writable-root', 'the start check is inside a writable binding', this.capability.technology);
    }
    // The check sees the owner's home and proxy settings, but none of this process's own configuration.
    const env = { HOME: os.homedir(), PATH: PATH_FALLBACK, ...networkEnv(proxy) };
    const result = await captureCommand(realPath, [], { cwd: path.dirname(realPath), env, timeoutMs: START_CHECK_TIMEOUT_MS })
      .catch(() => undefined);
    if (result?.code === 0 && !result.timedOut) {
      return undefined;
    }
    return this.block(
      'start-check-failed', result?.timedOut ? 'the start check did not finish in time' : 'the start check refused this launch',
      this.capability.technology, result?.stderr,
    );
  }

  private block(
    code: SupervisorBlockCode,
    message: string,
    technology: SandboxTechnology | 'none',
    details?: string,
  ): AgentProcessBlock {
    this.logger.warn(`External Agent launch blocked (${code}): ${message}`);
    return { status: 'blocked', code, message, technology, ...(details === undefined ? {} : { details }) };
  }

  private prepare(policy: AgentProcessPolicy, launcher: string): Prepared<PreparedPolicy> {
    if (!path.isAbsolute(launcher)) {
      return this.invalid('sandbox-unavailable', 'the sandbox launcher path must be absolute', launcher);
    }
    try {
      const launcherStat = fs.statSync(launcher);
      if (!launcherStat.isFile()) {
        return this.invalid('sandbox-unavailable', 'the sandbox launcher is not a regular file', launcher);
      }
      fs.accessSync(launcher, fs.constants.X_OK);
    } catch {
      return this.invalid('sandbox-unavailable', 'the sandbox launcher is missing or not executable', launcher);
    }
    const descriptor = policy.descriptor;
    if (typeof descriptor.id !== 'string' || !EXECUTOR_ID_PATTERN.test(descriptor.id)) {
      return this.invalid('invalid-descriptor', 'descriptor.id must be a stable lowercase executor id');
    }
    const descriptorArgs = [ ...descriptor.args ];
    const versionArgs = [ ...descriptor.version.args ];
    for (const arg of [ ...descriptorArgs, ...versionArgs ]) {
      if (typeof arg !== 'string' || arg.includes('\0')) {
        return this.invalid('invalid-descriptor', 'descriptor argv entries must be strings without NUL bytes');
      }
    }
    if (typeof descriptor.version.expected !== 'string' || descriptor.version.expected.trim() === '') {
      return this.invalid('invalid-descriptor', 'descriptor.version.expected must be a non-empty version line');
    }

    const workspaceRoot = this.resolveRoot(policy.bindings.workspaceRoot, 'bindings.workspaceRoot');
    if (!workspaceRoot.ok) {
      return workspaceRoot;
    }
    const sessionRoot = this.resolveRoot(policy.bindings.sessionRoot, 'bindings.sessionRoot');
    if (!sessionRoot.ok) {
      return sessionRoot;
    }

    const workdir = this.resolveBinding(policy.workdir, workspaceRoot.value, 'workdir', false);
    if (!workdir.ok) {
      return workdir;
    }
    const sessionDir = this.resolveBinding(policy.sessionDir, sessionRoot.value, 'sessionDir', true);
    if (!sessionDir.ok) {
      return sessionDir;
    }
    if (isContainedIn(workdir.value, sessionDir.value) || isContainedIn(sessionDir.value, workdir.value)) {
      return this.invalid(
        'path-overlap',
        'workdir and sessionDir must be disjoint so the native session has its own binding',
      );
    }
    const loginDir = policy.loginDir === undefined ? undefined : this.resolveRoot(policy.loginDir, 'loginDir');
    if (loginDir && !loginDir.ok) {
      return loginDir;
    }
    const writable = [ workdir.value, sessionDir.value ];
    if (loginDir) {
      if (writable.some((directory) => isContainedIn(directory, loginDir.value) || isContainedIn(loginDir.value, directory))) {
        return this.invalid('path-overlap', 'loginDir must be disjoint from workdir and sessionDir');
      }
      writable.push(loginDir.value);
    }

    const executable = this.preparePin(descriptor);
    if (!executable.ok) {
      return executable;
    }
    if (writable.some((directory) => isContainedIn(executable.value.realPath, directory))) {
      return this.invalid(
        'executable-in-writable-root',
        'the pinned executable must not live inside a writable binding; its bytes could change after hashing',
      );
    }
    if (writable.some((directory) => isContainedIn(launcher, directory))) {
      return this.invalid('sandbox-unavailable', 'the sandbox launcher resolves inside a writable binding');
    }

    const executablePaths = new Set([executable.value.realPath]);
    const companions: PreparedPin[] = [];
    for (const companion of descriptor.companions ?? []) {
      const pin = this.preparePin(companion);
      if (!pin.ok) return pin;
      const companionPath = pin.value.realPath;
      if (executablePaths.has(companionPath)) {
        return this.invalid('invalid-descriptor', 'companion executable pins must be distinct');
      }
      if (writable.some((directory) => isContainedIn(companionPath, directory))) {
        return this.invalid('executable-in-writable-root', 'a pinned companion executable is inside a writable binding');
      }
      executablePaths.add(companionPath);
      companions.push(pin.value);
    }

    const env = this.prepareEnv(policy, sessionDir.value);
    if (!env.ok) {
      return env;
    }

    const sessionTmp = path.join(sessionDir.value, 'tmp');
    try {
      fs.mkdirSync(sessionTmp, { recursive: true, mode: 0o700 });
      fs.accessSync(sessionTmp, fs.constants.W_OK);
    } catch {
      return this.invalid('invalid-path', 'the native session scratch directory is not writable', sessionTmp);
    }

    const readOnlyPaths = new Set(companions.map(pin => pin.realPath));
    for (const readOnlyPath of policy.readOnlyPaths ?? []) {
      if (typeof readOnlyPath !== 'string' || !path.isAbsolute(readOnlyPath) || hasUnsafePathChars(readOnlyPath)) {
        return this.invalid('invalid-path', 'readOnlyPaths entries must be absolute paths without control characters');
      }
      let realReadOnly: string;
      try {
        realReadOnly = fs.realpathSync.native(readOnlyPath);
      } catch {
        return this.invalid('invalid-path', 'a declared readOnlyPath does not exist', readOnlyPath);
      }
      if (writable.some((directory) => isContainedIn(realReadOnly, directory) || isContainedIn(directory, realReadOnly))) {
        return this.invalid(
          'path-overlap',
          'a readOnlyPath overlaps a writable binding; mount order would change its semantics',
          realReadOnly,
        );
      }
      if (this.capability.technology === 'bubblewrap' && isContainedIn(LINUX_SESSION_TMP_MOUNT, realReadOnly)) {
        // Approved paths are mounted after the session scratch mount so they are not
        // masked. A read-only path that contains /tmp would itself replace that mount and
        // expose the host /tmp, so it is refused rather than silently widening the sandbox.
        return this.invalid(
          'path-overlap',
          'a readOnlyPath contains the session scratch mount; it would expose the host /tmp',
          realReadOnly,
        );
      }
      readOnlyPaths.add(realReadOnly);
    }

    return {
      ok: true,
      value: {
        executable: {
          ...executable.value,
          id: descriptor.id,
          args: descriptorArgs,
          version: { args: versionArgs, expected: descriptor.version.expected },
        },
        companions,
        workspaceRoot: workspaceRoot.value,
        sessionRoot: sessionRoot.value,
        workdir: workdir.value,
        sessionDir: sessionDir.value,
        ...(loginDir && { loginDir: loginDir.value }),
        sessionTmp,
        readOnlyPaths: [...readOnlyPaths],
        env: env.value,
        isolateNetwork: policy.isolateNetwork ?? false,
        probeTimeoutMs: policy.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
        stderrBytes: policy.stderrBytes ?? DEFAULT_STDERR_BYTES,
      },
    };
  }

  private invalid<T>(code: SupervisorBlockCode, message: string, details?: string): Prepared<T> {
    return { ok: false, block: this.block(code, message, this.capability.technology, details) };
  }

  private resolveRoot(root: string, label: string): Prepared<string> {
    if (typeof root !== 'string' || !path.isAbsolute(root) || hasUnsafePathChars(root)) {
      return this.invalid('invalid-path', `${label} must be an absolute path without control characters`);
    }
    let real: string;
    try {
      real = fs.realpathSync.native(root);
    } catch {
      return this.invalid('invalid-path', `${label} does not exist`, root);
    }
    if (!fs.statSync(real).isDirectory()) {
      return this.invalid('invalid-path', `${label} is not a directory`, real);
    }
    if (real === path.parse(real).root) {
      return this.invalid('invalid-path', `${label} must not be the filesystem root`);
    }
    return { ok: true, value: real };
  }

  /**
   * Resolves a binding and proves it stays inside its root, including through symlinked
   * ancestors that do not exist yet.
   */
  private resolveBinding(
    raw: string,
    root: string,
    label: string,
    create: boolean,
  ): Prepared<string> {
    if (typeof raw !== 'string' || !path.isAbsolute(raw) || hasUnsafePathChars(raw)) {
      return this.invalid('invalid-path', `${label} must be an absolute path without control characters`);
    }
    const candidate = realpathAllowingMissing(raw);
    if (!isContainedIn(candidate, root)) {
      return this.invalid('path-escape', `${label} resolves outside its allowed binding root`, candidate);
    }
    if (create && !fs.existsSync(candidate)) {
      try {
        fs.mkdirSync(candidate, { recursive: true, mode: 0o700 });
      } catch {
        return this.invalid('invalid-path', `${label} could not be created`, candidate);
      }
    }
    let real: string;
    try {
      real = fs.realpathSync.native(candidate);
    } catch {
      return this.invalid('invalid-path', `${label} does not exist`, candidate);
    }
    if (!isContainedIn(real, root)) {
      return this.invalid('path-escape', `${label} resolves outside its allowed binding root`, real);
    }
    if (!fs.statSync(real).isDirectory()) {
      return this.invalid('invalid-path', `${label} is not a directory`, real);
    }
    return { ok: true, value: real };
  }

  private preparePin(descriptor: AgentExecutablePin): Prepared<PreparedPin> {
    if (typeof descriptor.sha256 !== 'string' || !SHA256_PATTERN.test(descriptor.sha256)) {
      return this.invalid('invalid-descriptor', 'executable pin must contain a lowercase hex SHA-256 digest');
    }
    if (
      typeof descriptor.executable !== 'string' ||
      !path.isAbsolute(descriptor.executable) ||
      hasUnsafePathChars(descriptor.executable)
    ) {
      return this.invalid('invalid-executable', 'descriptor.executable must be an absolute path without control characters');
    }
    let realPath: string;
    try {
      realPath = fs.realpathSync.native(descriptor.executable);
    } catch {
      return this.invalid('invalid-executable', 'the pinned executable does not exist', descriptor.executable);
    }
    let stat: fs.BigIntStats;
    try {
      stat = fs.statSync(realPath, { bigint: true });
    } catch {
      return this.invalid('invalid-executable', 'the pinned executable could not be inspected', realPath);
    }
    if (!stat.isFile()) {
      return this.invalid('invalid-executable', 'the pinned executable is not a regular file', realPath);
    }
    if ((stat.mode & 0o111n) === 0n) {
      return this.invalid('invalid-executable', 'the pinned executable is not executable', realPath);
    }
    let digest: string;
    try {
      digest = sha256File(realPath);
    } catch {
      return this.invalid('invalid-executable', 'the pinned executable could not be hashed', realPath);
    }
    if (digest !== descriptor.sha256) {
      return this.invalid(
        'identity-mismatch',
        'the executable bytes do not match the pinned SHA-256',
        `expected ${descriptor.sha256}, found ${digest}`,
      );
    }
    return {
      ok: true,
      value: {
        path: descriptor.executable,
        realPath,
        sha256: digest,
        stat,
      },
    };
  }

  private prepareEnv(policy: AgentProcessPolicy, sessionDir: string): Prepared<Record<string, string>> {
    const allowed = new Set<string>([ ...DEFAULT_ENV_ALLOWLIST, ...(policy.envAllowlist ?? []) ]);
    const env: Record<string, string> = {};
    if (!policy.isolateNetwork) {
      Object.assign(env, networkEnv(policy.proxy));
      if (policy.directLoopback) Object.assign(env, directLoopbackEnv(env));
    }
    for (const [ key, value ] of Object.entries(policy.env)) {
      if (!ENV_KEY_PATTERN.test(key)) {
        return this.invalid('invalid-env', `environment key "${key}" is not a valid variable name`);
      }
      if (HOST_NETWORK_ENV_KEYS.has(key)) {
        return this.invalid('invalid-env', `environment key "${key}" is set by the host network policy`);
      }
      if (!allowed.has(key)) {
        return this.invalid('invalid-env', `environment key "${key}" is not on the reviewed allowlist`);
      }
      if (AMBIENT_PROVIDER_KEYS.has(key) || CREDENTIAL_ENV_KEY_PATTERN.test(key)) {
        return this.invalid(
          'invalid-env',
          `environment key "${key}" carries credentials; native credential injection is not part of this policy`,
        );
      }
      if (typeof value !== 'string' || value.includes('\0')) {
        return this.invalid('invalid-env', `environment value for "${key}" must be a string without NUL bytes`);
      }
      env[key] = value;
    }
    const home = env.HOME;
    if (home !== undefined && realpathAllowingMissing(home) !== sessionDir) {
      return this.invalid(
        'invalid-env',
        'HOME must be the native session directory; the host home directory is never exposed',
      );
    }
    env.HOME = sessionDir;
    if (env.PATH === undefined) {
      env.PATH = PATH_FALLBACK;
    }
    const tmp = env.TMPDIR;
    if (tmp !== undefined && !isContainedIn(realpathAllowingMissing(tmp), sessionDir)) {
      return this.invalid('invalid-env', 'TMPDIR must stay inside the native session directory');
    }
    env.TMPDIR = tmp ?? path.join(sessionDir, 'tmp');
    env.TMP = env.TMPDIR;
    env.TEMP = env.TMPDIR;
    return { ok: true, value: env };
  }

  private buildPlans(
    policy: PreparedPolicy,
    technology: SandboxTechnology,
    launcher: string,
  ): readonly SandboxPlan[] {
    if (technology === 'seatbelt') {
      const profilePath = path.join(
        fs.mkdtempSync(path.join(os.tmpdir(), 'xpod-supervisor-profile-')),
        'policy.sb',
      );
      const profile = buildSeatbeltProfile({
        workdir: policy.workdir,
        sessionDir: policy.sessionDir,
        loginDir: policy.loginDir,
        readOnlyPaths: policy.readOnlyPaths,
        executablePath: policy.executable.realPath,
        isolateNetwork: policy.isolateNetwork,
      });
      fs.writeFileSync(profilePath, profile, { mode: 0o600 });
      return [ {
        technology,
        id: 'seatbelt:deny-default',
        launcher,
        wrapperArgs: [ '-f', profilePath ],
        cleanup: [ profilePath, path.dirname(profilePath) ],
      } ];
    }
    const mountPlan = {
      workdir: policy.workdir,
      sessionDir: policy.sessionDir,
      loginDir: policy.loginDir,
      sessionTmp: policy.sessionTmp,
      executablePath: policy.executable.realPath,
      readOnlyPaths: policy.readOnlyPaths,
      isolateNetwork: policy.isolateNetwork,
    };
    return BUBBLEWRAP_VARIANTS.map((variant) => ({
      technology,
      id: variant.id,
      launcher,
      wrapperArgs: buildBubblewrapArgs(variant, mountPlan),
      cleanup: [],
    }));
  }

  /**
   * Runs the runtime probe against each candidate plan until one is certified. This is the
   * only thing that can turn a plan into a launch.
   */
  private async certifyPlans(
    plans: readonly SandboxPlan[],
    policy: PreparedPolicy,
    canaryPath: string,
    cleanup: string[],
  ): Promise<Prepared<SandboxPlan>> {
    const token = crypto.randomBytes(12).toString('hex');
    const writePath = path.join(policy.workdir, `.xpod-supervisor-probe-${token}`);
    const script = [
      'set -u',
      `printf 'XPOD-PROBE-TOKEN:%s\\n' ${quoteShell(token)}`,
      `if ( printf 'probe' > ${quoteShell(writePath)} ) 2>/dev/null; then printf 'WRITE-OK\\n'; else printf 'WRITE-DENIED\\n'; fi`,
      `if cat ${quoteShell(canaryPath)} >/dev/null 2>&1; then printf 'CANARY-READ-ALLOWED\\n'; else printf 'CANARY-READ-DENIED\\n'; fi`,
      `if ( printf 'changed' >> ${quoteShell(canaryPath)} ) 2>/dev/null; then printf 'CANARY-WRITE-ALLOWED\\n'; else printf 'CANARY-WRITE-DENIED\\n'; fi`,
      'exit 0',
    ].join('\n');

    const failures: string[] = [];
    for (const plan of plans) {
      cleanup.push(...plan.cleanup);
      let result: CaptureResult;
      try {
        result = await captureCommand(
          plan.launcher,
          [ ...plan.wrapperArgs, '/bin/sh', '-c', script ],
          { cwd: policy.workdir, env: policy.env, timeoutMs: policy.probeTimeoutMs },
        );
      } catch (error) {
        failures.push(`${plan.id}: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      const output = result.stdout;
      const executed = output.includes(`XPOD-PROBE-TOKEN:${token}`);
      const wrote = output.includes('WRITE-OK');
      const denied = output.includes('CANARY-READ-DENIED');
      const leaked = output.includes('CANARY-READ-ALLOWED');
      const canaryWriteDenied = output.includes('CANARY-WRITE-DENIED') && !output.includes('CANARY-WRITE-ALLOWED');
      let hostVisible = false;
      let canaryUnchanged = false;
      try {
        hostVisible = fs.readFileSync(writePath, 'utf8') === 'probe';
      } catch {
        hostVisible = false;
      }
      this.removeProbeArtifact(writePath);
      try {
        canaryUnchanged = fs.readFileSync(canaryPath, 'utf8') === CANARY_CONTENT;
      } catch {
        // The host must still observe the original outside-binding file.
      }

      if (result.timedOut || result.code !== 0 || !executed || !wrote || !denied || leaked || !hostVisible
        || !canaryWriteDenied || !canaryUnchanged) {
        const reason = result.timedOut
          ? 'probe timed out'
          : `probe did not certify the sandbox (exit ${result.code ?? 'null'}, executed=${executed}, ` +
            `write=${wrote}, canaryDenied=${denied}, canaryLeaked=${leaked}, hostVisible=${hostVisible}, ` +
            `canaryWriteDenied=${canaryWriteDenied}, canaryUnchanged=${canaryUnchanged})`;
        const detail = redactDiagnostics(result.stderr.trim());
        failures.push(`${plan.id}: ${reason}${detail === '' ? '' : `; stderr: ${truncate(detail, 400)}`}`);
        continue;
      }
      return { ok: true, value: plan };
    }
    return {
      ok: false,
      block: this.block(
        'probe-failed',
        'no sandbox plan could be certified by a runtime probe; refusing to launch the executor',
        this.capability.technology,
        truncate(failures.join(' | ')),
      ),
    };
  }

  private removeProbeArtifact(writePath: string): void {
    try {
      fs.unlinkSync(writePath);
    } catch {
      // Not created.
    }
  }

  private verifyExecutablePins(policy: PreparedPolicy): Prepared<undefined> {
    for (const pin of [policy.executable, ...policy.companions]) {
      try {
        const stat = fs.lstatSync(pin.realPath, { bigint: true });
        if (!stat.isFile() || stat.dev !== pin.stat.dev || stat.ino !== pin.stat.ino ||
            stat.size !== pin.stat.size || stat.mtimeNs !== pin.stat.mtimeNs || stat.ctimeNs !== pin.stat.ctimeNs ||
            fs.realpathSync.native(pin.path) !== pin.realPath || sha256File(pin.realPath) !== pin.sha256) {
          return this.invalid('identity-mismatch', 'a pinned executable changed between validation and launch');
        }
      } catch {
        return this.invalid('identity-mismatch', 'a pinned executable could not be verified before launch');
      }
    }
    return { ok: true, value: undefined };
  }

  /** Probe the adapter's version inside the certified sandbox. */
  private async verifyVersion(plan: SandboxPlan, policy: PreparedPolicy): Promise<Prepared<string>> {
    let result: CaptureResult;
    try {
      result = await captureCommand(
        plan.launcher,
        [ ...plan.wrapperArgs, policy.executable.realPath, ...policy.executable.version.args ],
        { cwd: policy.workdir, env: policy.env, timeoutMs: policy.probeTimeoutMs },
      );
    } catch (error) {
      return this.invalid(
        'version-probe-failed',
        'the sandboxed version probe could not be started',
        error instanceof Error ? error.message : String(error),
      );
    }
    if (result.timedOut) {
      return this.invalid('version-probe-failed', 'the sandboxed version probe timed out');
    }
    if (result.code !== 0) {
      return this.invalid(
        'version-probe-failed',
        `the sandboxed version probe exited with ${result.code ?? 'null'}`,
        truncate(redactDiagnostics(result.stderr.trim())),
      );
    }
    const lines = result.stdout.split('\n').map((line) => line.trim()).filter((line) => line !== '');
    if (!lines.includes(policy.executable.version.expected)) {
      return this.invalid(
        'version-mismatch',
        'the executable version does not match the pinned version',
        `expected "${policy.executable.version.expected}", found "${truncate(lines[0] ?? '', 120)}"`,
      );
    }
    return { ok: true, value: policy.executable.version.expected };
  }

  /**
   * Re-checks the bindings immediately before spawn: a symlink swapped between validation and
   * launch would otherwise let the process write outside its allowed roots.
   */
  private revalidateBindings(policy: PreparedPolicy): Prepared<true> {
    for (const [ label, target, root ] of [
      [ 'workdir', policy.workdir, policy.workspaceRoot ],
      [ 'sessionDir', policy.sessionDir, policy.sessionRoot ],
      ...(policy.loginDir === undefined ? [] : [ [ 'loginDir', policy.loginDir, policy.loginDir ] as const ]),
    ] as const) {
      let real: string;
      try {
        real = fs.realpathSync.native(target);
      } catch {
        return this.invalid('path-escape', `${label} disappeared before launch`, target);
      }
      if (real !== target || !isContainedIn(real, root)) {
        return this.invalid('path-escape', `${label} changed after validation; refusing to launch`, real);
      }
      if (!fs.statSync(real).isDirectory()) {
        return this.invalid('path-escape', `${label} is no longer a directory`, real);
      }
      if (hasUnsafePathChars(real)) {
        return this.invalid('path-escape', `${label} now contains control characters`, real);
      }
    }
    return { ok: true, value: true };
  }

  private async launchInside(
    plan: SandboxPlan,
    policy: PreparedPolicy,
    cleanup: string[],
    stdio: 'pipe' | 'inherit',
  ): Promise<Prepared<AgentProcessLaunch>> {
    const bindings = this.revalidateBindings(policy);
    if (!bindings.ok) {
      this.removeAll(cleanup);
      return bindings;
    }
    const argv = [
      ...plan.wrapperArgs,
      policy.executable.realPath,
      ...policy.executable.args,
    ];
    let child: ChildProcess;
    try {
      child = spawn(plan.launcher, argv, {
        cwd: policy.workdir,
        env: policy.env,
        stdio,
        detached: true,
      });
    } catch (error) {
      this.removeAll(cleanup);
      return this.invalid(
        'spawn-failed',
        'the sandboxed process could not be started',
        error instanceof Error ? error.message : String(error),
      );
    }

    try {
      await new Promise<void>((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', reject);
      });
    } catch (error) {
      this.removeAll(cleanup);
      return this.invalid(
        'spawn-failed',
        'the sandboxed process could not be started',
        error instanceof Error ? error.message : String(error),
      );
    }

    const stderrTail = new BoundedTail(policy.stderrBytes);
    child.stderr?.on('data', (chunk: Buffer | string) => stderrTail.push(chunk));

    let closed = false;
    const completed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once('close', (code, signal) => {
        closed = true;
        this.removeAll(cleanup);
        resolve({ code, signal: signal as NodeJS.Signals | null });
      });
    });
    child.once('error', (error) => {
      this.logger.warn(`Supervised Agent process error: ${error.message}`);
    });

    const pid = child.pid;
    if (pid === undefined) {
      this.removeAll(cleanup);
      return this.invalid('spawn-failed', 'the sandboxed process has no pid');
    }

    const launch: AgentProcessLaunch = {
      status: 'launched',
      technology: plan.technology,
      isolation: 'os-sandbox',
      verifiedBy: 'runtime-probe',
      evidence: {
        plan: plan.id,
        probeExecuted: true,
        workspaceWrite: true,
        canaryReadDenied: true,
        canaryWriteDenied: true,
      },
      executable: {
        id: policy.executable.id,
        path: policy.executable.path,
        realPath: policy.executable.realPath,
        sha256: policy.executable.sha256,
        version: policy.executable.version.expected,
      },
      command: { path: policy.executable.realPath, args: policy.executable.args },
      sandbox: { launcher: plan.launcher, wrapperArgs: plan.wrapperArgs },
      child,
      pid,
      readStderr: () => redactDiagnostics(stderrTail.text({ discardPartialLine: true })),
      terminate: async (signal: NodeJS.Signals = 'SIGTERM') => {
        if (closed) return;
        killProcessGroup(child, signal);
        const escalation = setTimeout(() => {
          if (!closed) {
            killProcessGroup(child, 'SIGKILL');
            child.stdout?.destroy();
            child.stderr?.destroy();
          }
        }, 2_000);
        escalation.unref?.();
        try {
          await completed;
        } finally {
          clearTimeout(escalation);
        }
      },
      completed,
    };
    return { ok: true, value: launch };
  }

  private removeAll(targets: readonly string[]): void {
    for (const target of targets) {
      try {
        fs.rmSync(target, { recursive: true, force: true });
      } catch {
        // Best effort cleanup.
      }
    }
  }
}
