import { sanitizeMessageActivities } from './scanners/activity-utils.js';
import { DEFAULT_MAX_MESSAGE_CHARS, type HostHarnessSessionSummary } from './types.js';

const PEM_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu;
const BEARER_TOKEN_RE = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/giu;
const XPOD_NODE_TOKEN_RE = /\b(XpodNode)\s+\S+/giu;
const SECRET_PREFIX_RE = /\b(?:sk-[A-Za-z0-9._-]{12,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})/gu;
const URL_QUERY_SECRET_RE = /([?&](?:token|password|secret|access_token|api_key|apikey)=)[^&\s"'<>]+/giu;

const TRUNCATION_SUFFIX = '… [truncated]';
const MAX_TITLE_CHARS = 160;
const MAX_PREVIEW_CHARS = 240;

export function redactSecrets(text: string): string {
  if (!text) return '';
  return text
    .replace(PEM_PRIVATE_KEY_RE, '[REDACTED_PRIVATE_KEY]')
    .replace(BEARER_TOKEN_RE, '$1 [REDACTED]')
    .replace(XPOD_NODE_TOKEN_RE, '$1 [REDACTED]')
    .replace(SECRET_PREFIX_RE, '[REDACTED]')
    .replace(URL_QUERY_SECRET_RE, '$1[REDACTED]');
}

export function truncateText(text: string, maxChars = DEFAULT_MAX_MESSAGE_CHARS): string {
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : DEFAULT_MAX_MESSAGE_CHARS;
  if (text.length <= limit) return text;
  if (limit <= TRUNCATION_SUFFIX.length) return text.slice(0, limit);
  return `${text.slice(0, limit - TRUNCATION_SUFFIX.length)}${TRUNCATION_SUFFIX}`;
}

export function sanitizeText(text: string, maxChars = DEFAULT_MAX_MESSAGE_CHARS): string {
  return truncateText(redactSecrets(text), maxChars);
}

export function sanitizeSingleLine(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/gu, ' ').trim();
  return sanitizeText(collapsed, maxChars);
}

export function sanitizeSessionSummary(
  session: HostHarnessSessionSummary,
  maxMessageChars = DEFAULT_MAX_MESSAGE_CHARS,
): HostHarnessSessionSummary {
  const title = sanitizeSingleLine(session.title || session.nativeSessionId, MAX_TITLE_CHARS);
  const lastMessagePreview = session.lastMessagePreview
    ? sanitizeSingleLine(session.lastMessagePreview, MAX_PREVIEW_CHARS)
    : undefined;
  const messages = session.messages?.map((message) => {
    const { activities: rawActivities, ...rest } = message;
    const activities = sanitizeMessageActivities(rawActivities);
    return {
      ...rest,
      content: sanitizeText(rest.content, maxMessageChars),
      ...(rest.senderName ? { senderName: sanitizeSingleLine(rest.senderName, 80) } : {}),
      ...(activities ? { activities } : {}),
    };
  });
  return {
    ...session,
    title,
    ...(lastMessagePreview ? { lastMessagePreview } : {}),
    ...(messages ? { messages } : {}),
  };
}
