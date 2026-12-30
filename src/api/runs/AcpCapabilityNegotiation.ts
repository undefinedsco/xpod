import os from 'node:os';
import { getLoggerFor } from 'global-logger-factory';
import { AcpRunner } from '../chatkit/runtime/AcpRunner';
import type { AgentProcessLaunch } from './AgentProcessSupervisor';
import { acpSessionRestoreCapabilities, REQUIRED_ACP_CAPABILITIES, type AcpCapability } from './AgentRuntimeTypes';

const logger = getLoggerFor('AcpCapabilityNegotiation');
const PROBE_STDERR_LOG_LIMIT = 600;

/**
 * Log-only summary of a failed probe's stderr: truncated, user directories collapsed to `~`
 * and token-shaped strings removed. Never returned in capability status and never written to
 * the Pod, so operators can diagnose a launch failure without it leaving the host.
 */
export function summarizeProbeStderr(stderr: string, homeDir: string = os.homedir()): string {
  let text = stderr.trim();
  if (homeDir && homeDir !== '/') {
    text = text.split(homeDir).join('~');
  }
  text = text
    .replace(/\/(?:Users|home)\/[^/\s'"`:)]+/gu, '~')
    .replace(/[A-Za-z]:\\Users\\[^\\\s'"`:)]+/gu, '~')
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/giu, '$1[redacted]@')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gu, 'Bearer [redacted]')
    .replace(/\b(?:sk|ghp|gho|xox[bap]|npm)[-_][A-Za-z0-9_-]{12,}/gu, '[redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/gu, '[redacted]')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/gu, '[redacted]');
  return text.length <= PROBE_STDERR_LOG_LIMIT ? text : `${text.slice(0, PROBE_STDERR_LOG_LIMIT)}…`;
}

const INITIALIZE_FRAME_LIMIT_BYTES = 64 * 1024;
const KNOWN_AGENT_CAPABILITY_KEYS: ReadonlySet<string> = new Set([
  'loadSession',
  'promptCapabilities',
  'mcpCapabilities',
  'sessionCapabilities',
]);

interface InitializeResult {
  protocolVersion?: unknown;
  agentCapabilities?: unknown;
  serverCapabilities?: unknown;
}

function advertisedCapabilityKeys(result: InitializeResult): string[] {
  const capabilities = result.agentCapabilities;
  if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)) {
    return [];
  }
  return Object.keys(capabilities as Record<string, unknown>)
    .filter((key) => !KNOWN_AGENT_CAPABILITY_KEYS.has(key))
    .sort();
}

/**
 * Why a supervised ACP initialize probe failed; carries no raw process output.
 *
 * `protocol-version` is the only established cause: the CLI answered and named an
 * integer protocol version other than 1. `handshake` and `malformed` mean the
 * probe could not be confirmed (timeout, abort, failed or absent/non-integer
 * response) and must not be reported as an isolation, version or capability fact.
 */
export type AcpNegotiationFailure = 'protocol-version' | 'handshake' | 'malformed';

async function initialize(
  launch: AgentProcessLaunch,
  timeoutMs: number,
): Promise<{ ok: true; result: InitializeResult } | { ok: false; failure: AcpNegotiationFailure; reason: string }> {
  const runner = new AcpRunner();
  let timer: NodeJS.Timeout | undefined;
  try {
    runner.attachSupervised(launch, {
      stdoutFrameLimitBytes: INITIALIZE_FRAME_LIMIT_BYTES,
      maxPendingRequests: 8,
      maxOutgoingBufferedBytes: INITIALIZE_FRAME_LIMIT_BYTES,
    });
    const request = runner.request<InitializeResult>('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'xpod', version: 'dev' },
    });
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), Math.max(1, timeoutMs));
    });
    const result = await Promise.race([ request, timeout ]);
    if (result === 'timeout') {
      runner.forceKill();
      return { ok: false, failure: 'handshake', reason: 'ACP initialize handshake timed out' };
    }
    return { ok: true, result: result ?? {} };
  } catch {
    return { ok: false, failure: 'handshake', reason: 'ACP initialize handshake failed' };
  } finally {
    if (timer) clearTimeout(timer);
    await runner.shutdown(1_000);
  }
}

export interface AcpNegotiatedCapabilities {
  capabilities: readonly AcpCapability[];
  missingCapabilities: readonly AcpCapability[];
  unsupportedCapabilities: readonly string[];
}

/** Probe ACP over the same supervised transport used to start an actual session. */
export async function negotiateAcpCapabilities(
  launch: AgentProcessLaunch,
  timeoutMs: number,
): Promise<
  { ok: true; value: AcpNegotiatedCapabilities }
  | { ok: false; failure: AcpNegotiationFailure; reason: string }
> {
  const handshake = await initialize(launch, timeoutMs);
  if (!handshake.ok) {
    const stderr = summarizeProbeStderr(launch.readStderr());
    logger.warn(`ACP probe failed (${handshake.failure}): ${handshake.reason}${stderr === '' ? '' : `; stderr: ${stderr}`}`);
    return handshake;
  }
  const { protocolVersion, agentCapabilities } = handshake.result;
  if (protocolVersion !== 1) {
    // Only an answered, explicit integer version is an established incompatibility.
    // A missing or non-integer field is an unconfirmable probe, not a version fact.
    if (Number.isSafeInteger(protocolVersion) && protocolVersion !== 1) {
      return { ok: false, failure: 'protocol-version', reason: `unsupported ACP protocolVersion ${protocolVersion}` };
    }
    return { ok: false, failure: 'malformed', reason: 'ACP initialize returned no usable protocolVersion' };
  }
  const restore = acpSessionRestoreCapabilities(agentCapabilities);
  return {
    ok: true,
    value: {
      capabilities: [...REQUIRED_ACP_CAPABILITIES, ...restore],
      missingCapabilities: restore.includes('acp.session_load') ? [] : ['acp.session_load'],
      unsupportedCapabilities: advertisedCapabilityKeys(handshake.result),
    },
  };
}
