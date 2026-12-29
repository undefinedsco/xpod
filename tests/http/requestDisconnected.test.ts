import { EventEmitter } from 'node:events';
import type { HttpRequest, HttpResponse } from '@solid/community-server';
import { describe, expect, it } from 'vitest';
import { createRequestDisconnectedGuard } from '../../src/http/requestDisconnected';

function mockPair() {
  const req = Object.assign(new EventEmitter(), { aborted: false, destroyed: false, complete: false }) as unknown as HttpRequest & EventEmitter;
  const res = Object.assign(new EventEmitter(), {
    destroyed: false,
    closed: false,
    writableFinished: false,
    socket: { destroyed: false },
  }) as unknown as HttpResponse & EventEmitter;
  return { req, res };
}

function listenerCount(req: EventEmitter, res: EventEmitter): number {
  return req.listenerCount('aborted')
    + req.listenerCount('error')
    + res.listenerCount('close')
    + res.listenerCount('finish');
}

describe('createRequestDisconnectedGuard', () => {
  it('detects request aborted event even when req.aborted remains false and cleans up listeners', () => {
    const { req, res } = mockPair();
    const guard = createRequestDisconnectedGuard(req, res);
    expect(guard.disconnected()).toBe(false);
    expect(listenerCount(req, res)).toBe(4);

    req.emit('aborted');
    expect(guard.disconnected()).toBe(true);
    expect(listenerCount(req, res)).toBe(0);
  });

  it('detects request error event and cleans up listeners', () => {
    const { req, res } = mockPair();
    const guard = createRequestDisconnectedGuard(req, res);
    req.emit('error', new Error('ECONNRESET'));
    expect(guard.disconnected()).toBe(true);
    expect(listenerCount(req, res)).toBe(0);
  });

  it('detects premature response close when writableFinished is false and cleans up listeners', () => {
    const { req, res } = mockPair();
    const guard = createRequestDisconnectedGuard(req, res);
    res.emit('close');
    expect(guard.disconnected()).toBe(true);
    expect(listenerCount(req, res)).toBe(0);
  });

  it('does not treat normal finish + close as disconnected and cleans up listeners', () => {
    const { req, res } = mockPair();
    const guard = createRequestDisconnectedGuard(req, res);
    (res as unknown as { writableFinished: boolean }).writableFinished = true;
    res.emit('finish');
    expect(guard.disconnected()).toBe(false);
    expect(listenerCount(req, res)).toBe(0);

    (res as unknown as { closed: boolean }).closed = true;
    res.emit('close');
    expect(guard.disconnected()).toBe(false);
  });

  it('handles already-destroyed requests without attaching listeners and supports explicit dispose', () => {
    const already = mockPair();
    (already.req as unknown as { destroyed: boolean }).destroyed = true;
    const alreadyGuard = createRequestDisconnectedGuard(already.req, already.res);
    expect(alreadyGuard.disconnected()).toBe(true);
    expect(listenerCount(already.req, already.res)).toBe(0);

    const open = mockPair();
    const openGuard = createRequestDisconnectedGuard(open.req, open.res);
    expect(listenerCount(open.req, open.res)).toBe(4);
    openGuard.dispose();
    expect(openGuard.disconnected()).toBe(false);
    expect(listenerCount(open.req, open.res)).toBe(0);
  });

  it('does NOT treat a consumed healthy PATCH (req.complete=true, req.destroyed=true) as disconnected', () => {
    const { req, res } = mockPair();
    (req as unknown as { complete: boolean; destroyed: boolean }).complete = true;
    (req as unknown as { complete: boolean; destroyed: boolean }).destroyed = true;
    const guard = createRequestDisconnectedGuard(req, res);
    expect(guard.disconnected()).toBe(false);
    expect(listenerCount(req, res)).toBe(4);

    // If the response socket later breaks before writableFinished, disconnect is still caught.
    (res as unknown as { socket: { destroyed: boolean } }).socket.destroyed = true;
    expect(guard.disconnected()).toBe(true);
    guard.dispose();
    expect(listenerCount(req, res)).toBe(0);
  });

  it('treats prematurely destroyed request (req.destroyed=true, req.complete=false) and response as disconnected', () => {
    const reqBroken = mockPair();
    (reqBroken.req as unknown as { complete: boolean; destroyed: boolean }).complete = false;
    (reqBroken.req as unknown as { complete: boolean; destroyed: boolean }).destroyed = true;
    expect(createRequestDisconnectedGuard(reqBroken.req, reqBroken.res).disconnected()).toBe(true);

    const resBroken = mockPair();
    (resBroken.res as unknown as { destroyed: boolean; writableFinished: boolean }).destroyed = true;
    (resBroken.res as unknown as { destroyed: boolean; writableFinished: boolean }).writableFinished = false;
    expect(createRequestDisconnectedGuard(resBroken.req, resBroken.res).disconnected()).toBe(true);

    const resDone = mockPair();
    (resDone.res as unknown as { destroyed: boolean; writableFinished: boolean }).destroyed = true;
    (resDone.res as unknown as { destroyed: boolean; writableFinished: boolean }).writableFinished = true;
    expect(createRequestDisconnectedGuard(resDone.req, resDone.res).disconnected()).toBe(false);
  });
});
