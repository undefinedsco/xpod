import type { GatewayEvent } from './types';

/**
 * Which window a streaming request is currently waiting on. The first window covers the request
 * and response headers; the second covers the gap until the first genuine business event; every
 * later window is renewed only by further business progress.
 */
export type StreamLivenessPhase = 'response' | 'event' | 'activity';

/**
 * A productive inference stream may run far longer than any single request deadline, but every
 * phase still has a bound. This is the same 60 s window the Cloud client already uses for its
 * inference liveness guard: it comfortably covers reasoning gaps and slow tool arguments while
 * remaining finite.
 */
export const DEFAULT_INFERENCE_IDLE_MS = 60_000;

/**
 * Bounded budgets for each phase. A single number applies the same window to every phase; the
 * object form lets a caller keep the pre-header transport budget separate from the inference
 * activity budget.
 */
export interface StreamLivenessWindows {
  responseMs: number;
  eventMs: number;
  activityMs: number;
}

/**
 * Streaming liveness is an inactivity guard, not a total-duration cap. A single long-running SSE
 * response is legitimate as long as the upstream keeps producing parsed business output. The
 * configured window is the maximum time spent waiting for headers, the first business event, or
 * the next business event. Comments, keepalive frames, empty frames and protocol-start frames do
 * not renew it: callers decide which events count as progress.
 *
 * Aborting this signal is what stops the upstream body read: the fetch is bound to this signal,
 * so a stalled reader rejects even after the response headers have already arrived.
 *
 * The caller signal is forwarded with its own reason and takes precedence over a timeout, so a
 * user cancellation is never reported as an upstream stall.
 */
export class StreamLiveness {
  private readonly controller = new AbortController();
  private readonly onCallerAbort: () => void;
  private readonly windows: StreamLivenessWindows;
  private timer?: ReturnType<typeof setTimeout>;
  private disposed = false;
  private currentPhase: StreamLivenessPhase = 'response';
  private expiredPhase?: StreamLivenessPhase;
  private timedOut = false;

  public constructor(
    windows: number | StreamLivenessWindows,
    private readonly callerSignal?: AbortSignal,
  ) {
    this.windows = typeof windows === 'number'
      ? { responseMs: windows, eventMs: windows, activityMs: windows }
      : windows;
    this.onCallerAbort = () => this.abortWith(callerAbortReason(this.callerSignal));
    if (callerSignal?.aborted) {
      this.abortWith(callerAbortReason(callerSignal));
      return;
    }
    callerSignal?.addEventListener('abort', this.onCallerAbort, { once: true });
    this.arm('response');
  }

  public get signal(): AbortSignal {
    return this.controller.signal;
  }

  public get expired(): boolean {
    return this.timedOut;
  }

  /** The phase currently being waited on, even after expiry. */
  public get phase(): StreamLivenessPhase {
    return this.expiredPhase ?? this.currentPhase;
  }

  /** The phase whose window expired, or undefined when no timeout has fired. */
  public get timedOutPhase(): StreamLivenessPhase | undefined {
    return this.expiredPhase;
  }

  /** Headers arrived; give the first business event its own configured window. */
  public responseReceived(): void {
    this.arm('event');
  }

  /** A parsed gateway event carried genuine model output. */
  public progress(): void {
    this.arm('activity');
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.callerSignal?.removeEventListener('abort', this.onCallerAbort);
  }

  private arm(phase: StreamLivenessPhase): void {
    this.currentPhase = phase;
    if (this.disposed || this.timedOut || this.controller.signal.aborted) {
      return;
    }
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.timedOut = true;
      this.expiredPhase = phase;
      this.controller.abort(streamTimeoutSignal(phase));
    }, this.windowFor(phase));
    (this.timer as { unref?: () => void }).unref?.();
  }

  private windowFor(phase: StreamLivenessPhase): number {
    switch (phase) {
      case 'response':
        return this.windows.responseMs;
      case 'event':
        return this.windows.eventMs;
      case 'activity':
        return this.windows.activityMs;
    }
  }

  private abortWith(reason: unknown): void {
    if (this.disposed || this.controller.signal.aborted) {
      return;
    }
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.controller.abort(reason);
  }
}

export class StreamTimeoutSignal extends Error {
  public constructor(public readonly phase: StreamLivenessPhase) {
    super(`Cloud stream timed out during ${phase}`);
    this.name = 'TimeoutError';
  }
}

export function streamTimeoutSignal(phase: StreamLivenessPhase): StreamTimeoutSignal {
  return new StreamTimeoutSignal(phase);
}

export function callerAbortReason(signal: AbortSignal | undefined): unknown {
  if (signal?.reason !== undefined) {
    return signal.reason;
  }
  return new DOMException('The operation was aborted', 'AbortError');
}

/** Only parsed model output means the upstream is making progress; protocol furniture must not. */
export function isBusinessProgress(event: GatewayEvent): boolean {
  switch (event.type) {
    case 'text.delta':
    case 'reasoning.delta':
    case 'reasoning.signature':
    case 'tool.started':
    case 'tool.arguments.delta':
    case 'tool.completed':
      return true;
    default:
      // `response.started` announces the envelope; `usage` and `response.completed` are
      // terminal metadata. None of them prove that an answer is still being produced.
      return false;
  }
}

/**
 * Renew the liveness window on real business output only, and dispose it at the terminal event so
 * no timer can fire after the caller has the normal stop. Comments, keepalives, empty chunks and
 * `response.started` never renew it. Shared by the Cloud client and direct Pi inference so both
 * streaming paths keep one definition of "progress".
 */
export async function* streamWithLiveness(
  events: AsyncIterable<GatewayEvent>,
  liveness: StreamLiveness,
): AsyncIterable<GatewayEvent> {
  for await (const event of events) {
    if (event.type === 'response.completed') {
      // Completion is terminal: the answer is done even if the transport keeps the connection
      // open. Drop the guard before yielding so no timer can fire after the caller has the final
      // event, then stop consuming so the upstream is closed.
      liveness.dispose();
      yield event;
      return;
    }
    if (isBusinessProgress(event)) {
      liveness.progress();
    }
    yield event;
  }
}
