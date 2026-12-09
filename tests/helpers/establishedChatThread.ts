import type { ChatKitStore } from '../../src/api/chatkit/store';
import type { ThreadItem, ThreadMetadata, UserMessageItem } from '../../src/api/chatkit/types';
import { nowTimestamp, toThreadRef } from '../../src/api/chatkit/types';
import type { WorkspaceRef } from '../../src/api/workspace/types';

export interface EstablishedChatThreadOptions {
  /** Stored runtime declaration, exactly as an older Xpod wrote it. */
  runtime?: Record<string, unknown>;
  workspace?: WorkspaceRef;
  title?: string;
  metadata?: Record<string, unknown>;
  /** Reuse a specific Thread id; defaults to the store generator. */
  threadId?: string;
  /** Prior turns already on the Thread, as user/assistant items. */
  items?: ThreadItem[];
}

/**
 * Seed a Thread that already existed before the test's request.
 *
 * A stored Thread keeps the runtime declaration its owner wrote, including a
 * `protocol:type` pair that is no longer admitted for a *new* Agent
 * conversation. Tests of continuation, cancellation, approval and delivery
 * contracts must exercise such a Thread through its existing continuation API
 * instead of creating a new Thread with a runner this host cannot start.
 */
export async function seedEstablishedChatThread<TContext>(
  store: ChatKitStore<TContext>,
  context: TContext,
  options: EstablishedChatThreadOptions = {},
): Promise<ThreadMetadata> {
  const createdAt = nowTimestamp();
  const id = options.threadId ?? store.generateThreadId(context, 'thread_established');
  const thread: ThreadMetadata = {
    id,
    status: { type: 'active' },
    ...(options.title === undefined ? {} : { title: options.title }),
    ...(options.workspace === undefined ? {} : { workspace: options.workspace }),
    created_at: createdAt,
    updated_at: createdAt,
    metadata: {
      ...options.metadata,
      ...(options.runtime === undefined ? {} : { runtime: options.runtime }),
    },
  };
  await store.saveThread(thread, context);
  const threadRef = toThreadRef({ thread_id: id });
  for (const item of options.items ?? []) {
    await store.addThreadItem(threadRef, item, context);
  }
  return thread;
}

/** A persisted user turn for an established Thread. */
export function establishedUserItem(
  threadId: string,
  index: number,
  text: string,
  createdAt = nowTimestamp(),
): UserMessageItem {
  return {
    id: `user_msg_established_${index}`,
    thread_id: threadId,
    type: 'user_message',
    content: [{ type: 'input_text', text }],
    created_at: createdAt + index,
  };
}
