import { createHash } from 'node:crypto';
import type { StoreContext } from '../chatkit/store';
import { openRunRelay, type RunInvocation, type RunRelayOptions } from './RunRelay';

/** Model access for one native executor Run, through that Run's own relay. */
export interface RunModelAccess {
  /** OpenAI-compatible loopback base URL, ending in `/v1`. */
  readonly baseUrl: string;
  /** Only this relay accepts the token. It is not a Gateway or Pod credential. */
  readonly token: string;
  readonly model: string;
}

export interface OpenRunModelAccess extends RunModelAccess {
  close(): Promise<void>;
}

export interface RunModelAccessOptions extends Pick<RunRelayOptions, 'issue' | 'signal' | 'fetch'> {
  model: string;
  /** Stable per conversation, so provider-side session affinity and caching survive a continued Run. */
  sessionKey: string;
}

const MAX_REQUEST_BYTES = 64 * 1024 * 1024;
const ROUTES = new Set([ 'GET /v1/models', 'POST /v1/chat/completions' ]);

export async function openRunModelAccess(options: RunModelAccessOptions): Promise<OpenRunModelAccess> {
  const { model, sessionKey, issue, signal, fetch } = options;
  const relay = await openRunRelay({
    issue, signal, fetch,
    route: (method, url) => {
      const { pathname } = new URL(url, 'http://127.0.0.1');
      return ROUTES.has(`${method} ${pathname}`) ? pathname.slice('/v1'.length) : undefined;
    },
    refusal: 'Only model listing and chat completions are available to a Run',
    maxRequestBytes: MAX_REQUEST_BYTES,
    headers: { 'x-opencode-session': createHash('sha256').update(sessionKey).digest('hex') },
  });
  return { baseUrl: `${relay.origin}/v1`, token: relay.token, model, close: relay.close };
}

/**
 * Open a relay for one accepted Run. The Task's own model wins, then the
 * owner's default; a Run with neither has no model access and never starts.
 */
export function createRunModelAccessOpener(options: {
  loadTask(taskId: string, context: StoreContext): Promise<{ metadata?: Record<string, unknown> } | undefined>;
  issueInvocation(context: StoreContext): Promise<RunInvocation & { model?: string }>;
  gatewayUrl: string;
}) {
  return async (input: {
    runId: string; taskId?: string; threadId: string; signal: AbortSignal;
    resolveContext(signal: AbortSignal): Promise<StoreContext | undefined>;
  }): Promise<OpenRunModelAccess | undefined> => {
    const issue = async (signal: AbortSignal) => {
      const context = await input.resolveContext(signal);
      // Without an actor the issuer grants model access only, even to a SuperAgent's own process.
      return context && options.issueInvocation(context);
    };
    const context = await input.resolveContext(input.signal);
    if (!context) return undefined;
    const task = input.taskId ? await options.loadTask(input.taskId, context) : undefined;
    const selected = task?.metadata?.model;
    const model = typeof selected === 'string' && selected.trim() ? selected.trim() : (await issue(input.signal))?.model;
    if (!model) return undefined;
    return openRunModelAccess({
      model, sessionKey: input.threadId, signal: input.signal,
      issue: async (signal) => {
        const invocation = await issue(signal);
        return invocation && { apiKey: invocation.apiKey, baseUrl: options.gatewayUrl };
      },
    });
  };
}
