import { AcpRunner } from '../chatkit/runtime/AcpRunner';
import {
  AcpHandshakeAbortedError,
  acpHandshakeBudget,
  acpHandshakeRequest,
  initializeAcpSession,
} from '../chatkit/runtime/AcpHandshake';
import { acpSessionRestoreCapabilities } from './AgentRuntimeTypes';
import type { AgentProcessPolicy, AgentProcessSupervisor } from './AgentProcessSupervisor';
import {
  AcpSessionHistoryReplay,
  type AcpSessionHistoryLimits,
  type AcpSessionHistoryReadResult,
} from './AcpSessionHistoryReplay';

const SHUTDOWN_GRACE_MS = 1_000;

export interface ReadAcpSessionHistoryInput {
  /** The already-reviewed launch policy; the caller owns its executable pin. */
  readonly policy: AgentProcessPolicy;
  readonly supervisor: Pick<AgentProcessSupervisor, 'launch'>;
  /** Exact native session id resolved from the live binding, never from the UI. */
  readonly sessionId: string;
  readonly signal: AbortSignal;
  readonly timeoutMs?: number;
  readonly limits?: Partial<AcpSessionHistoryLimits>;
}

/**
 * Replay one existing native session for display only.
 *
 * This is deliberately not a turn: it starts the same supervised client,
 * negotiates `initialize`, requires the negotiated `session/load` capability and
 * writes only that request. It never calls `session/new` or `session/prompt`,
 * registers no request handler (so a replayed permission request is answered
 * with a protocol error and can never become an approval), never mutates a
 * session binding and never writes the Pod, SQLite, the file system or a cache.
 *
 * The returned items live only in this call's memory and are dropped when the
 * read fails or is interrupted.
 */
export async function readAcpSessionHistory(
  input: ReadAcpSessionHistoryInput,
): Promise<AcpSessionHistoryReadResult> {
  const { policy, supervisor, sessionId, signal } = input;
  if (signal.aborted) return unavailable('history read was cancelled');

  const handshake = acpHandshakeBudget(input.timeoutMs);
  let launched;
  try {
    launched = await supervisor.launch(policy);
  } catch {
    return unavailable('the supervised ACP client could not be launched');
  }
  if (launched.status === 'blocked') {
    return unavailable(`supervised ACP launch was blocked (${launched.code})`);
  }

  const runner = new AcpRunner();
  // The reducer is created before the load request is written so no replayed
  // notification can race it, and is attached only for the duration of the
  // load. No `request` handler is registered anywhere in this function.
  const replay = new AcpSessionHistoryReplay(sessionId, { limits: input.limits });
  try {
    try {
      runner.attachSupervised(launched, {});
    } catch {
      await launched.terminate('SIGKILL');
      return unavailable('supervised ACP transport could not be attached');
    }

    const initialize = await initializeAcpSession(runner, handshake, signal);
    if (signal.aborted) {
      replay.fail();
      return unavailable('history read was cancelled');
    }
    const restore = acpSessionRestoreCapabilities(initialize.agentCapabilities);
    if (!restore.includes('acp.session_load')) {
      // `session/resume` continues a session without replaying it. That is a
      // capability gap, not a deleted session, and the two must stay distinct.
      return restore.includes('acp.session_resume')
        ? unsupported('the agent resumes sessions without a replayed history')
        : unsupported('the agent did not negotiate session/load');
    }

    const onNotification = (method: string, params: unknown): void => replay.accept(method, params);
    runner.on('notification', onNotification);
    try {
      // No MCP servers: a history read must not start tools or side effects.
      const loaded = await acpHandshakeRequest<object>(runner, 'session/load', {
        cwd: policy.workdir, mcpServers: [], sessionId,
      }, signal, handshake);
      if (!loaded || typeof loaded !== 'object' || Array.isArray(loaded)) {
        replay.fail();
        return unavailable('the agent returned an invalid session/load result');
      }
      if (signal.aborted) {
        replay.fail();
        return unavailable('history read was cancelled');
      }
      replay.complete();
    } finally {
      runner.off('notification', onNotification);
    }

    const snapshot = replay.snapshot();
    if (snapshot.status !== 'complete' && snapshot.status !== 'truncated') {
      return unavailable('the native session history was not replayed');
    }
    return Object.freeze({
      status: snapshot.status,
      items: snapshot.items,
    });
  } catch (error) {
    replay.fail();
    if (error instanceof AcpHandshakeAbortedError) return unavailable('history read was cancelled');
    return unavailable('the native session history could not be read');
  } finally {
    // Reclaim the whole process group, including replay tool subprocesses; a
    // history read never leaves a client behind.
    await runner.shutdown(SHUTDOWN_GRACE_MS).catch(() => undefined);
  }
}

function unsupported(reason: string): AcpSessionHistoryReadResult {
  return Object.freeze({ status: 'unsupported' as const, items: Object.freeze([]), reason });
}

function unavailable(reason: string): AcpSessionHistoryReadResult {
  return Object.freeze({ status: 'unavailable' as const, items: Object.freeze([]), reason });
}
