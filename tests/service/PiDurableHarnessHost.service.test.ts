import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { build } from 'esbuild';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { createModels } from '@earendil-works/pi-ai';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import {
  createRegistry,
  type Conversation,
  type Harness,
} from '@earendil-works/pi-durable';
import { createLocalPiThreadHistory } from '../../src/api/chatkit/LocalPiThreadHistory';
import type { LocalPiRunDevice } from '../../src/api/runs/LocalPiRunDevice';
import { PiDurableHarnessHost } from '../../src/api/runs/PiDurableHarnessHost';
import {
  LocalStorageLock,
  LocalStorageLockBusyError,
  PI_DURABLE_GUARD_FILE,
} from '../../src/api/runs/PiDurableStorageLock';
import {
  defineDurableTool,
  requestApprovalTool,
} from '../../src/api/runs/PiDurableToolRecovery';

const ROOT = path.join(process.cwd(), '.test-data/pi-d1/contract');

function freshDir(name: string): string {
  return path.join(ROOT, name);
}

function threadRead(conversation: Conversation | undefined): NonNullable<Awaited<ReturnType<LocalPiRunDevice['readThread']>>> {
  return {
    conversation,
    readEntries: conversation
      ? (filter, limit, cursor) => conversation.entries(filter, limit, cursor, BACKGROUND_CONTEXT)
      : undefined,
  };
}

function createFauxModels() {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  return { faux, models, modelRef: { provider: model.provider, modelId: model.id } };
}

async function openHost(dir: string, models: ReturnType<typeof createModels>) {
  return PiDurableHarnessHost.open({
    storageDir: dir,
    models,
    registry: createRegistry(),
    tools: [requestApprovalTool],
    settings: { restartLimit: 3 },
  }, BACKGROUND_CONTEXT);
}

/** Build the same conversation id from a real root conversation. */
async function seedConversation(host: PiDurableHarnessHost, modelRef: { provider: string; modelId: string }) {
  const conversation = await host.rootConversation();
  await conversation.configure({ model: modelRef }, BACKGROUND_CONTEXT);
  return conversation;
}

/** A second, independent conversation in the same storage. */
async function createSiblingConversation(
  host: PiDurableHarnessHost,
  modelRef: { provider: string; modelId: string },
): Promise<Conversation> {
  // The host exposes no create pass-through yet; the test reaches the SDK once
  // to get a real second conversation id with its own ownership.
  return (host as unknown as { harness: Harness }).harness.createConversation(
    { ownership: { kind: 'ownerless' }, agent: { model: modelRef } },
    BACKGROUND_CONTEXT,
  );
}

/** One model-issued approval request, as `request_approval` takes it. */
function parkCall(approvalId: string, attemptId: string) {
  return fauxToolCall('request_approval', {
    approvalId,
    attemptId,
    target: 'pod://notes/a.ttl',
    action: 'write',
    risk: 'medium',
    description: 'Overwrite note',
  });
}

/** How many tool results the conversation committed; one per executed call. */
async function countToolResults(conversation: Conversation): Promise<number> {
  const page = await conversation.entries({ order: 'ascending' }, 200, undefined, BACKGROUND_CONTEXT);
  return page.items.filter((entry) => entry.kind === 'pi.tool-result').length;
}

/** Wait until `count` tool calls are parked on an approval signal. */
async function waitForParked(host: PiDurableHarnessHost, count: number): Promise<void> {
  await waitFor(async () => {
    const waiting = await host.waitingTasks();
    return waiting.filter((task) => task.kind === 'pi.tool' && task.phase === 'parked').length >= count;
  }, 10_000);
}

/** Run the Bun guard probe against `dir`; resolves to its exit code. */
async function runBunProbe(dir: string, mode?: 'writer'): Promise<number> {
  const script = path.join(dir, `bun-probe-${mode ?? 'lock'}.ts`);
  await fs.writeFile(script, BUN_GUARD_PROBE_SCRIPT.replaceAll('__PROJECT_ROOT__', process.cwd()), 'utf8');
  return new Promise((resolve, reject) => {
    const child = spawn(childRuntime(), [script, dir, ...(mode ? [mode] : [])], {
      cwd: process.cwd(),
      env: { ...process.env, TMPDIR: path.join(ROOT, 'tmp') },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === null) {
        reject(new Error(`Bun probe was killed: ${stderr}`));
        return;
      }
      if (code === 0 || code === 20) {
        resolve(code);
        return;
      }
      reject(new Error(`Bun probe failed (${code}): ${stderr}`));
    });
  });
}

/** Bun is required for the cross-runtime fixtures and is installed on CI's PATH. */
function childRuntime(): string {
  return process.env.BUN_BIN ?? 'bun';
}

beforeAll(async () => {
  await fs.rm(ROOT, { recursive: true, force: true });
  await fs.mkdir(ROOT, { recursive: true });
});

afterAll(async () => {
  await fs.rm(ROOT, { recursive: true, force: true });
});

describe('PiDurableHarnessHost', () => {
  it('imports selected older messages once and resumes with their text without replaying a turn', async () => {
    const { faux, models, modelRef } = createFauxModels();
    const directory = freshDir('history-import');
    const scope = { webId: 'https://pod.example/profile#me', podIri: 'https://pod.example/', deviceId: 'fixture-device' };
    const binding = {
      scopeKey: 'fixture-owner-pod-device',
      thread: 'https://pod.example/.data/chat/default/index.ttl#new',
      workspace: 'https://pod.example/work/',
      runner: 'pi:pi',
    };
    const source = 'https://pod.example/.data/chat/default/index.ttl#legacy';
    const selected = [
      { sourceItemId: 'message-1', role: 'user' as const, text: 'old question', createdAt: 100 },
      { sourceItemId: 'message-2', role: 'assistant' as const, text: 'old answer', createdAt: 101 },
    ];
    let runtime = await openHost(directory, models);
    try {
      await Promise.all([
        runtime.host.importLocalThreadHistory(binding, source, selected),
        runtime.host.importLocalThreadHistory(binding, source, selected),
      ]);
      expect(faux.state.callCount).toBe(0);
      await runtime.host.close();
      runtime = await openHost(directory, models);
      await runtime.host.importLocalThreadHistory(binding, source, selected);
      await expect(runtime.host.importLocalThreadHistory(binding, source, selected.slice(1)))
        .rejects.toThrow('different history selection');
      expect(faux.state.callCount).toBe(0);
      const reader = createLocalPiThreadHistory(async () => ({
        threadIri: binding.thread,
        scope,
        device: { readThread: async () => threadRead(await runtime.host.readLocalThread(binding)) },
      }));
      const ref = { thread_id: binding.thread };
      const first = await reader(ref, { limit: 1, order: 'asc' }, undefined);
      expect(first).toMatchObject({
        has_more: true,
        data: [{ type: 'user_message', created_at: 100, content: [{ type: 'input_text', text: 'old question' }] }],
      });
      expect(await reader(ref, { limit: 1, order: 'asc', after: first?.after }, undefined)).toMatchObject({
        has_more: false,
        data: [{ type: 'assistant_message', created_at: 101, content: [{ type: 'output_text', text: 'old answer' }] }],
      });
      const conversation = await runtime.host.readLocalThread(binding);
      expect(JSON.stringify((await conversation!.context(BACKGROUND_CONTEXT)).messages)).toContain('old answer');
      await conversation!.configure({ model: modelRef }, BACKGROUND_CONTEXT);
      faux.setResponses([fauxAssistantMessage('new answer')]);
      const continued = await runtime.host.submit(conversation!.id, {
        requestId: 'continue-import', type: 'input', content: 'new input',
      });
      expect((await runtime.host.waitForSubmission(continued)).status).toBe('done');
      expect(faux.state.callCount).toBe(1);
      expect((await reader(ref, { limit: 10, order: 'asc' }, undefined))?.data).toHaveLength(4);
    } finally {
      await runtime.host.close();
    }
  });

  it('reopens the exact local thread conversation and isolates other threads and device scopes', async () => {
    const { faux, models, modelRef } = createFauxModels();
    const directory = freshDir('local-thread-conversation');
    const binding = {
      scopeKey: 'fixture-owner-pod-device',
      thread: 'https://pod.example/chat/index.ttl#first',
      workspace: 'https://pod.example/work/',
      runner: 'pi:pi',
    };
    let runtime = await openHost(directory, models);
    try {
      const [first, replay] = await Promise.all([
        runtime.host.conversationForLocalThread(binding),
        runtime.host.conversationForLocalThread(binding),
      ]);
      expect(replay.id).toBe(first.id);
      expect((await runtime.host.conversationForLocalThread({
        ...binding, thread: 'https://pod.example/chat/index.ttl#second',
      })).id).not.toBe(first.id);
      expect((await runtime.host.conversationForLocalThread({
        ...binding, scopeKey: 'different-device',
      })).id).not.toBe(first.id);
      await first.configure({ model: modelRef }, BACKGROUND_CONTEXT);
      faux.setResponses([fauxAssistantMessage('original conversation result')]);
      const original = await runtime.host.submit(first.id, {
        type: 'input', requestId: 'first-run', content: 'original input',
      });
      expect((await runtime.host.waitForSubmission(original)).status).toBe('done');
      await runtime.host.close();
      runtime = await openHost(directory, models);
      const reopened = await runtime.host.conversationForLocalThread(binding);
      expect(reopened.id).toBe(first.id);
      faux.setResponses([fauxAssistantMessage('continued conversation result')]);
      const continued = await runtime.host.submit(reopened.id, {
        type: 'input', requestId: 'second-run', content: 'follow-up input',
      });
      expect((await runtime.host.waitForSubmission(continued)).status).toBe('done');
      const transcript = await reopened.entries({ order: 'ascending' }, 30, undefined, BACKGROUND_CONTEXT);
      expect(JSON.stringify(transcript.items)).toContain('original conversation result');
      expect(JSON.stringify(transcript.items)).toContain('continued conversation result');
      const viewer = await openHost(directory, models);
      try {
        expect(viewer.mode).toBe('readonly');
        const visible = await viewer.host.readLocalThread(binding);
        expect(visible?.id).toBe(first.id);
        const items = await visible!.entries({ order: 'ascending' }, 30, undefined, BACKGROUND_CONTEXT);
        expect(JSON.stringify(items.items)).toContain('continued conversation result');
        const localItems = createLocalPiThreadHistory(async thread => ({
          threadIri: thread.thread_id,
          scope: { webId: 'https://pod.example/profile#me', podIri: 'https://pod.example/', deviceId: 'fixture-device' },
          device: {
            async readThread(threadIri) {
              if (threadIri !== binding.thread) return undefined;
              return threadRead(await viewer.host.readLocalThread(binding));
            },
          },
        }));
        const ref = { thread_id: binding.thread };
        const latest = await localItems(ref, { order: 'desc', limit: 1 }, undefined);
        expect(latest).toMatchObject({
          has_more: true,
          after: expect.any(String),
          data: [{ type: 'assistant_message', content: [{ type: 'output_text', text: 'continued conversation result' }] }],
        });
        await expect(localItems(ref, { order: 'desc', limit: 2, after: latest?.after }, undefined)).resolves.toMatchObject({
          has_more: true,
          data: [
            { type: 'user_message', content: [{ type: 'input_text', text: 'follow-up input' }] },
            { type: 'assistant_message', content: [{ type: 'output_text', text: 'original conversation result' }] },
          ],
        });
        await expect(viewer.host.readLocalThread({
          ...binding, thread: 'https://pod.example/chat/index.ttl#unknown',
        })).resolves.toBeUndefined();
        expect(faux.state.callCount).toBe(2);
      } finally {
        await viewer.host.close();
      }
      await expect(runtime.host.conversationForLocalThread({ ...binding, runner: 'acp:agy' }))
        .rejects.toThrow('another workspace or execution runtime');
    } finally {
      await runtime.host.close();
    }
  });

  it('persists a real SQLite submission and reopens it by stable requestId', async () => {
    const dir = freshDir('reopen');
    const { faux, models, modelRef } = createFauxModels();
    const first = await openHost(dir, models);
    expect(first.mode).toBe('writer');
    const conversation = await seedConversation(first.host, modelRef);

    faux.setResponses([fauxAssistantMessage('answer one')]);
    const submission = await first.host.submit(conversation.id, {
      type: 'input',
      requestId: 'run-42-attempt-1',
      content: 'hello',
    });
    const settled = await first.host.waitForSubmission(submission);
    expect(settled.status).toBe('done');
    expect(faux.state.callCount).toBe(1);
    await first.host.close();

    // A fresh process state: the same directory, a new Harness instance.
    const second = await openHost(dir, models);
    const existing = await second.host.findSubmission(conversation.id, 'run-42-attempt-1');
    expect(existing?.id).toBe(submission.id);
    const again = await second.host.submit(conversation.id, {
      type: 'input',
      requestId: 'run-42-attempt-1',
      content: 'hello',
    });
    expect(again.id).toBe(submission.id);
    // Re-delivery must not start another model request.
    expect(faux.state.callCount).toBe(1);
    await second.host.close();
  });

  it('refuses a second writer through the OS guard and keeps the guard file', async () => {
    const dir = freshDir('lock');
    const { models, modelRef } = createFauxModels();
    const first = await openHost(dir, models);
    const conversation = await seedConversation(first.host, modelRef);
    expect(first.mode).toBe('writer');
    const guardPath = path.join(dir, PI_DURABLE_GUARD_FILE);
    expect(await fs.readFile(guardPath).then(() => true, () => false)).toBe(true);

    // The second opener must not become a writer while the guard is live; it
    // opens a read-only snapshot instead and cannot write.
    const viewer = await openHost(dir, models);
    expect(viewer.mode).toBe('readonly');
    // The writer's advisory session record, not the guard, supplies the PID.
    expect(viewer.writerPid).toBe(process.pid);
    expect(JSON.parse(await fs.readFile(path.join(dir, 'writer.json'), 'utf8'))).toMatchObject({
      pid: process.pid,
    });
    await expect(viewer.host.submit(conversation.id, {
      type: 'input',
      requestId: 'reader-write',
      content: 'must not run',
    })).rejects.toThrow(/read-only/);
    await viewer.host.close();

    // Contention is real, and it is the OS lock that decides: a second
    // acquisition fails closed even in this same process.
    await expect(LocalStorageLock.acquire(dir)).rejects.toBeInstanceOf(LocalStorageLockBusyError);

    // Closing the owner releases the lock, and the guard file itself is kept.
    await first.host.close();
    expect(await fs.readFile(guardPath).then(() => true, () => false)).toBe(true);
    const takeover = await openHost(dir, models);
    expect(takeover.mode).toBe('writer');
    await takeover.host.close();
  });

  it('lets a fresh process take over only after the owner dies, with no timed eviction', async () => {
    const dir = freshDir('lock-crash');
    const { models } = createFauxModels();
    await fs.mkdir(dir, { recursive: true });
    const script = path.join(dir, 'lock-owner-child.ts');
    await fs.writeFile(script, LOCK_OWNER_CHILD_SCRIPT.replaceAll('__PROJECT_ROOT__', process.cwd()), 'utf8');

    // A real child process owns the guard and keeps running.
    const owner = spawn(childRuntime(), [script, dir], {
      cwd: process.cwd(),
      env: { ...process.env, TMPDIR: path.join(ROOT, 'tmp') },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let ownerOut = '';
    let ownerErr = '';
    owner.stdout.on('data', (chunk) => { ownerOut += String(chunk); });
    owner.stderr.on('data', (chunk) => { ownerErr += String(chunk); });
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      owner.once('close', (code, signal) => resolve({ code, signal }));
    });
    try {
      await waitFor(async () => ownerOut.includes('GUARD-HELD'), 30_000);
      expect(ownerOut).toContain(`GUARD-HELD ${PI_DURABLE_GUARD_FILE}`);
      expect(owner.exitCode).toBeNull();
      expect(owner.signalCode).toBeNull();

      // The live owner blocks writer mode in this process: no timeout, no PID
      // probe. The viewer reports the owner's advertised PID for display only.
      const blocked = await openHost(dir, models);
      expect(blocked.mode).toBe('readonly');
      expect(blocked.writerPid).toBe(owner.pid);
      await blocked.host.close();
      await expect(LocalStorageLock.acquire(dir)).rejects.toBeInstanceOf(LocalStorageLockBusyError);

      // A stale advisory record changes nothing: ownership is the OS lock, so a
      // dead PID here is never read as permission to take over.
      await fs.writeFile(path.join(dir, 'writer.json'), JSON.stringify({ pid: 999_999, startedAt: 1 }), 'utf8');
      const staleRecordView = await openHost(dir, models);
      try {
        expect(staleRecordView.mode).toBe('readonly');
      } finally {
        await staleRecordView.host.close();
      }

      // Kill the owner outright: the OS drops its lock, so a new writer takes over.
      expect(owner.kill('SIGKILL')).toBe(true);
      expect(await exited).toEqual({ code: null, signal: 'SIGKILL' });
      const takeover = await openHost(dir, models);
      expect(takeover.mode).toBe('writer');
      await takeover.host.close();
    } finally {
      owner.kill('SIGKILL');
      await exited;
      if (ownerErr.trim()) {
        expect(ownerErr).not.toContain('GUARD-HELD');
      }
    }
  }, 60_000);

  it('releases the guard when the session cannot open', async () => {
    const dir = freshDir('failed-open');
    const { models } = createFauxModels();
    // A real runtime database first, so the failure below is the open itself.
    const seed = await openHost(dir, models);
    await seed.host.close();

    // Hiding the database behind a directory makes the storage open fail after
    // the guard was already taken.
    const databasePath = path.join(dir, 'runtime.sqlite');
    const hidden = path.join(dir, 'runtime.sqlite.real');
    await fs.rename(databasePath, hidden);
    await fs.mkdir(databasePath);
    try {
      await expect(openHost(dir, models)).rejects.toThrow();
    } finally {
      await fs.rmdir(databasePath);
      await fs.rename(hidden, databasePath);
    }

    // A separate process can take the guard: a leaked lock would refuse it.
    expect(await runBunProbe(dir)).toBe(0);
    const takeover = await openHost(dir, models);
    expect(takeover.mode).toBe('writer');
    await takeover.host.close();
  });

  it('shares one on-disk guard between Node and Bun', async () => {
    // Node's `node:sqlite` is the runtime the repository SQLite factory picks
    // under Node; older Node releases lack it, so the Node half is skipped
    // explicitly rather than silently passing.
    const nodeSqlite = process.getBuiltinModule('node:sqlite' as string) as unknown;
    if (!nodeSqlite) {
      console.warn('[pi-durable guard] skipped: this Node has no node:sqlite');
      return;
    }
    const dir = freshDir('lock-cross-runtime');
    await fs.mkdir(dir, { recursive: true });
    const source = path.join(dir, 'node-owner.ts');
    await fs.writeFile(source, NODE_GUARD_OWNER_SCRIPT.replaceAll('__PROJECT_ROOT__', process.cwd()), 'utf8');
    // Node cannot execute the repository's TypeScript directly (parameter
    // properties need full transform), so the fixture is bundled first.
    const bundle = path.join(dir, 'node-owner.mjs');
    await build({
      entryPoints: [source],
      bundle: true,
      platform: 'node',
      format: 'esm',
      packages: 'external',
      outfile: bundle,
      logLevel: 'silent',
    });

    const owner = spawn(process.execPath, [bundle, dir], {
      cwd: process.cwd(),
      env: { ...process.env, TMPDIR: path.join(ROOT, 'tmp') },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let ownerOut = '';
    let ownerErr = '';
    owner.stdout.on('data', (chunk) => { ownerOut += String(chunk); });
    owner.stderr.on('data', (chunk) => { ownerErr += String(chunk); });
    const exited = new Promise<number | null>((resolve) => owner.on('exit', (code) => resolve(code)));
    try {
      await waitFor(async () => ownerOut.includes('GUARD-HELD'), 30_000);
      // The same guard file refuses Bun while Node owns it.
      const bunProbe = await runBunProbe(dir);
      expect(bunProbe).toBe(20);
      // After the Node owner is killed, Bun acquires the very same guard and
      // opens the runtime database as the new writer.
      owner.kill('SIGKILL');
      expect(await exited).toBeNull();
      const takeover = await runBunProbe(dir, 'writer');
      expect(takeover).toBe(0);
    } finally {
      owner.kill('SIGKILL');
      if (ownerErr.trim() && !ownerOut.includes('GUARD-HELD')) {
        throw new Error(`Node guard owner failed: ${ownerErr}`);
      }
    }
  }, 90_000);

  it('delivers an approval once, reports a duplicate, and redelivers after reconnect', async () => {
    const dir = freshDir('approval');
    const { faux, models, modelRef } = createFauxModels();
    let hostResult = await openHost(dir, models);
    const conversation = await seedConversation(hostResult.host, modelRef);

    // The model asks for approval; the tool parks on the approval signal.
    faux.setResponses([fauxAssistantMessage(parkCall('approval-1', 'attempt-1'), { stopReason: 'toolUse' })]);
    const submission = await hostResult.host.submit(conversation.id, {
      type: 'input',
      requestId: 'approval-run',
      content: 'write the note',
    });
    await waitForParked(hostResult.host, 1);

    const approval = {
      approvalId: 'approval-1', attemptId: 'attempt-1', decision: { outcome: 'approved' as const },
    };
    await expect(hostResult.host.redeliverApprovals({
      conversationId: conversation.id,
      attemptId: 'attempt-1',
      feed: { listDecided: async () => [approval] },
      receipts: {
        writeDeliveryReceipt: async receipt => {
          expect(receipt.status).toBe('delivered');
          throw new Error('fixture lost the Pod acknowledgement');
        },
      },
    })).rejects.toThrow('lost the Pod acknowledgement');
    // A replay of the same decision is durable but runs nothing again.
    const duplicate = await hostResult.host.deliverApproval({
      conversationId: conversation.id,
      approvalId: 'approval-1',
      attemptId: 'attempt-1',
      decision: { outcome: 'approved' },
    });
    expect(duplicate.status).toBe('duplicate');
    expect(await hostResult.host.deliverApproval({
      conversationId: conversation.id, ...approval, decision: { outcome: 'rejected' },
    })).toEqual({ status: 'invalid_decision' });

    faux.setResponses([fauxAssistantMessage('done')]);
    const settled = await hostResult.host.waitForSubmission(submission);
    expect(settled.status).toBe('done');
    // The replayed decision appended no second tool result: the call ran once.
    expect(await countToolResults(conversation)).toBe(1);
    await hostResult.host.close();

    // Reconnect: the decided approval is re-read from the Pod feed.
    hostResult = await openHost(dir, models);
    const receipts: string[] = [];
    const results = await hostResult.host.redeliverApprovals({
      conversationId: conversation.id,
      attemptId: 'attempt-1',
      feed: {
        listDecided: async () => [{
          approvalId: 'approval-1',
          attemptId: 'attempt-1',
          decision: { outcome: 'approved' },
        }],
      },
      receipts: {
        writeDeliveryReceipt: async (receipt) => {
          receipts.push(`${receipt.approvalId}:${receipt.status}`);
        },
      },
    });
    // The consumed signal and its receipt committed together before the outage.
    expect(results[0]?.status).toBe('duplicate');
    expect(receipts).toEqual(['approval-1:duplicate']);
    await hostResult.host.close();
  });

  it('ignores an approval from a different attempt even when the feed returns it', async () => {
    const { faux, models, modelRef } = createFauxModels();
    const { host } = await openHost(freshDir('approval-mixed-feed'), models);
    try {
      const conversation = await seedConversation(host, modelRef);
      faux.setResponses([fauxAssistantMessage(parkCall('approval-1', 'current'), { stopReason: 'toolUse' })]);
      const submission = await host.submit(conversation.id, { type: 'input', requestId: 'mixed-feed', content: 'go' });
      await waitForParked(host, 1);
      expect(await host.redeliverApprovals({
        conversationId: conversation.id, attemptId: 'current',
        feed: { listDecided: async () => [{
          approvalId: 'approval-1', attemptId: 'previous', decision: { outcome: 'approved' },
        }] },
        receipts: { writeDeliveryReceipt: async () => { throw new Error('unexpected receipt for old attempt'); } },
      })).toEqual([]);
      await waitForParked(host, 1);
      faux.setResponses([fauxAssistantMessage('denied')]);
      expect(await host.deliverApproval({
        conversationId: conversation.id, approvalId: 'approval-1', attemptId: 'current', decision: { outcome: 'rejected' },
      })).toEqual({ status: 'delivered' });
      expect((await host.waitForSubmission(submission)).status).toBe('done');
      expect(await countToolResults(conversation)).toBe(1);
    } finally {
      await host.close();
    }
  });

  it('observes waiting, queued, cancelled, and completed by exact native submission', async () => {
    const { faux, models, modelRef } = createFauxModels();
    const { host } = await openHost(freshDir('submission-observation'), models);
    let watcher: Awaited<ReturnType<PiDurableHarnessHost['watchProjection']>> | undefined;
    try {
      const conversation = await seedConversation(host, modelRef);
      faux.setResponses([fauxAssistantMessage(parkCall('approval-first', 'attempt-first'), { stopReason: 'toolUse' })]);
      const first = await host.submit(conversation.id, { type: 'input', requestId: 'projection-first', content: 'first' });
      await waitForParked(host, 1);
      const second = await host.submit(conversation.id, {
        type: 'input', requestId: 'projection-second', content: 'second', whenBusy: 'followUp',
      });
      const bind = (requestId: string, submissionId: number) => ({ conversationId: conversation.id, requestId, submissionId });
      const firstBinding = bind('projection-first', first.id);
      const secondBinding = bind('projection-second', second.id);
      expect(await host.observeRunSubmission(firstBinding)).toMatchObject({ status: 'waiting_input', startedAt: expect.any(Number) });
      expect(await host.observeRunSubmission(secondBinding)).toEqual({ status: 'queued' });
      const observed: string[] = [];
      watcher = await host.watchProjection(async () => {
        observed.push((await host.observeRunSubmission(firstBinding)).status);
      });
      expect(observed).toEqual(['waiting_input']);
      await expect(host.observeRunSubmission(bind('projection-first', second.id))).rejects.toThrow('does not match');
      expect(await host.cancelRunSubmission(secondBinding)).toBe('requested');
      expect(await host.observeRunSubmission(secondBinding)).toEqual({ status: 'cancelled' });
      expect(await host.cancelRunSubmission(secondBinding)).toBe('settled');

      faux.setResponses([fauxAssistantMessage('done')]);
      expect(await host.deliverApproval({
        conversationId: conversation.id, approvalId: 'approval-first', attemptId: 'attempt-first',
        decision: { outcome: 'approved' },
      })).toEqual({ status: 'delivered' });
      expect((await host.waitForSubmission(first)).status).toBe('done');
      expect(await host.observeRunSubmission(firstBinding)).toEqual({ status: 'completed' });
      await waitFor(async () => observed.includes('completed'), 5_000);
    } finally {
      await watcher?.stop();
      await host.close();
    }
  });

  it('stops the exact active generation after reopening and preserves the queued follow-up', async () => {
    const { faux, models, modelRef } = createFauxModels();
    const dir = freshDir('cancel-owned-generation');
    let opened = await openHost(dir, models);
    try {
      const conversation = await seedConversation(opened.host, modelRef);
      faux.setResponses([fauxAssistantMessage(parkCall('approval-cancel', 'attempt-cancel'), { stopReason: 'toolUse' })]);
      const active = await opened.host.submit(conversation.id, { type: 'input', requestId: 'cancel-active', content: 'first' });
      await waitForParked(opened.host, 1);
      const queued = await opened.host.submit(conversation.id, {
        type: 'input', requestId: 'keep-follow-up', content: 'follow-up', whenBusy: 'followUp',
      });
      const binding = { conversationId: conversation.id, requestId: 'cancel-active', submissionId: active.id };
      const queuedBinding = { conversationId: conversation.id, requestId: 'keep-follow-up', submissionId: queued.id };
      await opened.host.close();
      const calls = faux.state.callCount;
      faux.setResponses([fauxAssistantMessage('follow-up answered')]);
      opened = await openHost(dir, models);
      await expect(opened.host.cancelRunSubmission({ ...binding, submissionId: queued.id })).rejects.toThrow('does not match');
      expect(await opened.host.cancelRunSubmission(binding)).toBe('requested');
      await waitFor(async () => (await opened.host.observeRunSubmission(binding)).status === 'cancelled', 5_000);
      expect(await opened.host.observeRunSubmission(queuedBinding)).toEqual({ status: 'queued' });
      expect(faux.state.callCount).toBe(calls);
      await opened.host.submit(conversation.id, { type: 'continue', requestId: 'continue-follow-up' });
      const followUp = await opened.host.findSubmission(conversation.id, 'keep-follow-up');
      expect((await opened.host.waitForSubmission(followUp!)).status).toBe('done');
      expect(await opened.host.cancelRunSubmission(binding)).toBe('settled');
      expect(faux.state.callCount - calls).toBe(1);
    } finally {
      await opened.host.close();
    }
  });

  it('ends at the original approval deadline without parking the call again', async () => {
    const { faux, models, modelRef } = createFauxModels();
    const { host } = await openHost(freshDir('approval-expiry'), models);
    try {
      const conversation = await seedConversation(host, modelRef);
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall('request_approval', {
          approvalId: 'expiring', attemptId: 'current', target: 'pod://notes/a.ttl',
          action: 'write', risk: 'medium', description: 'fixture', expiresAt: Date.now() + 450,
        }), { stopReason: 'toolUse' }),
        fauxAssistantMessage('no approval'),
      ]);
      const submission = await host.submit(conversation.id, { type: 'input', requestId: 'expiring', content: 'go' });
      await waitForParked(host, 1);
      expect((await host.waitForSubmission(submission)).status).toBe('done');
      const page = await conversation.entries({ order: 'ascending' }, 30, undefined, BACKGROUND_CONTEXT);
      const results = page.items.filter(entry => entry.kind === 'pi.tool-result');
      expect(results).toHaveLength(1);
      expect(JSON.stringify(results[0])).toContain('expiring:expired');
      expect(await host.waitingTasks()).toHaveLength(0);
    } finally {
      await host.close();
    }
  });

  it('rejects an approval that belongs to another logical conversation', async () => {
    const dir = freshDir('approval-conversation');
    const { faux, models, modelRef } = createFauxModels();
    const opened = await openHost(dir, models);
    const first = await seedConversation(opened.host, modelRef);
    const second = await createSiblingConversation(opened.host, modelRef);

    faux.setResponses([fauxAssistantMessage(parkCall('approval-1', 'attempt-1'), { stopReason: 'toolUse' })]);
    await opened.host.submit(first.id, { type: 'input', requestId: 'first-run', content: 'go' });
    await waitForParked(opened.host, 1);

    // Same approval id, same attempt, but the wrong conversation: nothing is sent.
    const mismatched = await opened.host.deliverApproval({
      conversationId: second.id,
      approvalId: 'approval-1',
      attemptId: 'attempt-1',
      decision: { outcome: 'approved' },
    });
    expect(mismatched).toEqual({ status: 'unknown_approval' });
    // An id that exists nowhere is refused the same way.
    const unknown = await opened.host.deliverApproval({
      conversationId: first.id,
      approvalId: 'approval-does-not-exist',
      attemptId: 'attempt-1',
      decision: { outcome: 'approved' },
    });
    expect(unknown).toEqual({ status: 'unknown_approval' });
    // The genuine delivery still reaches the parked task after the refusals.
    const delivered = await opened.host.deliverApproval({
      conversationId: first.id,
      approvalId: 'approval-1',
      attemptId: 'attempt-1',
      decision: { outcome: 'approved' },
    });
    expect(delivered).toEqual({ status: 'delivered' });
    await opened.host.close();
  });

  it('refuses an approval decided for a replaced execution attempt', async () => {
    const dir = freshDir('approval-attempt');
    const { faux, models, modelRef } = createFauxModels();
    const opened = await openHost(dir, models);
    const conversation = await seedConversation(opened.host, modelRef);

    faux.setResponses([fauxAssistantMessage(parkCall('approval-1', 'attempt-1'), { stopReason: 'toolUse' })]);
    await opened.host.submit(conversation.id, { type: 'input', requestId: 'attempt-run', content: 'go' });
    await waitForParked(opened.host, 1);

    // The approval says attempt-2, but the park recorded attempt-1.
    const stale = await opened.host.deliverApproval({
      conversationId: conversation.id,
      approvalId: 'approval-1',
      attemptId: 'attempt-2',
      decision: { outcome: 'approved' },
    });
    expect(stale).toEqual({ status: 'stale_attempt', boundAttemptId: 'attempt-1' });
    // The gate is untouched, so the exact attempt still reaches it.
    expect(await opened.host.waitingTasks()).toHaveLength(1);
    const delivered = await opened.host.deliverApproval({
      conversationId: conversation.id,
      approvalId: 'approval-1',
      attemptId: 'attempt-1',
      decision: { outcome: 'approved' },
    });
    expect(delivered).toEqual({ status: 'delivered' });
    await opened.host.close();
  });

  it('refuses an approval id claimed by two live gates of one conversation', async () => {
    const dir = freshDir('approval-ambiguous');
    const { faux, models, modelRef } = createFauxModels();
    const opened = await openHost(dir, models);
    const conversation = await seedConversation(opened.host, modelRef);

    // Two calls in one round ask under the same id: either signal could
    // complete the wrong action, so neither is sent.
    faux.setResponses([fauxAssistantMessage(
      [parkCall('approval-1', 'attempt-1'), parkCall('approval-1', 'attempt-1')],
      { stopReason: 'toolUse' },
    )]);
    await opened.host.submit(conversation.id, { type: 'input', requestId: 'ambiguous-run', content: 'go' });
    await waitForParked(opened.host, 2);

    const ambiguous = await opened.host.deliverApproval({
      conversationId: conversation.id,
      approvalId: 'approval-1',
      attemptId: 'attempt-1',
      decision: { outcome: 'approved' },
    });
    expect(ambiguous).toEqual({ status: 'ambiguous_approval', boundAttemptId: 'attempt-1' });
    // Refused, not delivered: both calls still wait.
    expect(await opened.host.waitingTasks()).toHaveLength(2);
    await opened.host.close();
  });

  it('takes over the storage after the writer process is gone and resumes from the checkpoint', async () => {
    const dir = freshDir('takeover');
    const { models } = createFauxModels();
    // A child owns the guard and exits from inside a tool without releasing it.
    const script = path.join(dir, 'owner-child.ts');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      script,
      OWNER_CHILD_SCRIPT.replaceAll('__PROJECT_ROOT__', process.cwd()),
      'utf8',
    );
    expect(await runChild(script, dir, path.join(dir, 'effect.count'))).toBe(7);

    // The dead owner's guard was released by the OS: the next opener takes over
    // and resumes the interrupted task from its committed checkpoint.
    const recoveryTool = defineDurableTool({
      name: 'shell_write',
      description: 'write an external resource',
      parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
      async execute() {
        throw new Error('the crashed tool must not be executed again');
      },
    }, { policy: 'unverifiable' });
    const takeover = await PiDurableHarnessHost.open({
      storageDir: dir,
      models,
      registry: createRegistry(),
      tools: [recoveryTool, requestApprovalTool],
      settings: { restartLimit: 3 },
    }, BACKGROUND_CONTEXT);
    expect(takeover.mode).toBe('writer');
    await waitFor(async () => {
      const tasks = await takeover.host.waitingTasks();
      return tasks.some((task) => task.kind === 'pi.tool' && task.phase === 'parked');
    }, 10_000);
    await takeover.host.close();
  }, 60_000);

  it('projects watch() revisions to a Pod sink without replaying an equal revision', async () => {
    const dir = freshDir('watch');
    const { faux, models, modelRef } = createFauxModels();
    const opened = await openHost(dir, models);
    const conversation = await seedConversation(opened.host, modelRef);
    const seen: string[] = [];
    const projection = await opened.host.watchProjection((value) => {
      seen.push(`${value.revision}:${value.status}`);
    }, { conversationId: conversation.id });
    // The watch never invokes its listener inline; the first value arrives on a later tick.
    await waitFor(async () => seen.length > 0, 5_000);

    faux.setResponses([fauxAssistantMessage('first answer')]);
    const submission = await opened.host.submit(conversation.id, {
      type: 'input',
      requestId: 'watch-run',
      content: 'go',
    });
    await opened.host.waitForSubmission(submission);
    await waitFor(async () => seen.some((entry) => entry.endsWith(':idle')), 5_000);

    // Each delivered revision is unique and monotonic; the sink never sees a repeat.
    const revisions = seen.map((entry) => Number(entry.split(':')[0]));
    expect(new Set(revisions).size).toBe(revisions.length);
    expect(revisions).toEqual([...revisions].sort((a, b) => a - b));
    expect(revisions.at(-1)).toBe(projection.revision());
    await projection.stop();
    await opened.host.close();
  });

  it('parks an unverifiable tool after a real process crash instead of rerunning it', async () => {
    const dir = freshDir('tool-recovery');
    await fs.mkdir(dir, { recursive: true });
    const counter = path.join(dir, 'effect.count');
    const script = path.join(dir, 'crash-child.ts');
    await fs.writeFile(
      script,
      CRASH_CHILD_SCRIPT.replaceAll('__PROJECT_ROOT__', process.cwd()),
      'utf8',
    );

    // The child runs a real harness and a real SQLite file, then exits from
    // inside the tool: the durable intent exists, the result does not.
    const code = await runChild(script, dir, counter);
    expect(code).toBe(9);
    expect(await readCounter(counter)).toBe(1);

    const { models, modelRef } = createFauxModels();
    // The recovery run resolves the tool by name; it must never reach its body.
    const recoveryTool = defineDurableTool({
      name: 'shell_write',
      description: 'write an external resource',
      parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
      async execute() {
        const previous = Number(await fs.readFile(counter, 'utf8').catch(() => '0'));
        await fs.writeFile(counter, String(previous + 1), 'utf8');
        return { output: [{ type: 'text', text: 'retried' }] };
      },
    }, { policy: 'unverifiable' });
    const reopened = await PiDurableHarnessHost.open({
      storageDir: dir,
      models,
      registry: createRegistry(),
      tools: [recoveryTool],
      settings: { restartLimit: 3 },
    }, BACKGROUND_CONTEXT);
    const conversation = await reopened.host.rootConversation();
    await conversation.configure({ model: modelRef }, BACKGROUND_CONTEXT);

    await waitFor(async () => {
      const inspection = await reopened.host.inspect();
      return inspection.tasks.some((task) => task.record.kind === 'pi.tool' && task.state.kind === 'sleeping');
    }, 10_000);
    // Recovery must have parked the call, not executed the effect again.
    expect(await readCounter(counter)).toBe(1);
    const inspection = await reopened.host.inspect();
    const interrupted = inspection.tasks.find((task) => task.record.kind === 'pi.tool');
    expect(interrupted?.state.kind).toBe('sleeping');

    // The user explicitly retries: one new attempt, and the effect runs once more.
    const resumed = await reopened.host.decideToolRecovery(interrupted!.record.id, 1, {
      action: 'retry',
      note: 'safe to run again',
    });
    expect(resumed === 'delivered' || resumed === 'duplicate').toBe(true);
    await waitFor(async () => (await readCounter(counter)) === 2, 10_000);
    expect(await readCounter(counter)).toBe(2);
    await reopened.host.close();
  }, 60_000);

  it('does not reuse a consumed retry decision when the explicit retry also crashes', async () => {
    const dir = freshDir('retry-crash');
    await fs.mkdir(dir, { recursive: true });
    const counter = path.join(dir, 'effect.count');
    const script = path.join(dir, 'crash-child.ts');
    await fs.writeFile(script, CRASH_CHILD_SCRIPT.replaceAll('__PROJECT_ROOT__', process.cwd()), 'utf8');
    expect(await runChild(script, dir, counter)).toBe(9);
    expect(await readCounter(counter)).toBe(1);
    expect(await runChild(script, dir, counter, 'retry')).toBe(9);
    expect(await readCounter(counter)).toBe(2);

    const { faux, models } = createFauxModels();
    const recoveryTool = defineDurableTool({
      name: 'shell_write',
      description: 'write an external resource',
      parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
      async execute() {
        await fs.writeFile(counter, '3', 'utf8');
        return { output: [{ type: 'text', text: 'unexpected third execution' }] };
      },
    }, { policy: 'unverifiable' });
    const { host } = await PiDurableHarnessHost.open({
      storageDir: dir, models, registry: createRegistry(), tools: [recoveryTool], settings: { restartLimit: 3 },
    }, BACKGROUND_CONTEXT);
    try {
      await waitForParked(host, 1);
      expect(await readCounter(counter)).toBe(2);
      expect(faux.state.callCount).toBe(0);
      const parked = (await host.inspect()).tasks.find(task => task.record.kind === 'pi.tool' && task.state.kind === 'sleeping')!;
      expect(await host.decideToolRecovery(parked.record.id, 1, { action: 'retry' })).toBe('closed');
      faux.setResponses([fauxAssistantMessage('acknowledged')]);
      expect(await host.decideToolRecovery(parked.record.id, 2, { action: 'confirm' })).toBe('delivered');
      const conversation = await host.rootConversation();
      const existing = await host.findSubmission(conversation.id, 'crash-run');
      expect(existing).toBeDefined();
      expect((await host.waitForSubmission(existing!)).status).toBe('done');
      expect(await countToolResults(conversation)).toBe(1);
      expect(await readCounter(counter)).toBe(2);
    } finally {
      await host.close();
    }
  }, 60_000);
});

const NODE_GUARD_OWNER_SCRIPT = `
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { LocalStorageLock, PI_DURABLE_GUARD_FILE } from '__PROJECT_ROOT__/src/api/runs/PiDurableStorageLock.ts';

const [dir] = process.argv.slice(2);
const lock = await LocalStorageLock.acquire(dir);
console.log('GUARD-HELD ' + PI_DURABLE_GUARD_FILE + ' ' + lock.guardPath);
setInterval(() => undefined, 1000);
`;

/** The Bun-side guard probe: exit 20 means busy, 0 means it holds the lock. */
const BUN_GUARD_PROBE_SCRIPT = `
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai';
import { fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import { createRegistry } from '@earendil-works/pi-durable';

const { LocalStorageLock, LocalStorageLockBusyError } = await import(
  '__PROJECT_ROOT__/src/api/runs/PiDurableStorageLock.ts'
);
const { PiDurableHarnessHost } = await import('__PROJECT_ROOT__/src/api/runs/PiDurableHarnessHost.ts');
const [dir, mode] = process.argv.slice(2);
if (mode === 'writer') {
  // The real Bun opener: it must take the guard the dead Node owner left and
  // then open the runtime database itself as the writer.
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  try {
    const opened = await PiDurableHarnessHost.open({
      storageDir: dir,
      models,
      registry: createRegistry(),
      settings: { restartLimit: 3 },
    }, BACKGROUND_CONTEXT);
    if (opened.mode !== 'writer') {
      console.error('expected writer mode after takeover');
      process.exit(23);
    }
    await opened.host.close();
    process.exit(0);
  } catch (error) {
    console.error(error);
    process.exit(21);
  }
}
try {
  const lock = await LocalStorageLock.acquire(dir);
  await lock.release();
  process.exit(0);
} catch (error) {
  if (error instanceof LocalStorageLockBusyError) {
    process.exit(20);
  }
  console.error(error);
  process.exit(21);
}
`;

const LOCK_OWNER_CHILD_SCRIPT = `
import { createModels } from '@earendil-works/pi-ai';
import { fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import {
  createRegistry,
  type Conversation,
  type Harness,
} from '@earendil-works/pi-durable';
import { PiDurableHarnessHost } from '__PROJECT_ROOT__/src/api/runs/PiDurableHarnessHost.ts';
import { PI_DURABLE_GUARD_FILE } from '__PROJECT_ROOT__/src/api/runs/PiDurableStorageLock.ts';

const [dir] = process.argv.slice(2);
const faux = fauxProvider();
const models = createModels();
models.setProvider(faux.provider);
const opened = await PiDurableHarnessHost.open({
  storageDir: dir,
  models,
  registry: createRegistry(),
  settings: { restartLimit: 3 },
}, BACKGROUND_CONTEXT);
if (opened.mode !== 'writer') {
  console.error('child failed to become the writer');
  process.exit(11);
}
// Keep the host reachable, like the installed device's close callback does.
// Otherwise Bun can collect its SQLite guard while an empty interval keeps
// the child process alive. Force collection before announcing ownership.
const host = opened.host;
setInterval(() => {
  if (!host.isWriter) throw new Error('fixture lost its writer');
}, 1000);
Bun.gc(true);
console.log('GUARD-HELD ' + PI_DURABLE_GUARD_FILE);
`;

const CRASH_CHILD_SCRIPT = `
import { promises as fs } from 'node:fs';
import { createModels } from '@earendil-works/pi-ai';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createRegistry, defineTool } from '@earendil-works/pi-durable';
import { PiDurableHarnessHost } from '__PROJECT_ROOT__/src/api/runs/PiDurableHarnessHost.ts';
import { defineDurableTool } from '__PROJECT_ROOT__/src/api/runs/PiDurableToolRecovery.ts';

const [dir, counter, mode] = process.argv.slice(2);
const faux = fauxProvider();
const models = createModels();
models.setProvider(faux.provider);
const model = faux.getModel();
const effect = defineDurableTool(defineTool({
  name: 'shell_write',
  description: 'write an external resource',
  parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
  async execute() {
    const previous = Number(await fs.readFile(counter, 'utf8').catch(() => '0'));
    await fs.writeFile(counter, String(previous + 1), 'utf8');
    process.exit(9);
  },
}), { policy: 'unverifiable' });
const opened = await PiDurableHarnessHost.open({
  storageDir: dir,
  models,
  registry: createRegistry(),
  tools: [effect],
  settings: { restartLimit: 3 },
}, BACKGROUND_CONTEXT);
const conversation = await opened.host.rootConversation();
await conversation.configure({ model: { provider: model.provider, modelId: model.id } }, BACKGROUND_CONTEXT);
if (mode === 'retry') {
  for (let i = 0; i < 200; i++) {
    const parked = (await opened.host.inspect()).tasks.find(task => task.record.kind === 'pi.tool' && task.state.kind === 'sleeping');
    if (parked) {
      if (await opened.host.decideToolRecovery(parked.record.id, 1, { action: 'retry' }) !== 'delivered') process.exit(8);
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
} else {
  faux.setResponses([fauxAssistantMessage(fauxToolCall('shell_write', { value: 'x' }), { stopReason: 'toolUse' })]);
  await opened.host.submit(conversation.id, { type: 'input', requestId: 'crash-run', content: 'write it' });
}
await new Promise((resolve) => setTimeout(resolve, 5000));
process.exit(8);
`;

const OWNER_CHILD_SCRIPT = `
import { promises as fs } from 'node:fs';
import { createModels } from '@earendil-works/pi-ai';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createRegistry, defineTool } from '@earendil-works/pi-durable';
import { PiDurableHarnessHost } from '__PROJECT_ROOT__/src/api/runs/PiDurableHarnessHost.ts';
import { defineDurableTool } from '__PROJECT_ROOT__/src/api/runs/PiDurableToolRecovery.ts';

const [dir, counter] = process.argv.slice(2);
const faux = fauxProvider();
const models = createModels();
models.setProvider(faux.provider);
const model = faux.getModel();
const effect = defineDurableTool(defineTool({
  name: 'shell_write',
  description: 'write an external resource',
  parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
  async execute() {
    const previous = Number(await fs.readFile(counter, 'utf8').catch(() => '0'));
    await fs.writeFile(counter, String(previous + 1), 'utf8');
    // Exit without close(): the lock and the running task survive on disk.
    process.exit(7);
  },
}), { policy: 'unverifiable' });
const opened = await PiDurableHarnessHost.open({
  storageDir: dir,
  models,
  registry: createRegistry(),
  tools: [effect],
  settings: { restartLimit: 3 },
}, BACKGROUND_CONTEXT);
const conversation = await opened.host.rootConversation();
await conversation.configure({ model: { provider: model.provider, modelId: model.id } }, BACKGROUND_CONTEXT);
faux.setResponses([fauxAssistantMessage(fauxToolCall('shell_write', { value: 'x' }), { stopReason: 'toolUse' })]);
await opened.host.submit(conversation.id, { type: 'input', requestId: 'owner-run', content: 'write it' });
await new Promise((resolve) => setTimeout(resolve, 5000));
process.exit(6);
`;

async function runChild(script: string, dir: string, counter: string, mode?: 'retry'): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(childRuntime(), [script, dir, counter, ...(mode ? [mode] : [])], {
      cwd: process.cwd(),
      env: { ...process.env, TMPDIR: path.join(ROOT, 'tmp') },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 9 || code === 8 || code === 7 || code === 6 || code === 0) {
        resolve(code);
        return;
      }
      reject(new Error(`child failed (${code}): ${stderr}`));
    });
  });
}

async function waitFor(check: () => Promise<boolean>, timeoutMs: number): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await check()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('timed out waiting for condition');
}

async function readCounter(file: string): Promise<number> {
  return Number(await fs.readFile(file, 'utf8').catch(() => '0'));
}
