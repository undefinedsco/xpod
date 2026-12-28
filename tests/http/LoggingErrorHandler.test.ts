import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import arrayifyStream from 'arrayify-stream';
import {
  BadRequestHttpError,
  BasicRepresentation,
  ConvertingErrorHandler,
  ErrorHandler,
  InternalServerError,
  SafeErrorHandler,
  type HttpRequest,
  type HttpResponse,
  type PreferenceParser,
  type RepresentationConverter,
  type ResponseDescription,
} from '@solid/community-server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LoggingErrorHandler } from '../../src/http/LoggingErrorHandler';
import { TracingHandler } from '../../src/http/TracingHandler';

function mockRequest(method: string, url: string): HttpRequest {
  return { method, url, headers: {} } as unknown as HttpRequest;
}

describe('LoggingErrorHandler', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('logs HTTP >= 500 errors with method, url, status, stack, and cause', async () => {
    const response: ResponseDescription = { statusCode: 500 };
    const source = {
      canHandle: vi.fn(async () => undefined),
      handle: vi.fn(async () => response),
      handleSafe: vi.fn(async () => response),
    } as unknown as ErrorHandler;
    const handler = new LoggingErrorHandler(source);
    const errorSpy = vi.spyOn((handler as unknown as { logger: { error: (...args: unknown[]) => void } }).logger, 'error');

    const rootCause = new Error('database constraint violated');
    const error = new InternalServerError('failed to write container', { cause: rootCause });
    const request = mockRequest('PUT', 'https://pod.example/alice/.data/worker/worker-1.ttl');

    await handler.handleSafe({ error, request });

    expect(source.handleSafe).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const logged = String(errorSpy.mock.calls[0][0]);
    expect(logged).toContain('PUT');
    expect(logged).toContain('https://pod.example/alice/.data/worker/worker-1.ttl');
    expect(logged).toContain('500');
    expect(logged).toContain('InternalServerError');
    expect(logged).toContain('failed to write container');
    expect(logged).toContain('at ');
    expect(logged).toContain('Caused by:');
    expect(logged).toContain('database constraint violated');
  });

  it('does not log HTTP 4xx errors at error level', async () => {
    const response: ResponseDescription = { statusCode: 400 };
    const source = {
      canHandle: vi.fn(async () => undefined),
      handle: vi.fn(async () => response),
      handleSafe: vi.fn(async () => response),
    } as unknown as ErrorHandler;
    const handler = new LoggingErrorHandler(source);
    const errorSpy = vi.spyOn((handler as unknown as { logger: { error: (...args: unknown[]) => void } }).logger, 'error');

    await handler.handle({
      error: new BadRequestHttpError('invalid payload'),
      request: mockRequest('POST', 'https://pod.example/alice/items/'),
    });

    expect(source.handle).toHaveBeenCalledTimes(1);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('logs stack and cause before ConvertingErrorHandler strips them when showStackTrace is false', async () => {
    const converter = {
      canHandle: vi.fn(async () => undefined),
      handle: vi.fn(async (input: { representation: { data: Readable } }) => {
        const [ err ] = await arrayifyStream<Error>(input.representation.data);
        const body = JSON.stringify({
          name: err.name,
          message: err.message,
          stack: err.stack,
          cause: err.cause,
        });
        return new BasicRepresentation(body, 'application/json');
      }),
      handleSafe: vi.fn(async (input: { representation: { data: Readable } }) => {
        const [ err ] = await arrayifyStream<Error>(input.representation.data);
        const body = JSON.stringify({
          name: err.name,
          message: err.message,
          stack: err.stack,
          cause: err.cause,
        });
        return new BasicRepresentation(body, 'application/json');
      }),
    } as unknown as RepresentationConverter;
    const preferenceParser = {
      canHandle: vi.fn(async () => undefined),
      handle: vi.fn(async () => ({})),
    } as unknown as PreferenceParser;

    const converting = new ConvertingErrorHandler(converter, preferenceParser, false);
    const safe = new SafeErrorHandler(converting, false);
    const handler = new LoggingErrorHandler(safe);
    const errorSpy = vi.spyOn((handler as unknown as { logger: { error: (...args: unknown[]) => void } }).logger, 'error');

    const error = new InternalServerError('storage write failed', { cause: new Error('secret internal detail') });
    const result = await handler.handleSafe({
      error,
      request: mockRequest('PUT', 'https://pod.example/alice/doc.ttl'),
    });

    expect(result.statusCode).toBe(500);
    const responseText = (await arrayifyStream<Buffer>(result.data!)).map((chunk) => chunk.toString()).join('');
    const payload = JSON.parse(responseText) as Record<string, unknown>;
    expect(payload.name).toBe('InternalServerError');
    expect(payload.message).toBe('storage write failed');
    expect(payload.stack).toBeUndefined();
    expect(payload.cause).toBeUndefined();
    expect(responseText).not.toContain('secret internal detail');

    expect(errorSpy).toHaveBeenCalledTimes(1);
    const logged = String(errorSpy.mock.calls[0][0]);
    expect(logged).toContain('storage write failed');
    expect(logged).toContain('secret internal detail');
    expect(logged).toContain('at ');
  });
});

describe('TracingHandler status log levels', () => {
  it('logs >= 500 as error, 4xx as warn, and < 400 as info', async () => {
    const handler = new TracingHandler();
    const logger = (handler as unknown as {
      logger: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void; error: (...args: unknown[]) => void };
    }).logger;
    const infoSpy = vi.spyOn(logger, 'info');
    const warnSpy = vi.spyOn(logger, 'warn');
    const errorSpy = vi.spyOn(logger, 'error');

    for (const statusCode of [ 200, 404, 500, 503 ]) {
      const request = mockRequest('GET', `https://pod.example/alice/${statusCode}`);
      const response = Object.assign(new EventEmitter(), {
        statusCode,
        destroyed: false,
        setHeader: vi.fn(),
      }) as unknown as HttpResponse;
      await handler.handle({ request, response });
      response.emit('finish');
    }

    expect(infoSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledTimes(2);
    expect(String(errorSpy.mock.calls[0][0])).toContain('-> 500');
    expect(String(errorSpy.mock.calls[1][0])).toContain('-> 503');
  });
});
