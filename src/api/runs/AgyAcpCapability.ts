/**
 * Trusted AGY ACP descriptor and capability probe.
 *
 * AGY is the official Antigravity CLI. Xpod launches it only as `agy acp` from a
 * program-owned, absolute, hash-pinned executable under the existing
 * `AgentProcessSupervisor` OS sandbox. Nothing here accepts a path, executable or
 * argv from Pod state, HTTP input or a model.
 *
 * Installation is not capability. This module first probes `agy acp --help` in
 * the same sandbox, then performs the real ACP `initialize` handshake over the
 * existing `AcpRunner` transport. Only those two results can declare the executor
 * `available`; authentication remains owned by the CLI and `verified` can only be
 * set by a real controlled vendor turn, never by this probe or a fixture.
 *
 * The official AGY 1.5.x CLI writes its `acp --help` page to stderr, not stdout.
 * Help recognition therefore inspects both supervised streams, requires exit 0
 * and a usage line naming AGY or the pinned executable. A diagnostic that merely mentions
 * `acp` (for example `unknown command "acp"`) is not help.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { negotiateAcpCapabilities } from './AcpCapabilityNegotiation';
import {
  AgentProcessSupervisor,
  type AgentProcessBlock,
  type AgentProcessLaunch,
  type AgentProcessPolicy,
} from './AgentProcessSupervisor';
import type {
  AcpCapability,
  ExternalAgentRuntimeCapability,
  TaskExecutorReasonCode,
} from './AgentRuntimeTypes';
import { REQUIRED_ACP_CAPABILITIES, taskExecutorReasonForLaunchBlock } from './AgentRuntimeTypes';

/** Stable, program-owned executable id used by the supervisor descriptor. */
export const AGY_ACP_EXECUTABLE_ID = 'agy-acp';

/** Immutable argv for the AGY ACP server. Login is a user action, not a launch flag. */
export const AGY_ACP_ARGV: readonly string[] = Object.freeze([ 'acp' ]);

/** Metadata-only help probe argv. */
export const AGY_ACP_HELP_ARGV: readonly string[] = Object.freeze([ 'acp', '--help' ]);

/** Metadata-only version probe argv. */
export const AGY_ACP_VERSION_ARGV: readonly string[] = Object.freeze([ '--version' ]);

const REQUIRED_CAPABILITIES: readonly AcpCapability[] = REQUIRED_ACP_CAPABILITIES;

const SHA256_PATTERN = /^[0-9a-f]{64}$/u;

const DEFAULT_PROBE_TIMEOUT_MS = 15_000;

const HELP_STDOUT_LIMIT_BYTES = 64 * 1024;

/**
 * Independent bound for the help probe's stderr stream. AGY 1.5.x prints the
 * `acp --help` page there, so the head (where `Usage:` lives) must be retained;
 * the supervisor separately keeps a redacted tail for diagnostics.
 */
const HELP_STDERR_LIMIT_BYTES = 64 * 1024;

/**
 * The exact usage line an AGY ACP help page starts with. Recognition is
 * anchored to a line start so a diagnostic that merely quotes `acp` (for
 * example `unknown command "acp"`) is never mistaken for help.
 */
const AGY_ACP_USAGE_LINE = /^Usage: (.+?) acp(?:\s|\[|$)/gmu;

/**
 * Legacy stdout recognition. Older AGY builds and the synthetic fixtures print
 * the ACP help page on stdout; that shape stays accepted exactly as before.
 */
const AGY_ACP_STDOUT_HELP = /\bacp\b/iu;

/** A deployment-reviewed absolute AGY executable, its bytes and its version line. */
export interface TrustedAgyExecutable {
  readonly executable: string;
  readonly sha256: string;
  readonly version: string;
}

export interface TrustedAgyExecutableInput {
  readonly executable: string;
  readonly sha256: string;
  readonly version: string;
  /**
   * Deployment-approved writable roots. The AGY executable must not live inside
   * any of them; otherwise its bytes could change after hashing.
   */
  readonly writableRoots?: readonly string[];
}

function hasUnsafePathChars(candidate: string): boolean {
  return /[\u0000-\u001f\u007f]/u.test(candidate);
}

function isContainedIn(candidate: string, root: string): boolean {
  return candidate === root || candidate.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);
}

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

/**
 * Build the only AGY descriptor this deployment may launch.
 *
 * Throws for relative paths, malformed identity and an executable inside a
 * writable approved workspace. The returned object is frozen so callers cannot
 * append argv later.
 */
export function createTrustedAgyExecutable(input: TrustedAgyExecutableInput): TrustedAgyExecutable {
  if (typeof input.executable !== 'string' || !path.isAbsolute(input.executable)
    || hasUnsafePathChars(input.executable)) {
    throw new Error('AGY executable must be an absolute path without control characters');
  }
  if (typeof input.sha256 !== 'string' || !SHA256_PATTERN.test(input.sha256)) {
    throw new Error('AGY executable must be pinned with a lowercase hex SHA-256');
  }
  if (typeof input.version !== 'string' || input.version.trim() === ''
    || hasUnsafePathChars(input.version)) {
    throw new Error('AGY version must be a non-empty single line');
  }
  const executable = realpathAllowingMissing(input.executable);
  for (const root of input.writableRoots ?? []) {
    if (typeof root !== 'string' || !path.isAbsolute(root)) {
      throw new Error('AGY writable roots must be absolute paths');
    }
    const realRoot = realpathAllowingMissing(root);
    if (isContainedIn(executable, realRoot)) {
      throw new Error('AGY executable must not live inside a writable workspace');
    }
  }
  return Object.freeze({
    executable,
    sha256: input.sha256,
    version: input.version.trim(),
  });
}

/**
 * Explain why a supervised launch policy cannot be the trusted AGY ACP process.
 * Returns `undefined` when the descriptor is exactly the immutable `acp` launch.
 */
export function agyAcpDescriptorViolation(
  descriptor: AgentProcessPolicy['descriptor'],
  trusted?: TrustedAgyExecutable,
): string | undefined {
  if (descriptor.id !== AGY_ACP_EXECUTABLE_ID) {
    return `descriptor id must be "${AGY_ACP_EXECUTABLE_ID}"`;
  }
  if (typeof descriptor.executable !== 'string' || !path.isAbsolute(descriptor.executable)
    || hasUnsafePathChars(descriptor.executable)) {
    return 'executable must be an absolute path without control characters';
  }
  if (typeof descriptor.sha256 !== 'string' || !SHA256_PATTERN.test(descriptor.sha256)) {
    return 'executable must be pinned with a lowercase hex SHA-256';
  }
  if (typeof descriptor.version.expected !== 'string' || descriptor.version.expected.trim() === '') {
    return 'version must be a non-empty single line';
  }
  if (descriptor.version.args.length !== 1 || descriptor.version.args[0] !== '--version') {
    return 'version probe argv must be exactly ["--version"]';
  }
  if (descriptor.args.length !== 1 || descriptor.args[0] !== 'acp') {
    return 'argv must be exactly ["acp"]';
  }
  if (descriptor.companions?.length) {
    return 'AGY launch does not declare companion executables';
  }
  if (trusted) {
    if (realpathAllowingMissing(descriptor.executable) !== trusted.executable
      || descriptor.sha256 !== trusted.sha256
      || descriptor.version.expected.trim() !== trusted.version) {
      return 'descriptor does not match the trusted AGY executable identity';
    }
  }
  return undefined;
}

function usingTrustedDescriptor(
  policy: AgentProcessPolicy,
  trusted: TrustedAgyExecutable,
  argv: readonly string[],
): AgentProcessPolicy {
  return {
    ...policy,
    descriptor: { ...agyAcpDescriptor(trusted), args: [...argv] },
  };
}

export function agyAcpDescriptor(trusted: TrustedAgyExecutable): AgentProcessPolicy['descriptor'] {
  return {
    id: AGY_ACP_EXECUTABLE_ID,
    executable: trusted.executable,
    sha256: trusted.sha256,
    version: { args: [...AGY_ACP_VERSION_ARGV], expected: trusted.version },
    args: [...AGY_ACP_ARGV],
  };
}

function unavailable(
  reason: string,
  block?: AgentProcessBlock,
  trusted?: TrustedAgyExecutable,
  reasonCode?: TaskExecutorReasonCode,
): ExternalAgentRuntimeCapability {
  return declaration({
    status: 'unavailable',
    probed: false,
    trusted,
    reasonCode: block
      ? taskExecutorReasonForLaunchBlock(block.code)
      : reasonCode ?? (trusted ? 'review-missing' : 'not-installed'),
    reason: block ? `${reason} (${block.code}: ${block.message})` : reason,
  });
}

function updateRequired(
  reason: string,
  trusted?: TrustedAgyExecutable,
  reasonCode: TaskExecutorReasonCode = 'capability-missing',
): ExternalAgentRuntimeCapability {
  return declaration({ status: 'update-required', probed: false, trusted, reasonCode, reason });
}

function declaration(input: {
  status: ExternalAgentRuntimeCapability['status'];
  probed: boolean;
  capabilities?: readonly AcpCapability[];
  missingCapabilities?: readonly AcpCapability[];
  unsupportedCapabilities?: readonly string[];
  reasonCode?: TaskExecutorReasonCode;
  reason?: string;
  trusted?: TrustedAgyExecutable;
}): ExternalAgentRuntimeCapability {
  return {
    id: 'agy',
    protocol: 'acp',
    argv: [ ...AGY_ACP_ARGV ],
    executable: input.trusted
      ? { id: AGY_ACP_EXECUTABLE_ID, path: input.trusted.executable, version: input.trusted.version }
      : null,
    status: input.status,
    lifecycle: {
      installed: input.trusted !== undefined,
      probed: input.probed,
      authenticated: 'unknown',
      verified: false,
    },
    capabilities: input.capabilities ?? [],
    missingCapabilities: input.missingCapabilities ?? [ ...REQUIRED_CAPABILITIES ],
    unsupportedCapabilities: input.unsupportedCapabilities ?? [],
    ...(input.reasonCode === undefined ? {} : { reasonCode: input.reasonCode }),
    ...(input.reason === undefined ? {} : { reason: input.reason }),
  };
}

/** The honest declaration when no trusted AGY executable has been enrolled. */
export function unavailableAgyAcpCapability(reason = 'AGY CLI is not installed or pinned for this deployment'): ExternalAgentRuntimeCapability {
  return unavailable(reason);
}

function blockReason(block: AgentProcessBlock): string {
  return `${block.code}: ${block.message}`;
}

function mapBlock(block: AgentProcessBlock, trusted: TrustedAgyExecutable): ExternalAgentRuntimeCapability {
  if (block.code === 'version-mismatch') {
    return updateRequired(
      `Installed AGY does not match the pinned version; update AGY (${blockReason(block)})`,
      trusted,
      taskExecutorReasonForLaunchBlock(block.code),
    );
  }
  return unavailable('AGY ACP is unavailable on this host', block, trusted);
}

interface CaptureResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

function appendBounded(chunks: Buffer[], state: { bytes: number }, chunk: Buffer | string, limit: number): void {
  const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
  if (state.bytes >= limit) {
    return;
  }
  const remaining = limit - state.bytes;
  const retained = buffer.length <= remaining ? buffer : buffer.subarray(0, remaining);
  chunks.push(Buffer.from(retained));
  state.bytes += retained.length;
}

/**
 * Drain both supervised streams for the bounded help probe.
 *
 * `child.stdout`/`child.stderr` are consumed here so the process is never left
 * blocked on a full pipe. Each stream keeps at most its own byte budget; the
 * supervisor's redacted stderr tail stays available for diagnostics and is not
 * replaced by this capture.
 */
async function captureLaunch(launch: AgentProcessLaunch, timeoutMs: number): Promise<CaptureResult> {
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  const stdoutState = { bytes: 0 };
  const stderrState = { bytes: 0 };
  launch.child.stdout?.on('data', (chunk: Buffer | string) => {
    appendBounded(stdoutChunks, stdoutState, chunk, HELP_STDOUT_LIMIT_BYTES);
  });
  launch.child.stderr?.on('data', (chunk: Buffer | string) => {
    appendBounded(stderrChunks, stderrState, chunk, HELP_STDERR_LIMIT_BYTES);
  });

  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), Math.max(1, timeoutMs));
  });
  try {
    const result = await Promise.race([
      launch.completed,
      timedOut,
    ]);
    const captured = {
      stdout: Buffer.concat(stdoutChunks).toString('utf8'),
      stderr: Buffer.concat(stderrChunks).toString('utf8'),
    };
    if (result === 'timeout') {
      await launch.terminate('SIGKILL');
      return { code: null, signal: null, ...captured, timedOut: true };
    }
    return {
      code: result.code,
      signal: result.signal,
      ...captured,
      timedOut: false,
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Whether a completed help probe really printed the AGY ACP help page.
 *
 * Two legitimate shapes are accepted, each only with exit 0:
 * - stdout: the pre-1.5 behaviour (any `acp` token, unchanged from the original
 *   probe so older builds keep working);
 * - stderr: an exact usage line naming `agy` or the reviewed executable's
 *   basename. AGY derives the displayed name from the binary it runs.
 *
 * A non-zero exit, a timeout or an unrelated stderr diagnostic such as
 * `unknown command "acp"` fails closed.
 */
function showsAgyAcpHelp(help: CaptureResult, executable: string): boolean {
  if (help.timedOut || help.code !== 0) {
    return false;
  }
  if (AGY_ACP_STDOUT_HELP.test(help.stdout)) return true;
  const executableName = path.basename(executable);
  for (const [, command] of help.stderr.matchAll(AGY_ACP_USAGE_LINE)) {
    if (command === 'agy' || command === executableName) return true;
  }
  return false;
}

export interface AgyAcpProbeOptions {
  /** `undefined`/`null` means this deployment has not enrolled AGY. */
  readonly executable?: TrustedAgyExecutable | null;
  /** The existing OS-sandbox supervisor. A second launch path is never added. */
  readonly supervisor: Pick<AgentProcessSupervisor, 'launch'>;
  /**
   * Program-owned launch policy (workspace, native session dir, env allowlist).
   * Its descriptor is replaced with the trusted AGY descriptor before launch.
   */
  policyFor(argv: readonly string[]): AgentProcessPolicy | Promise<AgentProcessPolicy>;
  /** Bound for each sandboxed help/initialize probe. Defaults to 15s. */
  readonly timeoutMs?: number;
}

/**
 * No proved cause: the probe was admitted but could not be confirmed (timeout,
 * abort, or missing/unusable response). Stays unselectable and reports only
 * `probe-inconclusive`, never isolation/version/capability.
 */
function probeInconclusive(reason: string, trusted: TrustedAgyExecutable): ExternalAgentRuntimeCapability {
  return declaration({
    status: 'unavailable',
    probed: false,
    trusted,
    reasonCode: 'probe-inconclusive',
    reason,
  });
}

/**
 * Probe one installed AGY CLI and return its capability declaration.
 *
 * The same supervisor and `AcpRunner` as other external runtimes are reused.
 * A help page that never completes cannot be certified as either a sandbox or a
 * version/capability fact and reports `probe-inconclusive`; an explicit absence
 * of `agy acp` reports `update-required`; a supervisor block before launch is the
 * only source of `isolation-failed`. No result is `verified`.
 */
export async function probeAgyAcpCapability(
  options: AgyAcpProbeOptions,
): Promise<ExternalAgentRuntimeCapability> {
  const trusted = options.executable;
  if (!trusted) {
    return unavailableAgyAcpCapability();
  }
  if (!fs.existsSync(trusted.executable)) {
    // The trusted identity could not be resolved. Report `installed: false`
    // rather than a half-installed state whose version would be advertised.
    return unavailable('Reviewed AGY executable is not installed', undefined, undefined, 'not-installed');
  }
  const descriptorProblem = agyAcpDescriptorViolation(agyAcpDescriptor(trusted), trusted);
  if (descriptorProblem) {
    return unavailable(`AGY ACP descriptor is invalid: ${descriptorProblem}`, undefined, trusted, 'review-missing');
  }

  const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS);
  const basePolicy = await options.policyFor(AGY_ACP_HELP_ARGV);

  // 1. The installed CLI must actually expose `agy acp`. This runs in the OS sandbox.
  const helpLaunch = await options.supervisor.launch(
    usingTrustedDescriptor(basePolicy, trusted, AGY_ACP_HELP_ARGV),
  );
  if (helpLaunch.status === 'blocked') {
    return mapBlock(helpLaunch, trusted);
  }
  const help = await captureLaunch(helpLaunch, timeoutMs);
  if (help.timedOut) {
    // The launch was admitted, so this is not evidence about the sandbox.
    return probeInconclusive('AGY `acp --help` probe timed out before it could be confirmed', trusted);
  }
  if (!showsAgyAcpHelp(help, trusted.executable)) {
    return updateRequired(
      'Installed AGY does not expose `agy acp`; update AGY. Xpod does not fall back to a plain CLI or another executor',
      trusted,
    );
  }

  // 2. Negotiate real ACP capabilities. The immutable argv is only `acp`.
  const acpPolicy = await options.policyFor(AGY_ACP_ARGV);
  const acpLaunch = await options.supervisor.launch(
    usingTrustedDescriptor(acpPolicy, trusted, AGY_ACP_ARGV),
  );
  if (acpLaunch.status === 'blocked') {
    return mapBlock(acpLaunch, trusted);
  }
  const negotiated = await negotiateAcpCapabilities(acpLaunch, timeoutMs);
  if (!negotiated.ok) {
    // A proven integer protocol mismatch is a version fact. A timeout, abort or
    // missing/malformed initialize response is only an unconfirmed probe.
    return negotiated.failure === 'protocol-version'
      ? updateRequired(
        `Installed AGY could not negotiate ACP; update AGY (${negotiated.reason})`,
        trusted,
        'upgrade-required',
      )
      : probeInconclusive(
        `Installed AGY could not confirm its ACP capabilities (${negotiated.reason})`,
        trusted,
      );
  }
  const canRestore = negotiated.value.capabilities.includes('acp.session_load') ||
    negotiated.value.capabilities.includes('acp.session_resume');
  return declaration({
    status: 'available',
    probed: true,
    trusted,
    ...negotiated.value,
    ...(canRestore ? {} : {
      reason: 'Installed AGY advertises neither ACP session/load nor session/resume; native session restore requires an update',
    }),
  });
}
