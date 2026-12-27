import type { IncomingMessage } from 'node:http';

export type BoundedBufferResult =
  | { ok: true; value: Buffer }
  | { ok: false; status: 413; error: string };

export interface ReadBoundedBufferOptions {
  limitBytes: number;
}

export function readBoundedBuffer(
  request: IncomingMessage,
  options: ReadBoundedBufferOptions,
): Promise<BoundedBufferResult> {
  const declaredLength = parseContentLengthHeader(request.headers['content-length']);
  if (declaredLength !== undefined && declaredLength > options.limitBytes) {
    request.pause();
    return Promise.resolve({ ok: false, status: 413, error: 'Request body too large' });
  }

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;

    const cleanup = (): void => {
      request.off('data', onData);
      request.off('end', onEnd);
      request.off('error', onError);
    };

    const settle = (result: BoundedBufferResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(result);
    };

    function onData(chunk: Buffer | string): void {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (bytes + buffer.byteLength > options.limitBytes) {
        request.pause();
        settle({ ok: false, status: 413, error: 'Request body too large' });
        return;
      }
      bytes += buffer.byteLength;
      chunks.push(buffer);
    }

    function onEnd(): void {
      settle({ ok: true, value: Buffer.concat(chunks, bytes) });
    }

    function onError(error: Error): void {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(error);
    }

    request.on('data', onData);
    request.on('end', onEnd);
    request.on('error', onError);
  });
}

function parseContentLengthHeader(value: string | string[] | undefined): number | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== 'string' || !/^\d+$/u.test(raw.trim())) {
    return undefined;
  }
  const parsed = Number(raw.trim());
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}
