import { ConversationBusy } from '@earendil-works/pi-durable';
import type { LocalRunDispatchReceipt, LocalRunDispatchStore, LocalRunNativeSubmission } from './LocalRunDispatchStore';

export interface LocalRunSubmissionRuntime {
  readonly mode: 'writer' | 'readonly';
  resolveConversation(receipt: Readonly<LocalRunDispatchReceipt>): Promise<number>;
  submit(conversationId: number, draft: {
    readonly type: 'input';
    readonly requestId: string;
    readonly content: string;
    readonly whenBusy: 'reject';
  }, receipt: Readonly<LocalRunDispatchReceipt>): Promise<{ readonly id: number }>;
}

/** One pass over accepted Runs. Keep a busy Thread's input in SQLite until Pi can admit its turn. */
export async function* submitAcceptedLocalRuns(
  dispatch: LocalRunDispatchStore,
  runtime: LocalRunSubmissionRuntime,
  signal?: AbortSignal,
): AsyncGenerator<{ receipt: LocalRunDispatchReceipt; binding: LocalRunNativeSubmission }> {
  if (runtime.mode !== 'writer') return;
  let afterRequestId: string | undefined;
  while (!signal?.aborted) {
    const accepted = dispatch.nextAccepted(afterRequestId);
    if (!accepted) return;
    afterRequestId = accepted.requestId;
    const { body, ...receipt } = accepted;
    const conversationId = dispatch.boundConversation(receipt) ??
      dispatch.bindSubmissionConversation(receipt, await runtime.resolveConversation(receipt));
    if (signal?.aborted) return;
    let submission;
    try {
      submission = await runtime.submit(conversationId, {
        type: 'input', requestId: receipt.requestId, content: body, whenBusy: 'reject',
      }, receipt);
    } catch (error) {
      if (error instanceof ConversationBusy) continue;
      throw error;
    }
    const binding = { conversationId, submissionId: submission.id };
    dispatch.confirmSubmission(receipt, binding);
    yield { receipt, binding };
  }
}
