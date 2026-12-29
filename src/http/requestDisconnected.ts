import type { HttpRequest, HttpResponse } from '@solid/community-server';

export interface RequestDisconnectedGuard {
  disconnected: () => boolean;
  dispose: () => void;
}

function removeListener(target: unknown, event: string, listener: () => void): void {
  const emitter = target as {
    off?: (name: string, fn: () => void) => void;
    removeListener?: (name: string, fn: () => void) => void;
  } | undefined;
  if (typeof emitter?.off === 'function') {
    emitter.off(event, listener);
  } else if (typeof emitter?.removeListener === 'function') {
    emitter.removeListener(event, listener);
  }
}

/**
 * Reliable request disconnect guard for Node 24 and Bun, where `req.aborted`
 * stays `false` on aborted requests. Tracks `aborted`, `error`, and premature
 * response `close` (when `!res.writableFinished`), and detaches all listeners
 * on completion, disconnect, or explicit `dispose()`.
 */
export function createRequestDisconnectedGuard(
  request: HttpRequest,
  response: HttpResponse,
): RequestDisconnectedGuard {
  let closed = false;
  let detached = false;
  const req = request as Partial<HttpRequest>;
  const res = response as Partial<HttpResponse>;

  const isAlreadyDisconnected = (): boolean => closed
    || Boolean(req.aborted)
    || (Boolean(req.destroyed) && !req.complete)
    || (Boolean(res.destroyed) && !res.writableFinished)
    || (Boolean(res.closed) && !res.writableFinished)
    || (Boolean(res.socket?.destroyed) && !res.writableFinished);

  const dispose = (): void => {
    if (detached) {
      return;
    }
    detached = true;
    removeListener(req, 'aborted', onAbort);
    removeListener(req, 'error', onError);
    removeListener(res, 'close', onClose);
    removeListener(res, 'finish', onFinish);
  };

  const onAbort = (): void => {
    closed = true;
    dispose();
  };
  const onError = (): void => {
    closed = true;
    dispose();
  };
  const onClose = (): void => {
    if (!res.writableFinished) {
      closed = true;
    }
    dispose();
  };
  const onFinish = (): void => {
    dispose();
  };

  if (!isAlreadyDisconnected()) {
    if (typeof req.once === 'function') {
      req.once('aborted', onAbort);
      req.once('error', onError);
    }
    if (typeof res.once === 'function') {
      res.once('close', onClose);
      res.once('finish', onFinish);
    }
  } else {
    detached = true;
  }

  return {
    disconnected: isAlreadyDisconnected,
    dispose,
  };
}
