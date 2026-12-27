import { getLoggerFor } from 'global-logger-factory';
import {
  ErrorHandler,
  type ErrorHandlerArgs,
  type ResponseDescription,
} from '@solid/community-server';

/**
 * Wraps CSS's default `ErrorHandler` to log HTTP >= 500 errors with stack and cause
 * before `ConvertingErrorHandler` strips them when `showStackTrace` is false.
 *
 * Does not mutate the error object or alter what is returned to the client.
 */
export class LoggingErrorHandler extends ErrorHandler {
  protected readonly logger = getLoggerFor(this);

  public constructor(private readonly source: ErrorHandler) {
    super();
  }

  public override async canHandle(input: ErrorHandlerArgs): Promise<void> {
    await this.source.canHandle(input);
  }

  public override async handle(input: ErrorHandlerArgs): Promise<ResponseDescription> {
    this.logServerError(input);
    return this.source.handle(input);
  }

  public override async handleSafe(input: ErrorHandlerArgs): Promise<ResponseDescription> {
    this.logServerError(input);
    return this.source.handleSafe(input);
  }

  private logServerError({ error, request }: ErrorHandlerArgs): void {
    if (typeof error?.statusCode !== 'number' || error.statusCode < 500) {
      return;
    }
    const method = request?.method ?? 'UNKNOWN';
    const url = request?.url ?? '';
    const detail = formatError(error);
    const causeText = formatCause(error.cause);
    this.logger.error(
      causeText
        ? `${method} ${url} -> ${error.statusCode} ${detail}\nCaused by: ${causeText}`
        : `${method} ${url} -> ${error.statusCode} ${detail}`,
    );
  }
}

function formatError(error: { name?: string; message?: string; stack?: string }): string {
  const name = error.name || 'Error';
  const message = error.message || '';
  if (typeof error.stack === 'string' && error.stack.length > 0) {
    return error.stack.startsWith(`${name}:`) ? error.stack : `${name}: ${message}\n${error.stack}`;
  }
  return `${name}: ${message}`;
}

function formatCause(cause: unknown): string {
  if (cause === undefined || cause === null) {
    return '';
  }
  if (cause instanceof Error) {
    return formatError(cause);
  }
  return String(cause);
}
