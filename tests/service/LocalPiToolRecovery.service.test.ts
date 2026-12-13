import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createModels } from '@earendil-works/pi-ai';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createRegistry, defineTool, type Conversation } from '@earendil-works/pi-durable';
import { PiDurableHarnessHost, deriveToolRecoveryReference, type PiDurableOpenResult } from '../../src/api/runs/PiDurableHarnessHost';
import { LocalRunDispatchStore, type LocalRunDispatchReceipt } from '../../src/api/runs/LocalRunDispatchStore';
import {
  ToolRecoverySignal, defineDurableTool, toolRecoverySignalKey,
} from '../../src/api/runs/PiDurableToolRecovery';
import { createSqliteRuntime, type SqliteDatabase } from '../../src/storage/SqliteRuntime';

const ROOT = join(process.cwd(), '.test-data/pi-tool-recovery-route/service');
const SCOPE = {
  webId: 'https://id.example.test/owner#me',
  podIri: 'https://pod.example.test/owner/',
  deviceId: 'fixture-device',
};
const RUN_ID = 'task/work/2026/11/26/runs.ttl#run_tool_recovery';
const OTHER_RUN_ID = 'task/work/2026/11/26/runs.ttl#run_another';
const REQUEST_ID = 'tool-recovery-run';

function freshDir(): string {
  mkdirSync(ROOT, { recursive: true });
  return mkdtempSync(join(ROOT, 'case-'));
}

function fauxModels() {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  return { faux, models, modelRef: { provider: model.provider, modelId: model.id } };
}

function acceptedDispatch(db: SqliteDatabase) {
  const store = new LocalRunDispatchStore(db, SCOPE);
  const receipt = store.accept({
    requestId: REQUEST_ID,
    runId: RUN_ID,
    targetDeviceId: SCOPE.deviceId,
    body: 'write the note',
    projection: {
      thread: 'https://pod.example.test/owner/.data/task/work/index.ttl#thread',
      workspace: 'https://pod.example.test/owner/work/',
      runner: 'pi:pi',
      createdAt: 1,
    },
  }, SCOPE);
  return { store, receipt };
}

/**
 * A durable tool that reproduces the crash window deterministically: its first
 * attempt writes the external effect and then parks exactly as
 * `defineDurableTool` does after a crash between the intent and the result.
 * The effect counter is on disk, so a reopened writer observes the same fact.
 */
function parkedEffectTool(counter: string) {
  return defineDurableTool(defineTool({
    name: 'shell_write',
    description: 'write an external resource',
    parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
    async execute(_args, api) {
      const previous = existsSync(counter) ? Number(readFileSync(counter, 'utf8')) : 0;
      writeFileSync(counter, String(previous + 1), 'utf8');
      if (previous === 0) {
        // The external effect already ran; the call is now unverifiable.
        return {
          kind: 'sleep',
          checkpoint: {
            tool: 'shell_write',
            attempt: 1,
            idempotencyKey: `${api.taskId}/${api.callId}/1`,
          },
          signals: [ToolRecoverySignal.key(toolRecoverySignalKey(1))],
        };
      }
      return { output: [{ type: 'text', text: 'retried once' }] };
    },
  }), { policy: 'unverifiable' });
}

async function openHost(input: {
  dir: string;
  models: ReturnType<typeof createModels>;
  counter: string;
}): Promise<PiDurableOpenResult> {
  return PiDurableHarnessHost.open({
    storageDir: input.dir,
    models: input.models,
    registry: createRegistry(),
    tools: [parkedEffectTool(input.counter)],
    settings: { restartLimit: 3 },
  }, BACKGROUND_CONTEXT);
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error('timed out waiting for condition');
}

function readCount(counter: string): number {
  return existsSync(counter) ? Number(readFileSync(counter, 'utf8')) : 0;
}

describe('local Pi parked tool recovery', () => {
  it.each(['confirm', 'retry', 'abandon'] as const)('settles the exact parked operation with an explicit %s', async (action) => {
    const dir = freshDir();
    const counter = join(dir, 'effect.count');
    mkdirSync(dir, { recursive: true });
    const { faux, models, modelRef } = fauxModels();
    const sqlite = createSqliteRuntime();
    const db = sqlite.openDatabase(join(dir, 'dispatch.sqlite'));
    const { store, receipt } = acceptedDispatch(db);
    let opened: PiDurableOpenResult | undefined;
    let conversation: Conversation | undefined;
    try {
      opened = await openHost({ dir, models, counter });
      conversation = await opened.host.rootConversation();
      await conversation.configure({ model: modelRef }, BACKGROUND_CONTEXT);
      // Pin the native conversation before Pi acknowledges the submission, exactly as the
      // installed device does, then admit the Run's stable request id.
      store.bindSubmissionConversation(receipt, conversation.id);
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall('shell_write', { value: 'note' }), { stopReason: 'toolUse' }),
        fauxAssistantMessage('finished after the decision'),
      ]);
      const submission = await opened.host.submit(conversation.id, {
        type: 'input', requestId: REQUEST_ID, content: 'write the note',
      });
      await waitFor(() => readCount(counter) === 1);
      store.confirmSubmission(receipt, { conversationId: conversation.id, submissionId: submission.id });

      const binding = {
        runId: RUN_ID,
        requestId: REQUEST_ID,
        attemptId: receipt.attemptId,
        conversationId: conversation.id,
        submissionId: submission.id,
      };
      const pending = await opened.host.pendingRunToolRecoveries(binding);
      expect(pending).toHaveLength(1);
      const reference = pending[0]!.reference;
      expect(reference).toMatch(/^tool_recovery_[a-f0-9]{32}$/u);
      expect(pending[0]!.status).toBe('live');
      // The public reference is one-way: a fixed opaque shape, never the parked record serialized.
      expect(JSON.stringify(pending)).toBe(JSON.stringify([{ reference, status: 'live' }]));
      const inspected = (await opened.host.inspect()).tasks
        .find(task => task.record.kind === 'pi.tool' && task.state.kind === 'sleeping');
      expect(inspected).toBeDefined();
      expect(reference).not.toContain('shell_write');
      expect(reference).not.toContain('note');

      // A reference derived for another Run attempt never names this park.
      const fromAnotherRun = deriveToolRecoveryReference({
        runId: OTHER_RUN_ID,
        attemptId: receipt.attemptId,
        submissionId: submission.id,
        conversationId: conversation.id,
        taskId: String(inspected!.record.id),
        attempt: 1,
      });
      expect(await opened.host.decideRunToolRecovery({
        binding, reference: fromAnotherRun, decision: { action: 'retry' },
      })).toBe('stale');
      // A stale binding attempt cannot decide the live reference either.
      expect(await opened.host.decideRunToolRecovery({
        binding: { ...binding, attemptId: 'replaced-attempt' },
        reference, decision: { action: 'retry' },
      })).toBe('stale');
      // No refusal started a tool or model run.
      expect(readCount(counter)).toBe(1);
      expect(faux.state.callCount).toBe(1);

      // Reopen the writer: the park and its derived reference survive, and the receipt is live.
      await opened.host.close();
      opened = await openHost({ dir, models, counter });
      expect(await opened.host.inspectRunToolRecovery(binding, reference)).toBe('live');
      expect(await opened.host.pendingRunToolRecoveries(binding)).toEqual([{ reference, status: 'live' }]);

      // Only an explicit retry may run the external effect again.
      const expectedEffects = action === 'retry' ? 2 : 1;
      expect(await opened.host.decideRunToolRecovery({
        binding, reference, decision: { action },
      })).toBe('delivered');
      await waitFor(() => readCount(counter) === expectedEffects);
      // The same reference can never start a second effect or model run.
      expect(await opened.host.decideRunToolRecovery({
        binding, reference, decision: { action },
      })).toBe('duplicate');
      expect(await opened.host.decideRunToolRecovery({
        binding, reference, decision: { action: action === 'confirm' ? 'retry' : 'confirm' },
      })).toBe('closed');
      expect(await opened.host.inspectRunToolRecovery(binding, reference)).toBe('closed');
      await waitFor(async () => (await opened!.host.waitForSubmission(
        (await opened!.host.findSubmission(conversation!.id, REQUEST_ID))!,
      )).status === 'done');
      expect(readCount(counter)).toBe(expectedEffects);
      expect(faux.state.callCount).toBe(2);
      expect(await opened.host.pendingRunToolRecoveries(binding)).toEqual([]);
    } finally {
      try {
        await opened?.host.close();
      } finally {
        db.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 60_000);
});
