import { EventEmitter } from 'node:events';
import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { getLoggerFor } from 'global-logger-factory';
import { sanitizeRuntimeEnv } from '../../../runtime/safe-env';
import type { AgentProcessLaunch } from '../../runs/AgentProcessSupervisor';

type JsonRpcId = number | string;

type JsonRpcRequest = {
  jsonrpc: '2.0';
  id: JsonRpcId;
  method: string;
  params?: unknown;
};

type JsonRpcNotification = {
  jsonrpc: '2.0';
  method: string;
  params?: unknown;
};

type JsonRpcResponse = {
  jsonrpc: '2.0';
  id: JsonRpcId | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
};

type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

/** How the runner constructs the child environment. */
export type AcpEnvMode =
  /** Legacy default: host allowlist plus caller overrides plus FORCE_COLOR. */
  | 'merge-host-allowlist'
  /** Use exactly the supplied `env`; never read or merge the host environment. */
  | 'exact';

/** Client-side view of an agent -> client JSON-RPC request. */
export interface AcpClientRequest {
  id: JsonRpcId;
  method: string;
  params?: unknown;
  /** Idempotent. The optional callback runs only after the frame is written to stdin. */
  respond(result: unknown, onWritten?: () => void): void;
  /** Idempotent; a second call is ignored. */
  fail(code: number, message: string, data?: unknown): void;
}

export interface AcpRunnerOptions extends AcpTransportOptions {
  command: string;
  args: string[];
  cwd: string;
  env?: Record<string, string | undefined>;
  /**
   * Defaults to `merge-host-allowlist`, which preserves the historic behavior
   * for legacy callers. `exact` is opt-in for callers that already projected an
   * allowlisted environment and must not inherit anything else.
   */
  envMode?: AcpEnvMode;
  /**
   * Start the child as its own process group so shutdown can reap tool
   * subprocesses. Defaults to true on POSIX.
   */
  detachedProcessGroup?: boolean;
}

interface AcpTransportOptions {
  /**
   * Hard cap for captured stderr diagnostics. Chunks past the cap are dropped
   * and a single truncation marker is appended. Defaults to 64 KiB.
   */
  stderrLimitBytes?: number;
  /**
   * Hard cap for one newline-delimited stdout JSON-RPC frame. A frame that
   * exceeds it, including an unterminated one, aborts the transport. Defaults
   * to 1 MiB.
   */
  stdoutFrameLimitBytes?: number;
  /**
   * Hard cap for in-flight client requests waiting for an agent response.
   * Exceeding it aborts the transport. Defaults to 64.
   */
  maxPendingRequests?: number;
  /**
   * Hard cap for bytes queued on the child's stdin. Exceeding it aborts the
   * transport instead of letting a slow consumer grow host memory. Defaults to
   * 1 MiB.
   */
  maxOutgoingBufferedBytes?: number;
}

const DEFAULT_STDERR_LIMIT_BYTES = 64 * 1024;
const DEFAULT_STDOUT_FRAME_LIMIT_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_PENDING_REQUESTS = 64;
const DEFAULT_MAX_OUTGOING_BUFFERED_BYTES = 4 * 1024 * 1024;
const KILL_WAIT_MS = 1_000;
const GROUP_POLL_MS = 20;
const GROUP_WATCH_MS = 500;
const NEWLINE = 0x0a;
const NON_PROTOCOL_STDOUT_MARKER = '[acp stdout omitted: non-protocol output]\n';
/** ACP v1 auth_required. */
const ACP_AUTHENTICATION_REQUIRED_CODE = -32000;

/**
 * The supervised executor answered the exact ACP v1 `auth_required` code.
 *
 * Only the fixed, code-derived message is carried; the vendor message and data
 * are discarded. Callers use the class instead of parsing message text.
 */
export class AcpAuthenticationRequiredError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'AcpAuthenticationRequiredError';
  }
}

/** Keep only explicitly supplied string values; never fill gaps from host env. */
function exactEnv(source: Record<string, string | undefined>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === 'string') {
      env[key] = value;
    }
  }
  return env;
}

/**
 * ACP runner over stdio using JSON-RPC 2.0 + NDJSON transport.
 *
 * Spec: https://agentclientprotocol.com/overview
 *
 * The runner owns only transport and process lifetime. Turn semantics
 * (`session/prompt`, `session/cancel`, permission responses) live in
 * `AcpAgentRuntime`, which is where the official ACP result is interpreted.
 *
 * Every unbounded path in the transport is bounded here:
 * - stdout is split on newlines with a per-frame byte cap, so an unterminated
 *   frame cannot grow memory without limit;
 * - non-protocol stdout is omitted and only a fixed marker is reported, never
 *   the raw line;
 * - stdin writes are admitted only while their queued bytes stay under a cap;
 * - in-flight client requests are capped.
 *
 * A bound violation emits `transportError` with a fixed, non-secret message and
 * SIGKILLs the process group. The owning runtime turns that into one turn error
 * and still reaps the group through {@link shutdown}.
 */
export class AcpRunner extends EventEmitter {
  private readonly logger = getLoggerFor(this);
  private proc?: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private pending = new Map<JsonRpcId, {
    resolve: (value: unknown) => void;
    reject: (err: Error) => void;
  }>();
  private detachedProcessGroup = process.platform !== 'win32';
  /**
   * Kept after the group leader exits: tool subprocesses may still be alive in
   * the same group and shutdown must still reap them.
   */
  private processGroupId?: number;
  private stderrLimitBytes = DEFAULT_STDERR_LIMIT_BYTES;
  private stderrBytes = 0;
  private stderrTruncated = false;
  private stderrFinalized = false;
  private stderrBuffer = '';
  private stdoutFrameLimitBytes = DEFAULT_STDOUT_FRAME_LIMIT_BYTES;
  private maxPendingRequests = DEFAULT_MAX_PENDING_REQUESTS;
  private maxOutgoingBufferedBytes = DEFAULT_MAX_OUTGOING_BUFFERED_BYTES;
  private stdoutChunks: Buffer[] = [];
  private stdoutBytes = 0;
  private nonProtocolStdoutSeen = false;
  private transportFailureMessage?: string;
  private stopping = false;
  private supervised = false;
  private groupWatchTimer?: NodeJS.Timeout;

  start(options: AcpRunnerOptions): void {
    if (this.proc) {
      throw new Error('ACP runner already started');
    }
    if (typeof options.command !== 'string' || options.command.length === 0 || !Array.isArray(options.args)) {
      throw new Error('ACP runner requires an explicit command and argv array');
    }

    const envMode = options.envMode ?? 'merge-host-allowlist';
    if (envMode !== 'merge-host-allowlist' && envMode !== 'exact') {
      throw new Error(`Unsupported ACP envMode: ${String(envMode)}`);
    }

    const env = envMode === 'exact'
      ? exactEnv(options.env ?? {})
      : {
        ...sanitizeRuntimeEnv(process.env),
        ...(options.env ?? {}),
        FORCE_COLOR: process.env.FORCE_COLOR ?? '0',
      };
    const detached = options.detachedProcessGroup ?? (process.platform !== 'win32');
    const proc = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: env as Record<string, string | undefined>,
      stdio: 'pipe',
      detached,
    });
    this.connectChild(proc, options, detached);
  }

  attachSupervised(launch: AgentProcessLaunch, options: AcpTransportOptions): void {
    if (this.proc) {
      throw new Error('ACP runner already started');
    }
    const child = launch.child;
    if (!this.hasProtocolPipes(child) || child.exitCode !== null || child.signalCode !== null) {
      throw new Error('Supervised ACP process closed before transport attachment');
    }
    this.connectChild(child, options, true, true);
  }

  private hasProtocolPipes(child: ChildProcess): child is ChildProcessWithoutNullStreams {
    return child.stdin !== null && child.stdout !== null && child.stderr !== null;
  }

  private connectChild(
    proc: ChildProcessWithoutNullStreams,
    options: AcpTransportOptions,
    detached: boolean,
    supervised = false,
  ): void {
    this.supervised = supervised;
    this.detachedProcessGroup = detached;
    this.processGroupId = undefined;
    this.stderrLimitBytes = Math.max(0, options.stderrLimitBytes ?? DEFAULT_STDERR_LIMIT_BYTES);
    this.stderrBytes = 0;
    this.stderrTruncated = false;
    this.stderrFinalized = false;
    this.stderrBuffer = '';
    this.stdoutFrameLimitBytes = Math.max(1, options.stdoutFrameLimitBytes ?? DEFAULT_STDOUT_FRAME_LIMIT_BYTES);
    this.maxPendingRequests = Math.max(1, options.maxPendingRequests ?? DEFAULT_MAX_PENDING_REQUESTS);
    this.maxOutgoingBufferedBytes = Math.max(
      1,
      options.maxOutgoingBufferedBytes ?? DEFAULT_MAX_OUTGOING_BUFFERED_BYTES,
    );
    this.stdoutChunks = [];
    this.stdoutBytes = 0;
    this.nonProtocolStdoutSeen = false;
    this.transportFailureMessage = undefined;
    this.stopping = false;
    this.stopGroupWatch();

    this.proc = proc;
    this.processGroupId = this.detachedProcessGroup && proc.pid ? proc.pid : undefined;

    // If spawning fails (e.g. ENOENT), surface as an 'error' event.
    // Avoid throwing, since consumers may set listeners after constructing.
    proc.once('error', (err) => {
      this.logger.error(`ACP spawn error: ${err}`);
      this.rejectPending(new Error(`ACP process error before response: ${String(err)}`));
      if (this.listenerCount('error') > 0) {
        this.emit('error', err);
      }
      this.processGroupId = undefined;
      this.finalizeStderr();
      if (this.proc === proc) {
        this.proc = undefined;
      }
    });

    // A write after the child exits must not crash the host process.
    proc.stdin.on('error', (err) => {
      this.logger.debug(`ACP stdin error: ${String(err)}`);
    });

    proc.stdout.on('data', (chunk: Buffer | string) => {
      this.onStdoutData(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    });

    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (data: string) => {
      this.onStderrData(data);
    });

    let pipeDrainTimer: NodeJS.Timeout | undefined;
    proc.once('exit', (code, signal) => {
      this.logger.debug(`ACP process exited: code=${code}, signal=${signal}`);
      if (this.proc !== proc) return;
      // A tool subprocess may have inherited the pipes. Allow buffered
      // responses to drain, with a deadline in case those pipes stay open.
      this.watchProcessGroupDrain();
      pipeDrainTimer = setTimeout(() => {
        if (this.proc !== proc) return;
        this.signalProcess('SIGKILL');
        proc.stdout.destroy();
        proc.stderr.destroy();
      }, KILL_WAIT_MS);
      pipeDrainTimer.unref();
    });
    proc.once('close', (code, signal) => {
      clearTimeout(pipeDrainTimer);
      if (this.proc !== proc) return;
      this.flushStdoutBuffer();
      this.rejectPending(new Error(this.transportFailureMessage ?? 'ACP process exited before response'));
      this.finalizeStderr();
      this.proc = undefined;
      this.emit('exit', code ?? null, signal ?? undefined);
    });
  }

  /**
   * Best-effort signal without waiting. Prefer {@link shutdown} for reaping.
   */
  stop(signal: 'SIGINT' | 'SIGTERM' = 'SIGINT'): void {
    this.signalProcess(signal);
  }

  /**
   * Terminate the process group and wait for it to be reaped. Escalates to
   * SIGKILL after `graceMs`, then waits a bounded additional window.
   *
   * The group id is retained after the leader exits, so a detached group whose
   * tool subprocesses outlive the root process is still reaped.
   */
  async shutdown(graceMs = KILL_WAIT_MS): Promise<void> {
    if (!this.proc && !this.isProcessGroupAlive()) {
      this.processGroupId = undefined;
      this.stopGroupWatch();
      return;
    }
    if (!this.stopping) {
      this.stopping = true;
      try {
        this.proc?.stdin.end();
      } catch {
        // stdin may already be closed.
      }
      this.signalProcess('SIGTERM');
    }

    const settled = await this.waitForSettled(Math.max(0, graceMs));
    if (!settled) {
      this.signalProcess('SIGKILL');
      await this.waitForSettled(KILL_WAIT_MS);
    }
    this.proc?.stdout.destroy();
    this.proc?.stderr.destroy();
    if (!this.isProcessGroupAlive()) {
      this.processGroupId = undefined;
    }
    this.stopGroupWatch();
  }

  /**
   * Immediately kill the process group (used when a cancelled turn ignores
   * `session/cancel` past its grace window). The retained group id covers a
   * leader that already exited while its tool subprocesses live on.
   */
  forceKill(): void {
    this.stopping = true;
    this.signalProcess('SIGKILL');
  }

  isRunning(): boolean {
    return this.proc?.exitCode === null && this.proc.signalCode === null && !this.transportFailureMessage;
  }

  /**
   * Fixed, non-secret reason the transport aborted, if it did. Callers use it
   * to report a transport interruption instead of a generic exit.
   */
  transportFailure(): string | undefined {
    return this.transportFailureMessage;
  }

  async request<T = unknown>(method: string, params?: unknown): Promise<T> {
    if (!this.proc) {
      throw new Error('ACP runner is not started');
    }
    if (this.transportFailureMessage) {
      throw new Error(this.transportFailureMessage);
    }
    if (this.stopping) {
      throw new Error('ACP runner is not started');
    }
    if (this.pending.size >= this.maxPendingRequests) {
      const message = `ACP pending request limit (${this.maxPendingRequests}) exceeded; transport aborted`;
      this.failTransport(message);
      throw new Error(message);
    }

    const id = this.nextId++;
    const req: JsonRpcRequest = { jsonrpc: '2.0', id, method, params };
    const payload = `${JSON.stringify(req)}\n`;

    const p = new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
      });
    });

    try {
      this.writeFrame(payload, 'request');
    } catch (error) {
      this.pending.delete(id);
      // writeFrame may abort the transport, which rejects every pending entry
      // including `p`; keep that rejection handled because it is not returned.
      void p.catch(() => undefined);
      throw error;
    }
    return p;
  }

  notify(method: string, params?: unknown): void {
    if (!this.proc || this.stopping) {
      throw new Error('ACP runner is not started');
    }
    const n: JsonRpcNotification = { jsonrpc: '2.0', method, params };
    try {
      this.writeFrame(`${JSON.stringify(n)}\n`, 'notification');
    } catch (error) {
      this.logger.debug(`ACP notification write failed for ${method}: ${String(error)}`);
    }
  }

  private async handleMessage(msg: JsonRpcMessage): Promise<void> {
    if (
      typeof msg === 'object' &&
      msg !== null &&
      'id' in msg &&
      (typeof msg.id === 'number' || typeof msg.id === 'string') &&
      ('result' in msg || 'error' in msg)
    ) {
      const pending = this.pending.get(msg.id);
      if (!pending) {
        return;
      }
      this.pending.delete(msg.id);
      if (msg.error) {
        if (this.supervised) {
          const { code } = msg.error;
          const codeLabel = Number.isSafeInteger(code) ? ` (code=${code})` : '';
          // The upstream message and data can contain private account or request details.
          if (code === ACP_AUTHENTICATION_REQUIRED_CODE) {
            pending.reject(new AcpAuthenticationRequiredError(`ACP request failed${codeLabel}`
              + '. The executor requires sign-in. Use the official client on the execution device before starting another run.'));
            return;
          }
          const err = new Error(`ACP request failed${codeLabel}`);
          if (Number.isSafeInteger(code)) {
            (err as Error & { code?: number }).code = code;
          }
          pending.reject(err);
          return;
        }
        const detail =
          msg.error.data && typeof msg.error.data === 'object' && 'details' in msg.error.data
            ? ` details=${String((msg.error.data as Record<string, unknown>).details)}`
            : '';
        const err = new Error(`${msg.error.message} (code=${msg.error.code})${detail}`);
        // Preserve error.code and error.data for callers that want structured failure handling.
        if (Number.isSafeInteger(msg.error.code)) {
          (err as Error & { code?: number }).code = msg.error.code;
        }
        (err as Error & { data?: unknown }).data = msg.error.data;
        pending.reject(err);
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    if ('method' in msg && typeof msg.method === 'string') {
      // Agent -> client request (has an id).
      if ('id' in msg && (typeof msg.id === 'number' || typeof msg.id === 'string')) {
        const id = msg.id;
        let settled = false;
        const request: AcpClientRequest = {
          id,
          method: msg.method,
          params: (msg as { params?: unknown }).params,
          respond: (result: unknown, onWritten?: () => void): void => {
            if (settled) return;
            settled = true;
            this.writeResponse({ jsonrpc: '2.0', id, result }, onWritten);
          },
          fail: (code: number, message: string, data?: unknown): void => {
            if (settled) return;
            settled = true;
            this.writeResponse({ jsonrpc: '2.0', id, error: { code, message, data } });
          },
        };

        if (this.listenerCount('request') > 0) {
          this.emit('request', request);
        } else {
          request.fail(-32601, `Method not found: ${msg.method}`);
        }
        return;
      }

      this.emit('notification', msg.method, (msg as { params?: unknown }).params);
      return;
    }
  }

  /**
   * Split stdout into newline-delimited frames without letting one frame grow
   * without bound. A frame that exceeds the cap aborts the transport, even if
   * no newline ever arrives.
   */
  private onStdoutData(chunk: Buffer): void {
    if (this.transportFailureMessage || this.stopping) {
      return;
    }

    let start = 0;
    while (start < chunk.length) {
      if (this.transportFailureMessage || this.stopping) {
        return;
      }
      const newline = chunk.indexOf(NEWLINE, start);
      if (newline === -1) {
        this.appendStdout(chunk.subarray(start));
        return;
      }
      this.appendStdout(chunk.subarray(start, newline));
      if (this.transportFailureMessage || this.stopping) {
        return;
      }
      this.consumeStdoutFrame();
      start = newline + 1;
    }
  }

  private appendStdout(piece: Buffer): void {
    if (piece.length === 0) {
      return;
    }
    if (this.stdoutBytes + piece.length > this.stdoutFrameLimitBytes) {
      this.resetStdoutBuffer();
      this.failTransport(
        `ACP stdout frame exceeded ${this.stdoutFrameLimitBytes} bytes; transport aborted`,
      );
      return;
    }
    this.stdoutChunks.push(Buffer.from(piece));
    this.stdoutBytes += piece.length;
  }

  private consumeStdoutFrame(): void {
    const frame = this.takeStdoutBuffer();
    this.handleStdoutFrame(frame.toString('utf8'));
  }

  private flushStdoutBuffer(): void {
    if (this.stdoutBytes === 0) {
      return;
    }
    const frame = this.takeStdoutBuffer();
    this.handleStdoutFrame(frame.toString('utf8'));
  }

  private takeStdoutBuffer(): Buffer {
    const frame = this.stdoutChunks.length === 1
      ? this.stdoutChunks[0]
      : Buffer.concat(this.stdoutChunks, this.stdoutBytes);
    this.resetStdoutBuffer();
    return frame;
  }

  private resetStdoutBuffer(): void {
    this.stdoutChunks = [];
    this.stdoutBytes = 0;
  }

  private handleStdoutFrame(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }

    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(trimmed) as JsonRpcMessage;
    } catch {
      this.noteNonProtocolStdout();
      return;
    }
    if (typeof msg !== 'object' || msg === null || Array.isArray(msg)) {
      this.noteNonProtocolStdout();
      return;
    }
    void this.handleMessage(msg);
  }

  /**
   * stdout is protocol-only. A non-protocol line is omitted entirely; only one
   * fixed marker enters the bounded diagnostic channel. Never emit the raw
   * line, which may contain credentials or arbitrary agent logs.
   */
  private noteNonProtocolStdout(): void {
    if (this.nonProtocolStdoutSeen) {
      return;
    }
    this.nonProtocolStdoutSeen = true;
    // Route the fixed marker through the same bounded diagnostic budget; the
    // agent's raw line is never retained or emitted.
    this.emitDiagnosticLine(NON_PROTOCOL_STDOUT_MARKER);
  }

  /**
   * Admit one outgoing JSON-RPC frame. Writes stay in call order because they
   * are handed to the same stdin stream synchronously. The queued-byte check
   * is what turns a slow/full pipe into a bounded failure rather than growing
   * the host's write buffer indefinitely.
   */
  private writeFrame(payload: string, kind: 'request' | 'notification' | 'response', onWritten?: () => void): void {
    const proc = this.proc;
    if (!proc || this.stopping) {
      throw new Error('ACP runner is not started');
    }
    if (this.transportFailureMessage) {
      throw new Error(this.transportFailureMessage);
    }

    const bytes = Buffer.byteLength(payload, 'utf8');
    if (bytes > this.maxOutgoingBufferedBytes) {
      const message =
        `ACP ${kind} frame exceeded ${this.maxOutgoingBufferedBytes} bytes; transport aborted`;
      this.failTransport(message);
      throw new Error(message);
    }
    const queued = proc.stdin.writableLength;
    if (queued + bytes > this.maxOutgoingBufferedBytes) {
      const message =
        `ACP stdin write buffer exceeded ${this.maxOutgoingBufferedBytes} bytes; transport aborted`;
      this.failTransport(message);
      throw new Error(message);
    }
    proc.stdin.write(payload, onWritten ? error => {
      if (!error) onWritten();
    } : undefined);
  }

  private writeResponse(res: JsonRpcResponse, onWritten?: () => void): void {
    if (!this.proc || this.transportFailureMessage || this.stopping) {
      return;
    }
    try {
      this.writeFrame(`${JSON.stringify(res)}\n`, 'response', onWritten);
    } catch (error) {
      this.logger.debug(`ACP response write failed: ${String(error)}`);
    }
  }

  /**
   * Abort the transport on a bound violation. The message is fixed and safe to
   * expose as a turn diagnostic; it never includes frame bytes.
   */
  private failTransport(message: string): void {
    if (this.transportFailureMessage) {
      return;
    }
    this.transportFailureMessage = message;
    this.resetStdoutBuffer();
    this.logger.warn(message);
    this.proc?.stdout.pause();
    this.rejectPending(new Error(message));
    this.emit('transportError', message);
    this.stopping = true;
    this.signalProcess('SIGKILL');
  }

  private signalProcess(signal: NodeJS.Signals): void {
    const proc = this.proc;
    const groupId = this.detachedProcessGroup ? this.processGroupId : undefined;
    if (groupId) {
      try {
        // Negative pid targets the whole process group started by spawn().
        // The id is retained after the leader exits, so surviving tool
        // subprocesses in the same group are still signalled.
        process.kill(-groupId, signal);
        return;
      } catch (error) {
        // ESRCH means the group is already gone; do not fall through to
        // signalling a possibly recycled pid.
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
          return;
        }
      }
    }
    if (!proc) {
      return;
    }
    try {
      proc.kill(signal);
    } catch {
      // Already gone.
    }
  }

  /**
   * Drop the retained group id as soon as the group has no members, keeping the
   * window in which a recycled pgid could be signalled as small as possible.
   */
  private watchProcessGroupDrain(): void {
    this.stopGroupWatch();
    if (!this.processGroupId || !this.isProcessGroupAlive()) {
      this.processGroupId = undefined;
      return;
    }
    const timer = setInterval(() => {
      if (!this.isProcessGroupAlive()) {
        this.processGroupId = undefined;
        this.stopGroupWatch();
      }
    }, GROUP_WATCH_MS);
    timer.unref?.();
    this.groupWatchTimer = timer;
  }

  private stopGroupWatch(): void {
    if (this.groupWatchTimer) {
      clearInterval(this.groupWatchTimer);
      this.groupWatchTimer = undefined;
    }
  }

  private isProcessGroupAlive(): boolean {
    const groupId = this.detachedProcessGroup ? this.processGroupId : undefined;
    if (!groupId) {
      return false;
    }
    try {
      process.kill(-groupId, 0);
      return true;
    } catch (error) {
      // EPERM means the group exists but is not ours to signal; never treat
      // that as reaped.
      return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
  }

  /**
   * Wait, bounded, until the root process has exited and its process group has
   * no live members. Polling the group is required because the root may exit
   * while its tool subprocesses remain alive.
   */
  private async waitForSettled(ms: number): Promise<boolean> {
    const deadline = Date.now() + Math.max(0, ms);
    while (true) {
      if (!this.proc && !this.isProcessGroupAlive()) {
        return true;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(GROUP_POLL_MS, remaining)));
    }
  }

  private onStderrData(data: string): void {
    if (this.stderrFinalized || this.stderrTruncated) {
      return;
    }
    this.stderrBuffer += data;

    let newline = this.stderrBuffer.indexOf('\n');
    while (newline !== -1) {
      const line = this.stderrBuffer.slice(0, newline + 1);
      this.stderrBuffer = this.stderrBuffer.slice(newline + 1);
      this.emitDiagnosticLine(line);
      if (this.stderrTruncated) {
        this.stderrBuffer = '';
        return;
      }
      newline = this.stderrBuffer.indexOf('\n');
    }

    // A line that never terminates can never be emitted whole once it exceeds
    // the remaining budget, so drop it instead of printing a partial secret.
    if (Buffer.byteLength(this.stderrBuffer, 'utf8') > this.stderrLimitBytes - this.stderrBytes) {
      this.stderrBuffer = '';
      this.emitTruncationOnce();
    }
  }

  /**
   * Emit diagnostics line-by-line after redaction. A line is only emitted whole
   * so credential patterns split across `data` chunks cannot leak.
   */
  private emitDiagnosticLine(line: string): void {
    const bytes = Buffer.byteLength(line, 'utf8');
    if (this.stderrBytes + bytes > this.stderrLimitBytes) {
      this.emitTruncationOnce();
      return;
    }
    this.stderrBytes += bytes;
    this.emit('stderr', redactAcpDiagnostic(line));
  }

  private finalizeStderr(): void {
    if (this.stderrFinalized) {
      return;
    }
    this.stderrFinalized = true;
    if (this.stderrTruncated) {
      this.stderrBuffer = '';
      return;
    }
    const pending = this.stderrBuffer;
    this.stderrBuffer = '';
    if (!pending) {
      return;
    }
    if (this.stderrBytes + Buffer.byteLength(pending, 'utf8') > this.stderrLimitBytes) {
      this.emitTruncationOnce();
      return;
    }
    this.stderrBytes += Buffer.byteLength(pending, 'utf8');
    this.emit('stderr', redactAcpDiagnostic(pending));
  }

  private rejectPending(error: Error): void {
    for (const [ id, pending ] of this.pending.entries()) {
      pending.reject(new Error(`${error.message} (id=${String(id)})`));
    }
    this.pending.clear();
  }

  private emitTruncationOnce(): void {
    if (this.stderrTruncated) {
      return;
    }
    this.stderrTruncated = true;
    this.emit('stderr', `\n[acp stderr truncated at ${this.stderrLimitBytes} bytes]\n`);
  }
}

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [ /sk-[A-Za-z0-9_-]{8,}/g, 'sk-[redacted]' ],
  [ /(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[redacted]' ],
  [ /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|secret)\s*[=:]\s*)[^\s"']+/gi, '$1[redacted]' ],
];

/** Redact credential-looking fragments from bounded stderr diagnostics. */
export function redactAcpDiagnostic(text: string): string {
  let redacted = text;
  for (const [ pattern, replacement ] of SECRET_PATTERNS) {
    redacted = redacted.replace(pattern, replacement);
  }
  return redacted;
}
