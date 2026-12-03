const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTH = `(${MONTHS.join('|')})`;
const SHORT_WEEKDAY = '(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)';
const LONG_WEEKDAY = '(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)';
const TIME = '(\\d{2}:\\d{2}:\\d{2})';
const IMF_DATE = new RegExp(`^${SHORT_WEEKDAY}, (\\d{2}) ${MONTH} (\\d{4}) ${TIME} GMT$`, 'u');
const RFC850_DATE = new RegExp(`^${LONG_WEEKDAY}, (\\d{2})-${MONTH}-(\\d{2}) ${TIME} GMT$`, 'u');
const ASCTIME_DATE = new RegExp(`^${SHORT_WEEKDAY} ${MONTH} ( \\d|\\d{2}) ${TIME} (\\d{4})$`, 'u');

interface RetryAfter {
  deadline: number;
  delaySeconds?: number;
}

/** Convert an HTTP Retry-After delay-seconds or HTTP-date to milliseconds. */
export function retryAfterDelayMs(value: string | null | undefined, now = Date.now()): number | undefined {
  const hint = readRetryAfter(value, now);
  return hint === undefined ? undefined : Math.max(0, hint.deadline - now);
}

/** Re-encode a validated retry hint for an HTTP response without copying arbitrary bytes. */
export function retryAfterHeaderValue(value: unknown, now = Date.now()): string | undefined {
  const hint = readRetryAfter(value, now);
  if (!hint) return undefined;
  if (hint.delaySeconds !== undefined) return String(hint.delaySeconds);
  return hint.deadline <= now ? '0' : new Date(hint.deadline).toUTCString();
}

/** Normalize an upstream retry header, rounding millisecond hints up to whole seconds. */
export function readProviderRetryAfterHeader(headers: Headers | undefined): string | undefined {
  const milliseconds = headers?.get('retry-after-ms')?.trim();
  if (milliseconds && /^\d+(?:\.\d+)?$/u.test(milliseconds)) {
    const seconds = Math.ceil(Number(milliseconds) / 1000);
    const retryAfter = retryAfterHeaderValue(String(seconds));
    if (retryAfter !== undefined) return retryAfter;
  }
  return retryAfterHeaderValue(headers?.get('retry-after'));
}

function readRetryAfter(value: unknown, now: number): RetryAfter | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (/^\d+$/u.test(text)) {
    const delaySeconds = Number(text);
    const deadline = now + delaySeconds * 1_000;
    if (!Number.isSafeInteger(delaySeconds) || !Number.isFinite(new Date(deadline).getTime())) return undefined;
    return { deadline, delaySeconds };
  }

  const imf = IMF_DATE.exec(text);
  if (imf) return readUtcTime(imf[3], imf[2], imf[1], imf[4]);

  const rfc850 = RFC850_DATE.exec(text);
  if (rfc850) {
    const latest = new Date(now);
    latest.setUTCFullYear(latest.getUTCFullYear() + 50);
    const limitYear = latest.getUTCFullYear();
    const upperYear = Math.floor(limitYear / 100) * 100 + Number(rfc850[3]);
    const candidate = readUtcTime(String(upperYear), rfc850[2], rfc850[1], rfc850[4]);
    if (!candidate || candidate.deadline <= latest.getTime()) return candidate;
    return readUtcTime(String(upperYear - 100), rfc850[2], rfc850[1], rfc850[4]);
  }

  const asctime = ASCTIME_DATE.exec(text);
  return asctime ? readUtcTime(asctime[4], asctime[1], asctime[2].trim().padStart(2, '0'), asctime[3]) : undefined;
}

function readUtcTime(year: string, month: string, day: string, time: string): RetryAfter | undefined {
  const monthNumber = String(MONTHS.indexOf(month) + 1).padStart(2, '0');
  const iso = `${year.padStart(4, '0')}-${monthNumber}-${day}T${time}.000Z`;
  const date = new Date(iso);
  // The round trip rejects invalid dates that JavaScript would roll into the next month.
  const deadline = date.getTime();
  return Number.isFinite(deadline) && date.toISOString() === iso ? { deadline } : undefined;
}
