export type HistoryMode = 'latest' | 'before' | 'after';
export type HistoryPage = { mode: HistoryMode; cursor?: string };
export interface HistoryPageInfo {
  version: 1;
  oldestCursor: string | null;
  newestCursor: string | null;
  hasOlder: boolean;
  hasNewer: boolean;
  uncertainMirrors?: boolean;
}

export type HistoryErrorCode =
  | 'invalid_request'
  | 'unsupported_pagination'
  | 'cursor_invalid'
  | 'history_unavailable'
  | 'scan_limit_exceeded';

export class HistoryPageError extends Error {
  readonly statusCode = 400;

  constructor(public readonly code: HistoryErrorCode) {
    super(code);
  }
}

function isCursor(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 2048
    && !/[\u0000-\u001f\u007f]/u.test(value);
}

export function parsePage(mode: unknown, cursor: unknown, legacy: unknown): HistoryPage | undefined {
  if (mode === undefined && cursor === undefined) return undefined;
  if (legacy !== undefined || (mode !== 'latest' && mode !== 'before' && mode !== 'after')) {
    throw new HistoryPageError('invalid_request');
  }
  if (mode === 'latest') {
    if (cursor !== undefined) throw new HistoryPageError('invalid_request');
    return { mode };
  }
  if (!isCursor(cursor)) throw new HistoryPageError('invalid_request');
  return { mode, cursor };
}

export function parsePageObject(value: unknown, legacy: unknown): HistoryPage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new HistoryPageError('invalid_request');
  }
  if (Object.keys(value).some((key) => key !== 'mode' && key !== 'cursor')) {
    throw new HistoryPageError('invalid_request');
  }
  const input = value as Record<string, unknown>;
  const page = parsePage(input.mode, input.cursor, legacy);
  if (!page) throw new HistoryPageError('invalid_request');
  return page;
}

export function requirePageInfo(value: unknown): HistoryPageInfo {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new HistoryPageError('unsupported_pagination');
  }
  const info = value as Record<string, unknown>;
  const allowed = new Set(['version', 'oldestCursor', 'newestCursor', 'hasOlder', 'hasNewer', 'uncertainMirrors']);
  if (Object.keys(info).some((key) => !allowed.has(key))) throw new HistoryPageError('unsupported_pagination');
  if (info.version !== 1
    || !(info.oldestCursor === null || isCursor(info.oldestCursor))
    || !(info.newestCursor === null || isCursor(info.newestCursor))
    || typeof info.hasOlder !== 'boolean'
    || typeof info.hasNewer !== 'boolean'
    || (info.uncertainMirrors !== undefined && typeof info.uncertainMirrors !== 'boolean')) {
    throw new HistoryPageError('unsupported_pagination');
  }
  return info as unknown as HistoryPageInfo;
}

export function historyErrorCode(error: unknown): HistoryErrorCode | undefined {
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  const known: readonly unknown[] = [
    'invalid_request', 'unsupported_pagination', 'cursor_invalid',
    'history_unavailable', 'scan_limit_exceeded',
  ];
  return known.includes(code) ? code as HistoryErrorCode : undefined;
}

export function validatePageResult(page: HistoryPage, info: HistoryPageInfo, count: number): void {
  if (!Number.isInteger(count) || count < 0
    || (count > 0 && (!info.oldestCursor || !info.newestCursor))
    || ((page.mode === 'latest' || page.mode === 'after') && !info.newestCursor)
    || (page.mode === 'after' && count === 0 && info.newestCursor !== page.cursor)) {
    throw new HistoryPageError('history_unavailable');
  }
}
