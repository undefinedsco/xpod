import type { AcpRunner } from './AcpRunner';

/** The only ACP protocol version this deployment negotiates. */
export const ACP_PROTOCOL_VERSION = 1;

export function acpHandshakeBudget(timeoutMs = 30_000): AcpHandshakeBudget {
  const budgetMs = Math.max(1, timeoutMs);
  return { budgetMs, deadline: Date.now() + budgetMs };
}

/** Result shape of the ACP `initialize` handshake. */
export interface AcpInitializeResult {
  agentCapabilities?: unknown;
  protocolVersion?: number;
  serverCapabilities?: Record<string, unknown>;
}

/**
 * One total request budget, shared by every handshake step that belongs to the
 * same startup or read.
 *
 * A caller that issues `initialize` followed by `session/load` must not grant a
 * fresh timeout to each request: an unresponsive agent could otherwise keep the
 * caller waiting for a multiple of the budget.
 */
export interface AcpHandshakeBudget {
  /** Absolute `Date.now()` deadline. */
  deadline: number;
  /** Original budget, used only for the fixed diagnostic. */
  budgetMs: number;
}

export class AcpHandshakeAbortedError extends Error {
  public constructor() {
    super('ACP handshake cancelled by caller');
    this.name = 'AcpHandshakeAbortedError';
  }
}

/**
 * Bound one client request with the shared handshake budget and caller abort.
 *
 * An aborted or timed-out request leaves the child mid-protocol, so it cannot be
 * reused; the runner's process group is killed immediately. The owning turn or
 * read still reaps the group in its own `finally`.
 */
export async function acpHandshakeRequest<T>(
  runner: AcpRunner,
  method: string,
  params: unknown,
  signal: AbortSignal | undefined,
  handshake: AcpHandshakeBudget,
): Promise<T> {
  if (signal?.aborted) {
    throw new AcpHandshakeAbortedError();
  }
  const timeoutMs = Math.max(1, handshake.deadline - Date.now());
  let timer: NodeJS.Timeout | undefined;
  let abortListener: (() => void) | undefined;

  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`ACP ${method} did not complete within the ${handshake.budgetMs}ms handshake budget`));
    }, timeoutMs);
    if (signal) {
      abortListener = (): void => reject(new AcpHandshakeAbortedError());
      signal.addEventListener('abort', abortListener, { once: true });
    }
  });

  const requestPromise = runner.request<T>(method, params);
  // The losing side of the race may reject after we already decided; keep it
  // handled so a timeout/abort never becomes an unhandled rejection.
  void requestPromise.catch(() => undefined);

  try {
    return await Promise.race([ requestPromise, guard ]);
  } catch (error) {
    if (error instanceof AcpHandshakeAbortedError || /did not complete within/.test(String((error as Error)?.message))) {
      runner.forceKill();
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && abortListener) {
      signal.removeEventListener('abort', abortListener);
    }
    // The losing request promise must not become an unhandled rejection.
    void guard.catch(() => undefined);
  }
}

/**
 * `initialize` for both a live ACP turn and a display-only history read.
 *
 * The caller owns the budget so `initialize` and the following request share one
 * deadline. An unsupported protocol version fails before any session request is
 * written.
 */
export async function initializeAcpSession(
  runner: AcpRunner,
  handshake: AcpHandshakeBudget,
  signal?: AbortSignal,
): Promise<AcpInitializeResult> {
  const initialize = await acpHandshakeRequest<AcpInitializeResult>(runner, 'initialize', {
    protocolVersion: ACP_PROTOCOL_VERSION,
    clientCapabilities: {},
    clientInfo: { name: 'xpod', version: 'dev' },
  }, signal, handshake);
  if (!initialize || initialize.protocolVersion !== ACP_PROTOCOL_VERSION) {
    const version = initialize?.protocolVersion;
    throw new Error(
      `ACP initialize negotiated unsupported protocolVersion ${Number.isSafeInteger(version) ? version : 'invalid'}; `
        + `expected ${ACP_PROTOCOL_VERSION}`,
    );
  }
  return initialize;
}
