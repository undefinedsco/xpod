/** Plain-text turns explicitly selected from an older Thread's transcript. */
export interface LocalThreadHistoryItem {
  readonly sourceItemId: string;
  readonly role: 'user' | 'assistant';
  readonly text: string;
  readonly createdAt: number;
}

export const LOCAL_HISTORY_ENTRY_KIND = 'xpod.localThread.importedHistory';

export function validateLocalThreadHistory(items: readonly LocalThreadHistoryItem[]): LocalThreadHistoryItem[] {
  if (!items.length || items.length > 100) throw new Error('Select between 1 and 100 text messages to import');
  const selected = new Set<string>();
  let size = 0;
  return items.map(({ sourceItemId, role, text, createdAt }) => {
    if (typeof sourceItemId !== 'string' || !sourceItemId || selected.has(sourceItemId) ||
        (role !== 'user' && role !== 'assistant') || typeof text !== 'string' || !text.trim() ||
        !Number.isSafeInteger(createdAt) || createdAt < 0) {
      throw new Error('Invalid selected Thread history');
    }
    size += Buffer.byteLength(text);
    if (size > 64 * 1024) throw new Error('Selected Thread history is too large');
    selected.add(sourceItemId);
    return { sourceItemId, role, text, createdAt };
  });
}
