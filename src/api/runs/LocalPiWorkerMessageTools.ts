import { defineTool, type ToolExecutionApi } from '@earendil-works/pi-durable';
import { setTimeout as sleep } from 'node:timers/promises';
import { int, obj, opt, str } from '@earendil-works/pi-schema';
import { selectLocalPiApprovalBinding, type LocalPiApprovalBindingSource } from './LocalPiApprovalBinding';
import type { LocalRunApprovalBinding, LocalWorkerMessageInbox } from './LocalRunDispatchStore';
import { defineDurableTool } from './PiDurableToolRecovery';

export type LocalPiWorkerMessageInboxSource =
  | Pick<LocalWorkerMessageInbox, 'readWorkerMessages' | 'replyWorkerMessage'>
  | (() => Pick<LocalWorkerMessageInbox, 'readWorkerMessages' | 'replyWorkerMessage'> | undefined);

function resolveInboxStore(
  source: LocalPiWorkerMessageInboxSource,
): Pick<LocalWorkerMessageInbox, 'readWorkerMessages' | 'replyWorkerMessage'> {
  const store = typeof source === 'function' ? source() : source;
  if (!store) throw new Error('Local Worker message inbox is unavailable');
  return store;
}

export function createLocalPiWorkerMessageTools(
  source: LocalPiApprovalBindingSource,
  inboxSource: LocalPiWorkerMessageInboxSource,
) {
  async function resolveActiveBinding(api: ToolExecutionApi, context: Parameters<ToolExecutionApi['commit']>[1]): Promise<LocalRunApprovalBinding> {
    // The same exact native call and accepted Run checks used for approval
    // keep a tool in another generation from accessing this Worker mailbox.
    return api.commit(async tx => {
      const selection = await selectLocalPiApprovalBinding(tx, {
        conversationId: api.conversationId,
        taskId: api.taskId,
        callId: api.callId,
        candidates: await source.listCandidates(api.conversationId),
      });
      if (selection.status !== 'selected') throw new Error('No unambiguous active Worker Run for this message tool');
      return selection.binding;
    }, context);
  }

  return [
    defineDurableTool(defineTool({
      name: 'read_worker_messages',
      description: 'Read questions sent to this active Worker Run. At a work boundary, optionally wait up to 120 seconds.',
      parameters: obj({ waitSeconds: opt(int({ minimum: 0, maximum: 120 })) }),
      async execute({ waitSeconds = 0 }, api, context) {
        const binding = await resolveActiveBinding(api, context);
        const claimKey = `pi:${binding.attemptId}:${String(api.taskId)}`;
        const deadline = performance.now() + waitSeconds * 1000;
        for (;;) {
          const messages = resolveInboxStore(inboxSource).readWorkerMessages({
            runId: binding.runId,
            attemptId: binding.attemptId,
            claimKey,
          });
          const remaining = deadline - performance.now();
          if (messages.length || remaining <= 0) {
            return { output: [{ type: 'text', text: JSON.stringify({ messages }) }] };
          }
          // Allow the receiving device to commit an inbox delivery while we wait.
          await sleep(Math.min(250, remaining), undefined, { signal: context.abortSignal });
        }
      },
    }), { policy: 'readonly' }),
    defineDurableTool(defineTool({
      name: 'reply_worker_message',
      description: 'Reply to a question already read in this active Worker Run.',
      parameters: obj({ messageId: str(), reply: str() }),
      async execute({ messageId, reply }, api, context) {
        const binding = await resolveActiveBinding(api, context);
        resolveInboxStore(inboxSource).replyWorkerMessage({
          runId: binding.runId,
          attemptId: binding.attemptId,
          messageId,
          reply,
        });
        return { output: [{ type: 'text', text: 'Reply recorded.' }] };
      },
    }), { policy: 'readonly' }),
  ];
}
