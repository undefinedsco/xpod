import { afterAll, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { createModels } from '@earendil-works/pi-ai';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createRegistry } from '@earendil-works/pi-durable';
import { PiDurableHarnessHost } from '../../src/api/runs/PiDurableHarnessHost';
import {
  LocalStorageLock,
  LocalStorageLockBusyError,
  PI_DURABLE_GUARD_FILE,
} from '../../src/api/runs/PiDurableStorageLock';

/**
 * The guard is one on-disk SQLite file, so the same test proves the Bun side of
 * the cross-runtime contract `tests/service/PiDurableHarnessHost.service.test.ts`
 * proves with a Node owner: Bun fails closed while a writer lives, and takes
 * over the very same file once that writer is gone.
 */
const ROOT = path.join(process.cwd(), '.test-data/pi-d1-guard-bun');

afterAll(async () => {
  await fs.rm(ROOT, { recursive: true, force: true });
});

describe('pi-durable single-writer guard under Bun', () => {
  test('fails closed while another process owns it and takes over after SIGKILL', async () => {
    const dir = path.join(ROOT, 'contended');
    await fs.mkdir(dir, { recursive: true });
    const guardPath = path.join(dir, PI_DURABLE_GUARD_FILE);

    // A real second Bun process holds the guard; this test process must not.
    const holderScript = path.join(dir, 'holder.ts');
    await fs.writeFile(holderScript, HOLDER_SCRIPT.replaceAll('__PROJECT_ROOT__', process.cwd()), 'utf8');
    const holder = spawn(process.execPath, [holderScript, dir], {
      cwd: process.cwd(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let holderOut = '';
    holder.stdout.on('data', (chunk) => { holderOut += String(chunk); });
    const exited = new Promise<number | null>((resolve) => holder.on('exit', (code) => resolve(code)));

    try {
      await waitFor(async () => holderOut.includes('GUARD-HELD'), 30_000);
      // The live owner refuses this process outright, with no wait.
      const busy = await LocalStorageLock.acquire(dir).then(() => undefined, (error: unknown) => error);
      expect(busy instanceof LocalStorageLockBusyError).toBe(true);
      expect((busy as LocalStorageLockBusyError).code).toBe('PI_DURABLE_STORAGE_BUSY');

      // Killing the owner drops the OS lock; the guard file itself is kept.
      holder.kill('SIGKILL');
      expect(await exited).toBeNull();
      expect(await fs.readFile(guardPath).then(() => true, () => false)).toBe(true);

      const takeover = await LocalStorageLock.acquire(dir);
      expect(takeover.isHeld()).toBe(true);
      await takeover.release();
      // Release keeps the file: the next owner uses the same path.
      expect(await fs.readFile(guardPath).then(() => true, () => false)).toBe(true);
      const again = await LocalStorageLock.acquire(dir);
      await again.release();
    } finally {
      holder.kill('SIGKILL');
    }
  }, 60_000);

  test('opens a read-only view of a live Bun writer and reopens the same submission after takeover', async () => {
    const dir = path.join(ROOT, 'live-view');
    await fs.mkdir(dir, { recursive: true });
    const script = path.join(dir, 'writer.ts');
    await fs.writeFile(script, WRITER_CHILD_SCRIPT.replaceAll('__PROJECT_ROOT__', process.cwd()), 'utf8');
    const writer = spawn(process.execPath, [script, dir], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    writer.stdout.on('data', chunk => { out += String(chunk); });
    writer.stderr.on('data', chunk => { err += String(chunk); });
    const exited = new Promise<number | null>(resolve => writer.on('exit', resolve));
    const open = () => PiDurableHarnessHost.open({
      storageDir: dir, models: createModels(), registry: createRegistry(),
    }, BACKGROUND_CONTEXT);
    try {
      await waitFor(() => out.includes('WRITER-READY') || writer.exitCode !== null, 15_000);
      expect(err).toBe('');
      expect(out).toContain('WRITER-READY');
      expect((await fs.stat(path.join(dir, 'runtime.sqlite-wal'))).size).toBeGreaterThan(0);
      const view = await open();
      let found: number | undefined;
      try {
        expect(view.mode).toBe('readonly');
        const conversation = await view.host.rootConversation();
        const original = await view.host.findSubmission(conversation.id, 'view-request');
        expect(original).toBeDefined();
        found = original?.id;
        await expect(view.host.submit(conversation.id, {
          type: 'input', requestId: 'viewer-write', content: 'denied',
        })).rejects.toThrow();
      } finally {
        await view.host.close();
      }

      writer.kill('SIGKILL');
      expect(await exited).toBeNull();
      const owner = await open();
      try {
        expect(owner.mode).toBe('writer');
        const conversation = await owner.host.rootConversation();
        expect((await owner.host.findSubmission(conversation.id, 'view-request'))?.id).toBe(found);
        expect(await owner.host.findSubmission(conversation.id, 'viewer-write')).toBeUndefined();
      } finally {
        await owner.host.close();
      }
    } finally {
      writer.kill('SIGKILL');
      await exited;
    }
  }, 30_000);

  test('binds approval delivery to the conversation and attempt on the Bun runtime', async () => {
    const dir = path.join(ROOT, 'approval');
    await fs.mkdir(dir, { recursive: true });
    const script = path.join(dir, 'approval-child.ts');
    await fs.writeFile(script, APPROVAL_CHILD_SCRIPT.replaceAll('__PROJECT_ROOT__', process.cwd()), 'utf8');
    const child = spawn(process.execPath, [script, dir], {
      cwd: process.cwd(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += String(chunk); });
    child.stderr.on('data', (chunk) => { err += String(chunk); });
    const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
    try {
      // The child asserts every approval case itself and prints its verdicts,
      // so the Bun runtime's real harness performs the checks.
      await waitFor(async () => out.includes('APPROVAL-DONE') || out.includes('APPROVAL-FAILED'), 60_000);
      expect(err).not.toContain('APPROVAL-FAILED');
      expect(out).toContain('mismatched-conversation=unknown_approval');
      expect(out).toContain('replaced-attempt=stale_attempt:attempt-1');
      expect(out).toContain('ambiguous=ambiguous_approval');
      expect(out).toContain('delivered=delivered');
      // A replayed decision is either durable-but-waiting or already consumed;
      // what matters is that it never runs the tool a second time.
      expect(/duplicate=(duplicate|closed)/.test(out)).toBe(true);
      expect(out).toContain('tool-results=1');
      expect(out).toContain('APPROVAL-DONE');
      // The fixture closes its own host and exits; it is not killed mid-write.
      expect(await exited).toBe(0);
    } finally {
      child.kill('SIGKILL');
      if (err.trim() && !out.includes('APPROVAL-DONE')) {
        throw new Error(`approval child failed: ${err}`);
      }
    }
  }, 90_000);
});

async function waitFor(check: () => Promise<boolean> | boolean, timeoutMs: number): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await check()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('timed out waiting for condition');
}

const HOLDER_SCRIPT = `
import { LocalStorageLock, PI_DURABLE_GUARD_FILE } from '__PROJECT_ROOT__/src/api/runs/PiDurableStorageLock.ts';
const [dir] = process.argv.slice(2);
const lock = await LocalStorageLock.acquire(dir);
console.log('GUARD-HELD ' + PI_DURABLE_GUARD_FILE + ' ' + lock.guardPath);
setInterval(() => undefined, 1000);
`;

const WRITER_CHILD_SCRIPT = `
import { createModels } from '@earendil-works/pi-ai';
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createRegistry } from '@earendil-works/pi-durable';
import { PiDurableHarnessHost } from '__PROJECT_ROOT__/src/api/runs/PiDurableHarnessHost.ts';
const [dir] = process.argv.slice(2);
const faux = fauxProvider();
const models = createModels();
models.setProvider(faux.provider);
const opened = await PiDurableHarnessHost.open({
  storageDir: dir, models, registry: createRegistry(), settings: { restartLimit: 3 },
}, BACKGROUND_CONTEXT);
if (opened.mode !== 'writer') {
  console.error('child failed to become the writer');
  process.exit(11);
}
const conversation = await opened.host.rootConversation();
const model = faux.getModel();
await conversation.configure({ model: { provider: model.provider, modelId: model.id } }, BACKGROUND_CONTEXT);
faux.setResponses([fauxAssistantMessage('fixture answer')]);
const submission = await opened.host.submit(conversation.id, {
  type: 'input', requestId: 'view-request', content: 'committed fixture',
});
const result = await opened.host.waitForSubmission(submission);
if (result.status !== 'done' || faux.state.callCount !== 1) throw new Error('fixture submission failed');
console.log('WRITER-READY');
setInterval(() => undefined, 1000);
`;

const APPROVAL_CHILD_SCRIPT = `
import { createModels } from '@earendil-works/pi-ai';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createRegistry } from '@earendil-works/pi-durable';
import { PiDurableHarnessHost } from '__PROJECT_ROOT__/src/api/runs/PiDurableHarnessHost.ts';
import { requestApprovalTool } from '__PROJECT_ROOT__/src/api/runs/PiDurableToolRecovery.ts';

const [dir] = process.argv.slice(2);
const faux = fauxProvider();
const models = createModels();
models.setProvider(faux.provider);
const model = faux.getModel();
const modelRef = { provider: model.provider, modelId: model.id };
const opened = await PiDurableHarnessHost.open({
  storageDir: dir, models, registry: createRegistry(), tools: [requestApprovalTool], settings: { restartLimit: 3 },
}, BACKGROUND_CONTEXT);
if (opened.mode !== 'writer') {
  console.error('child failed to become the writer');
  process.exit(11);
}
const parkCall = (id, attempt) => fauxToolCall('request_approval', {
  approvalId: id, attemptId: attempt, target: 'pod://n/a', action: 'write', risk: 'low', description: 'x',
});
const first = await opened.host.rootConversation();
await first.configure({ model: modelRef }, BACKGROUND_CONTEXT);
const second = await opened.host.harness.createConversation(
  { ownership: { kind: 'ownerless' }, agent: { model: modelRef } }, BACKGROUND_CONTEXT,
);

faux.setResponses([fauxAssistantMessage(parkCall('approval-1', 'attempt-1'), { stopReason: 'toolUse' })]);
await opened.host.submit(first.id, { type: 'input', requestId: 'run', content: 'go' });
for (let i = 0; i < 400; i += 1) {
  if ((await opened.host.waitingTasks()).length) break;
  await new Promise((r) => setTimeout(r, 50));
}
const wrongConversation = await opened.host.deliverApproval({
  conversationId: second.id, approvalId: 'approval-1', attemptId: 'attempt-1', decision: { outcome: 'approved' },
});
console.log('mismatched-conversation=' + wrongConversation.status);
const replaced = await opened.host.deliverApproval({
  conversationId: first.id, approvalId: 'approval-1', attemptId: 'attempt-2', decision: { outcome: 'approved' },
});
console.log('replaced-attempt=' + replaced.status + ':' + replaced.boundAttemptId);
const delivered = await opened.host.deliverApproval({
  conversationId: first.id, approvalId: 'approval-1', attemptId: 'attempt-1', decision: { outcome: 'approved' },
});
console.log('delivered=' + delivered.status);
const duplicate = await opened.host.deliverApproval({
  conversationId: first.id, approvalId: 'approval-1', attemptId: 'attempt-1', decision: { outcome: 'approved' },
});
console.log('duplicate=' + duplicate.status);

faux.setResponses([fauxAssistantMessage('done')]);
await first.waitForIdle(BACKGROUND_CONTEXT);
const entries = await first.entries({ order: 'ascending' }, 200, undefined, BACKGROUND_CONTEXT);
console.log('tool-results=' + entries.items.filter((entry) => entry.kind === 'pi.tool-result').length);

// A second conversation parks two calls under one approval id: neither is sent.
faux.setResponses([fauxAssistantMessage([
  fauxToolCall('request_approval', { approvalId: 'approval-9', attemptId: 'attempt-9', target: 'pod://b', action: 'write', risk: 'low', description: 'y' }),
  fauxToolCall('request_approval', { approvalId: 'approval-9', attemptId: 'attempt-9', target: 'pod://b', action: 'write', risk: 'low', description: 'y' }),
], { stopReason: 'toolUse' })]);
await opened.host.submit(second.id, { type: 'input', requestId: 'run-2', content: 'go' });
for (let i = 0; i < 400; i += 1) {
  if ((await opened.host.waitingTasks()).length >= 2) break;
  await new Promise((r) => setTimeout(r, 50));
}
const ambiguous = await opened.host.deliverApproval({
  conversationId: second.id, approvalId: 'approval-9', attemptId: 'attempt-9', decision: { outcome: 'approved' },
});
console.log('ambiguous=' + ambiguous.status);
console.log('APPROVAL-DONE');
await opened.host.close();
process.exit(0);
`;
