import { createHash } from 'node:crypto';
import type { Cursor, EntryId, EntryRecord } from '@earendil-works/pi-durable';
import type { LocalPiRunDevice } from '../runs/LocalPiRunDevice';
import type { RunProjectionScope } from '../runs/RunProjectionOutbox';
import { resolveDataResource } from '../runs/store';
import { LOCAL_HISTORY_ENTRY_KIND, type LocalThreadHistoryItem } from '../runs/LocalThreadHistoryImport';
import { getThreadIdFromRef, getThreadParent, isBaseRelativeThreadResourceId } from './types';
import type { Page, ThreadCreateParams, ThreadItem, ThreadMetadata, ThreadRef, UserMessageInput } from './types';

interface ThreadPageQuery {
  after?: string;
  limit: number;
  order: string;
}

export type LocalChatKitHistory<TContext> = (
  thread: ThreadRef, query: ThreadPageQuery, context: TContext,
) => Promise<Page<ThreadItem> | undefined>;

export type LocalChatKitTurn<TContext> = (
  thread: ThreadRef, input: UserMessageInput, context: TContext, signal?: AbortSignal,
) => Promise<ThreadItem[] | undefined>;

/**
 * The caller's declared Agent intent for a first turn.
 *
 * Only a Pi declaration may use this installation's own ready device when the
 * client omitted `execution_device_id`. Ordinary chat and every other runner
 * keep the prior selection rules; they never inherit a Pi device implicitly.
 */
export interface LocalChatKitStartSelection {
  allowVerifiedDefaultDevice?: boolean;
}

export type LocalChatKitStart<TContext> = (
  request: ThreadCreateParams, context: TContext, store: {
    makeThreadId(key: string): string;
    readItem(thread: ThreadRef, itemId: string): Promise<ThreadItem>;
  }, signal?: AbortSignal, selection?: LocalChatKitStartSelection,
) => Promise<{ thread: ThreadMetadata; read(signal?: AbortSignal): Promise<ThreadItem[]> } | undefined>;

type LocalThreadTarget<Device> = {
  threadIri: string;
  scope: RunProjectionScope;
  device: Device;
};

/** Start a Thread only when the app has selected an authorized device and runtime for it. */
export function createLocalPiChatStart<TContext>(resolve: (
  workspace: string | undefined, context: TContext, executionDeviceId?: string, allowVerifiedDefaultDevice?: boolean,
) => Promise<{
  workspace: string;
  runner: string;
  scope: RunProjectionScope;
  open(): Promise<Pick<LocalPiRunDevice, 'startThread' | 'prepareThreadHistory'> | undefined>;
} | undefined>): LocalChatKitStart<TContext> {
  return async (request, context, store, signal, startSelection) => {
    if (!request.input) return undefined;
    const target = await resolve(
      request.workspace, context, request.execution_device_id, startSelection?.allowVerifiedDefaultDevice === true,
    );
    if (!target) return undefined;
    signal?.throwIfAborted();
    const input = localTextInput(request.input);
    const { webId, podIri } = target.scope;
    const key = createHash('sha256').update(JSON.stringify([webId, podIri, input.clientRequestId])).digest('hex');
    const id = store.makeThreadId(`thread_${key}`);
    if (!isBaseRelativeThreadResourceId(id)) throw new Error('Local ChatKit Thread requires a shared resource ID');
    const threadIri = resolveDataResource(podIri, id);
    const selection = request.handoff && selectLegacyHistory(request.handoff, target.scope, store.readItem);
    const binding = { thread: threadIri, workspace: target.workspace, runner: target.runner };
    const device = await target.open();
    signal?.throwIfAborted();
    if (!device) return undefined;
    await device.prepareThreadHistory({ ...binding, selection: selection || undefined }, target.scope);
    signal?.throwIfAborted();
    const started = device.startThread({ ...input, ...binding }, target.scope);
    return {
      thread: {
        id, parent: getThreadParent({ id })?.parent, workspace: target.workspace,
        status: { type: 'active' }, reconcilerOwner: 'client',
        created_at: started.createdAt, updated_at: started.createdAt,
      },
      async read(responseSignal) {
        return (await started.read(responseSignal)).flatMap(entry => displayItems(entry, id));
      },
    };
  };
}

function selectLegacyHistory(
  handoff: NonNullable<ThreadCreateParams['handoff']>,
  scope: RunProjectionScope,
  readItem: (thread: ThreadRef, itemId: string) => Promise<ThreadItem>,
) {
  if (!handoff || typeof handoff.source_thread_id !== 'string' || !Array.isArray(handoff.item_ids) ||
      !handoff.item_ids.length || handoff.item_ids.length > 100 ||
      new Set(handoff.item_ids).size !== handoff.item_ids.length ||
      handoff.item_ids.some(id => typeof id !== 'string' || !id || id.length > 512 || id !== id.trim())) {
    throw new Error('Select specific messages from the original Thread');
  }
  const ref = { thread_id: handoff.source_thread_id };
  const relative = getThreadIdFromRef(ref);
  const sourceThread = resolveDataResource(scope.podIri, relative);
  if (!isBaseRelativeThreadResourceId(relative) || (ref.thread_id !== relative && ref.thread_id !== sourceThread)) {
    throw new Error('The original Thread must belong to the execution Pod');
  }
  return {
    sourceThread,
    itemIds: handoff.item_ids,
    async load() {
      const items: LocalThreadHistoryItem[] = [];
      for (const sourceItemId of handoff.item_ids) {
        const item = await readItem(ref, sourceItemId);
        if (item.id !== sourceItemId || (item.thread_id !== relative && item.thread_id !== sourceThread) ||
            (item.type !== 'user_message' && item.type !== 'assistant_message')) {
          throw new Error('Select user or assistant text from the original Thread');
        }
        const text = item.content.flatMap(part =>
          part.type === 'input_text' || part.type === 'output_text' ? [part.text] : []).join('\n');
        items.push({ sourceItemId, text, role: item.type === 'user_message' ? 'user' : 'assistant', createdAt: item.created_at });
      }
      return items;
    },
  };
}

/** Deliver one follow-up to the native conversation already bound to this Thread. */
export function createLocalPiChatTurn<TContext>(resolve: (thread: ThreadRef, context: TContext) => Promise<
  LocalThreadTarget<Pick<LocalPiRunDevice, 'readThread' | 'submitThreadTurn'>> | undefined
>): LocalChatKitTurn<TContext> {
  return async (thread, input, context, signal) => {
    const target = await resolve(thread, context);
    if (!target || !await target.device.readThread(target.threadIri, target.scope)) return undefined;
    const entries = await target.device.submitThreadTurn({
      ...localTextInput(input), thread: target.threadIri,
    }, target.scope, signal);
    if (!entries) throw new Error('Local conversation has no execution binding');
    return entries.flatMap(entry => displayItems(entry, thread.thread_id));
  };
}

function localTextInput(input: UserMessageInput): { clientRequestId: string; body: string } {
  const requestId = input.request_id;
  if (typeof requestId !== 'string' || !requestId || requestId.length > 256 || requestId !== requestId.trim()) {
    throw new Error('Execution on the device requires a stable request ID');
  }
  if (input.attachments?.length || input.content.some(block => block.type !== 'input_text') ||
      (input.inference_options && Object.keys(input.inference_options).length)) {
    throw new Error('This local turn requires plain text and uses its existing model settings');
  }
  const body = input.content.flatMap(block => block.type === 'input_text' ? [block.text] : []).join('\n');
  if (!body.trim()) throw new Error('The local turn requires text');
  return { clientRequestId: requestId, body };
}

/** The resolver provides the canonical Thread and device from verified storage, never from an HTTP body alone. */
export function createLocalPiThreadHistory<TContext>(resolve: (thread: ThreadRef, context: TContext) => Promise<
  LocalThreadTarget<Pick<LocalPiRunDevice, 'readThread'>> | undefined
>): LocalChatKitHistory<TContext> {
  return async (thread, query, context) => {
    const target = await resolve(thread, context);
    if (!target) return undefined;
    const found = await target.device.readThread(target.threadIri, target.scope);
    if (!found) return undefined;
    if (!found.readEntries || !Number.isSafeInteger(query.limit) || query.limit <= 0) {
      return { data: [], has_more: false };
    }

    const after = parseItemId(query.after);
    if (query.after && !after) return { data: [], has_more: false };
    const descending = query.order === 'desc';
    const bounds = after ? descending ? { maxEntryId: after } : { minEntryId: after } : {};
    const order = descending ? 'descending' : 'ascending';
    const data: ThreadItem[] = [];
    let foundStart = !after;
    let cursor: Cursor | undefined;
    do {
      const page = await found.readEntries({ order, ...bounds }, 64, cursor);
      for (const entry of page.items) {
        const items = displayItems(entry, thread.thread_id);
        if (descending) items.reverse();
        for (const item of items) {
          if (!foundStart) {
            foundStart = item.id === query.after;
            continue;
          }
          if (data.length === query.limit) {
            return { data, has_more: true, after: data[data.length - 1]?.id };
          }
          data.push(item);
        }
        if (!foundStart && entry.id !== after) return { data: [], has_more: false };
      }
      cursor = page.next;
    } while (cursor);
    return { data, has_more: false, after: data[data.length - 1]?.id };
  };
}

function parseItemId(value: string | undefined): EntryId | undefined {
  const match = value?.match(/^local-pi-(\d+)-\d+$/);
  const id = match && Number(match[1]);
  return id && Number.isSafeInteger(id) && id > 0 ? id as EntryId : undefined;
}

function displayItems(entry: EntryRecord, threadId: string): ThreadItem[] {
  if (entry.kind === LOCAL_HISTORY_ENTRY_KIND) return displayImportedHistory(entry, threadId);
  const items: ThreadItem[] = [];
  entry.model?.forEach((message, index) => {
    if (message.role !== 'user' && message.role !== 'assistant') return;
    const content = typeof message.content === 'string' ? [message.content] :
      message.content.flatMap(block => block.type === 'text' ? [block.text] : []);
    if (!content.length) return;
    items.push(textItem(entry.id, index, threadId, Math.floor(message.timestamp / 1000), message.role, content));
  });
  return items;
}

function displayImportedHistory(entry: EntryRecord, threadId: string): ThreadItem[] {
  const data = entry.data;
  const history = data && typeof data === 'object' && !Array.isArray(data) ? data.items : undefined;
  const model = entry.model?.[0];
  if (!Array.isArray(history) || model?.role !== 'user' || !Array.isArray(model.content)) return [];
  const blocks = model.content;
  return history.flatMap((item, index) => {
    const block = blocks[2 + index * 2];
    if (!item || typeof item !== 'object' || Array.isArray(item) || block?.type !== 'text' ||
        (item.role !== 'user' && item.role !== 'assistant') || typeof item.createdAt !== 'number') return [];
    return [textItem(entry.id, index, threadId, item.createdAt, item.role, [block.text])];
  });
}

function textItem(
  entry: EntryId, index: number, threadId: string, createdAt: number, role: 'user' | 'assistant', content: string[],
): ThreadItem {
  const base = { id: `local-pi-${entry}-${index}`, thread_id: threadId, created_at: createdAt };
  return role === 'user'
    ? { ...base, type: 'user_message', content: content.map(text => ({ type: 'input_text', text })) }
    : { ...base, type: 'assistant_message', status: 'completed', content: content.map(text => ({ type: 'output_text', text })) };
}
