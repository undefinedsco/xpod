export function normalizeVerifiedPodRoot(value: string): string {
  const url = new URL(value);
  if (value !== value.trim() || /[\s\\?#]/u.test(value)
    || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Invalid Pod storage binding');
  }
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  if (url.href !== (value.endsWith('/') ? value : `${value}/`)) throw new Error('Invalid Pod storage binding');
  return url.href;
}
