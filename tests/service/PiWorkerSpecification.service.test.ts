import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels, type ToolResultMessage, type TranscriptContext } from '@earendil-works/pi-ai';
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseStep } from '@earendil-works/pi-ai/providers/faux';
import {
  acknowledgeSpecification, isSpecificationAcknowledged, observeSpecification,
  type RunSpecification, type SpecificationVersion,
} from '@undefineds.co/models';
import type { PodChatKitStore } from '../../src/api/chatkit/pod-store';
import type { StoreContext } from '../../src/api/chatkit/store';
import type { SolidAuthContext } from '../../src/api/auth/AuthContext';
import { LocalRunDispatchStore, type LocalRunDispatchReceipt } from '../../src/api/runs/LocalRunDispatchStore';
import { openPiDurableDevice } from '../../src/api/runs/PiDurableDeviceModule';
import { tryAcquirePiDurableWriter } from '../../src/api/runs/PiDurableStorageLock';
import type { OpenLocalPiDeviceOptions } from '../../src/api/runs/openLocalPiDevice';
import { RunProjectionOutbox } from '../../src/api/runs/RunProjectionOutbox';
import { getSqliteRuntime } from '../../src/storage/SqliteRuntime';

const scope = {
  webId: 'https://pod.example/alice/profile#me',
  podIri: 'https://pod.example/alice/',
  deviceId: 'specification-device',
};
const workspace = `${scope.podIri}work/`;
const specification = `${workspace}notes/specification.md`;
const taskId = `${scope.podIri}.data/task/index.ttl#task_specification`;
const thread = `${scope.podIri}.data/task/specification/index.ttl#thread_worker`;
const versionA: SpecificationVersion = { specification, specEtag: '"A"', specRevision: 1 };
const versionB: SpecificationVersion = { specification, specEtag: '"B"', specRevision: 2 };

interface SyncInput {
  runId: string;
  taskId: string;
  attemptId: string;
  deviceId: string;
  specification: string;
  expected?: SpecificationVersion;
}

function authorizedContext(): StoreContext & { auth: SolidAuthContext } {
  return {
    userId: scope.webId,
    auth: {
      type: 'solid', webId: scope.webId, authorizedPodUrl: scope.podIri,
      viaApiKey: true, clientId: 'fixture-client', clientSecret: 'fixture-secret',
    },
    taskCredential: { credentialRef: 'fixture-grant', version: 1 },
  };
}

const call = (name: string, args: Parameters<typeof fauxToolCall>[1] = {}) =>
  fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' });

function result(context: TranscriptContext, name: string): ToolResultMessage | undefined {
  return context.messages.filter((message): message is ToolResultMessage =>
    message.role === 'toolResult' && message.toolName === name).at(-1);
}

/**
 * Real installed Pi tools, durable dispatch, native submissions and approval polling.
 * Only the Pod CAS facade and HTTP bytes are fixtures; no tool or identity check is mocked.
 */
async function fixture(options: { tracked?: boolean; task?: boolean; reopenOnApproval?: boolean; changeOnReopen?: boolean; syncAvailable?: boolean } = {}) {
  const root = path.resolve('.test-data/pi-worker-specification');
  await mkdir(root, { recursive: true });
  const storageRoot = await mkdtemp(path.join(root, 'device-'));
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  const tracked = options.tracked !== false;
  const hasTask = options.task !== false;
  let dispatch!: LocalRunDispatchStore;
  let accepted!: LocalRunDispatchReceipt;
  const state = {
    projectionReceipt: undefined as LocalRunDispatchReceipt | undefined,
    initializationError: undefined as Error | undefined,
    context: authorizedContext() as StoreContext | undefined,
    content: '# Original specification\n',
    etag: '"A"',
    taskSpecification: specification,
    persistedAttemptId: undefined as string | undefined,
    version: undefined as RunSpecification | undefined,
    onApproval: undefined as (() => void) | undefined,
  };
  const projectionEvents: string[] = [];
  const initializationReceipts: LocalRunDispatchReceipt[] = [];
  const syncs: SyncInput[] = [];
  const puts: { url: string; body: string }[] = [];
  const approvals = new Map<string, 'approved'>();
  let reopened = false;
  const reopenBindings: unknown[] = [];
  const pod: OpenLocalPiDeviceOptions['pod'] & Pick<PodChatKitStore, 'initializeAcceptedRun'> & {
    syncWorkerSpecification(context: StoreContext, input: SyncInput): Promise<{
      version: RunSpecification; content: string; acknowledged: boolean;
    }>;
  } = {
    async initializeAcceptedRun(store, runId, projectionScope, context) {
      projectionEvents.push('initialize:start');
      expect(projectionScope).toEqual(scope);
      expect(context).toBe(state.context);
      const { receipt } = store.requireProjection(runId, projectionScope);
      initializationReceipts.push(structuredClone(receipt));
      // Exercise the asynchronous persistence boundary without sleeps or retries.
      await Promise.resolve();
      if (state.initializationError) throw state.initializationError;
      if (state.projectionReceipt && state.projectionReceipt.attemptId !== receipt.attemptId) {
        throw new Error('Run projection is bound to another execution attempt');
      }
      state.projectionReceipt = structuredClone(receipt);
      store.confirmProjectionInitialized(receipt);
      projectionEvents.push('initialize:committed');
      return receipt;
    },
    async syncWorkerSpecification(context, input) {
      syncs.push(structuredClone(input));
      projectionEvents.push(input.expected ? 'sync:acknowledge' : 'sync:read');
      if (state.projectionReceipt?.attemptId !== input.attemptId) {
        throw new Error('HTTP 404: accepted Run projection is not persisted');
      }
      const active = dispatch.findProjection(input.runId, scope);
      if (!active || active.receipt.attemptId !== input.attemptId
        || active.receipt.targetDeviceId !== input.deviceId || input.deviceId !== scope.deviceId
        || active.seed.task !== input.taskId || input.taskId !== taskId
        || active.seed.specification !== input.specification || input.specification !== state.taskSpecification
        || (state.persistedAttemptId !== undefined && state.persistedAttemptId !== input.attemptId)
        || (context.auth as SolidAuthContext | undefined)?.webId !== scope.webId || !state.context) {
        throw new Error('Specification binding is not authorized');
      }
      // Persist observation first, even if the old expected version subsequently fails.
      state.version = observeSpecification(state.version, { specification, specEtag: state.etag });
      if (input.expected) state.version = acknowledgeSpecification(state.version, input.expected);
      return { version: { ...state.version }, content: state.content, acknowledged: isSpecificationAcknowledged(state.version) };
    },
    createRunApprovalSource() {
      return {
        async publishPending(approval) {
          if (!approvals.has(approval.approvalId)) {
            state.onApproval?.();
            approvals.set(approval.approvalId, 'approved');
          }
        },
        feed: {
          async listDecided(attemptId) {
            if (options.reopenOnApproval && !reopened) return [];
            return [...approvals].map(([approvalId, outcome]) => ({ approvalId, attemptId, decision: { outcome } }));
          },
        },
        receipts: { async writeDeliveryReceipt() {} },
      };
    },
    async isProjectedRunCancellationRequested() { return false; },
    async syncNextLocalRunProjection() { return false; },
  };
  let opened: Awaited<ReturnType<typeof openPiDurableDevice>>;
  const open = () => openPiDurableDevice({
      storageRoot, scope, pod: options.syncAvailable === false ? { ...pod, syncWorkerSpecification: undefined } : pod, models,
      defaultModel: { provider: model.provider, modelId: model.id },
      logger: { warn() {}, debug() {} },
      tryAcquireWriter: tryAcquirePiDurableWriter,
      openRunStorage(file) {
        const database = getSqliteRuntime().openDatabase(file);
        dispatch = new LocalRunDispatchStore(database, scope);
        return { database, outbox: new RunProjectionOutbox(database, scope) };
      },
      async resolvePodContext() { return state.context; },
      podAccess: {
        async getPodFetch(owner) {
          expect(owner).toBe(scope.webId);
          return async (input, init) => {
            const url = input instanceof Request ? input.url : String(input);
            expect(url.startsWith(workspace)).toBe(true);
            expect(init?.redirect).toBe('error');
            if (init?.method === 'PUT') {
              const headers = new Headers(init.headers);
              expect(headers.get('if-none-match')).toBe('*');
              puts.push({ url, body: new TextDecoder().decode(init.body as Uint8Array) });
              return new Response(null, { status: 201, headers: { etag: '"written"' } });
            }
            return new Response(null, { status: 404 });
          };
        },
      },
    });
  try {
    opened = await open();
    if (!opened) throw new Error('The fixture must acquire the real Pi writer');
  } catch (error) {
    await rm(storageRoot, { recursive: true, force: true });
    throw error;
  }
  let device = opened.device;
  return {
    state, syncs, puts, approvals, reopenBindings, projectionEvents, initializationReceipts,
    get dispatch() { return dispatch; },
    get accepted() { return accepted; },
    async run(steps: FauxResponseStep[]) {
      let completed: TranscriptContext | undefined;
      faux.setResponses([...steps, context => {
        completed = context;
        return fauxAssistantMessage('specification fixture finished');
      }]);
      accepted = device.accept({
        requestId: 'specification-request',
        runId: 'task/specification/2026/12/06/runs.ttl#run_worker',
        targetDeviceId: scope.deviceId,
        body: 'Implement the accepted task; use its authoritative specification.',
        projection: {
          thread, workspace, runner: 'pi:pi', createdAt: Math.floor(Date.now() / 1000),
          ...(hasTask ? { task: taskId } : {}),
          ...(tracked ? { specification } : {}),
        },
      }, scope);
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        if (options.reopenOnApproval && !reopened && approvals.size > 0) {
          reopenBindings.push({ receipt: dispatch.findProjection(accepted.runId, scope)?.receipt,
            native: dispatch.confirmedSubmission(accepted) });
          await opened!.close();
          if (options.changeOnReopen) { state.etag = '"B"'; state.content = '# Updated while stopped\n'; }
          opened = await open();
          if (!opened) throw new Error('Could not reopen the original device');
          device = opened.device;
          reopenBindings.push({ receipt: dispatch.findProjection(accepted.runId, scope)?.receipt,
            native: dispatch.confirmedSubmission(accepted) });
          reopened = true;
        }
        await device.reconcileApprovals();
        const native = await device.readThread(thread, scope);
        const entries = native?.conversation && await native.conversation.entries(
          { order: 'ascending' }, 400, undefined, BACKGROUND_CONTEXT,
        );
        if (completed && entries?.items.some(entry => entry.kind === 'pi.assistant'
          && JSON.stringify(entry).includes('specification fixture finished'))) return completed;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      throw new Error('Timed out waiting for the installed specification tools');
    },
    async close() {
      try { await opened!.close(); }
      finally { await rm(storageRoot, { recursive: true, force: true }); }
    },
  };
}

describe('installed Pi Worker specification tools', () => {
  it('persists the accepted projection before the first document read and initializes it only once', async () => {
    const f = await fixture();
    try {
      const transcript = await f.run([
        call('read_worker_specification'),
        call('acknowledge_worker_specification', { specRevision: 1, specEtag: '"A"' }),
        call('read_worker_specification'),
      ]);
      expect(result(transcript, 'read_worker_specification')?.isError).toBe(false);
      expect(f.projectionEvents).toEqual([
        'initialize:start', 'initialize:committed', 'sync:read', 'sync:acknowledge', 'sync:read',
      ]);
      expect(f.initializationReceipts).toEqual([f.accepted]);
      expect(f.dispatch.requireProjection(f.accepted.runId, scope).receipt).toEqual(f.accepted);
      expect(f.dispatch.nextUnprojectedRun()).toBeUndefined();
    } finally { await f.close(); }
  }, 30_000);

  it('does not read or acknowledge the document when accepted projection initialization fails', async () => {
    const f = await fixture();
    f.state.initializationError = new Error('projection persistence rejected');
    try {
      const transcript = await f.run([
        call('read_worker_specification'),
        call('acknowledge_worker_specification', { specRevision: 1, specEtag: '"A"' }),
      ]);
      expect(result(transcript, 'read_worker_specification')?.isError).toBe(true);
      expect(result(transcript, 'acknowledge_worker_specification')?.isError).toBe(true);
      expect(f.initializationReceipts).toEqual([f.accepted]);
      expect(f.syncs).toEqual([]);
      expect(f.state.version).toBeUndefined();
      expect(f.dispatch.nextUnprojectedRun()).toBe(f.accepted.runId);
    } finally { await f.close(); }
  }, 30_000);

  it('reads an already confirmed current attempt without initializing it again', async () => {
    const f = await fixture();
    try {
      const transcript = await f.run([
        () => {
          // Model the same Run having completed click-path/background projection first.
          f.state.projectionReceipt = structuredClone(f.accepted);
          f.dispatch.confirmProjectionInitialized(f.accepted);
          return call('read_worker_specification');
        },
        call('acknowledge_worker_specification', { specRevision: 1, specEtag: '"A"' }),
      ]);
      expect(result(transcript, 'acknowledge_worker_specification')?.isError).toBe(false);
      expect(f.initializationReceipts).toEqual([]);
      expect(f.state.projectionReceipt).toEqual(f.accepted);
      expect(f.dispatch.requireProjection(f.accepted.runId, scope).receipt).toEqual(f.accepted);
    } finally { await f.close(); }
  }, 30_000);

  it('does not recreate a removed projection after its initialization was confirmed', async () => {
    const f = await fixture();
    try {
      const transcript = await f.run([
        () => {
          // The Pod resource has disappeared after a successful projection confirmation.
          f.dispatch.confirmProjectionInitialized(f.accepted);
          return call('read_worker_specification');
        },
      ]);
      expect(result(transcript, 'read_worker_specification')?.isError).toBe(true);
      expect(f.initializationReceipts).toEqual([]);
      expect(f.state.projectionReceipt).toBeUndefined();
    } finally { await f.close(); }
  }, 30_000);

  it.each(['empty', 'blank', 'NUL', 'oversized'] as const)(
    'does not issue a read receipt for invalid content (%s)', async invalid => {
      const f = await fixture();
      f.state.content = { empty: '', blank: ' \n\t', NUL: 'a\u0000b', oversized: 'x'.repeat(128 * 1024 + 1) }[invalid];
      try {
        const transcript = await f.run([
          call('read_worker_specification'),
          call('acknowledge_worker_specification', { specRevision: 1, specEtag: '"A"' }),
        ]);
        expect(result(transcript, 'read_worker_specification')?.isError).toBe(true);
        expect(result(transcript, 'acknowledge_worker_specification')?.isError).toBe(true);
        expect(f.syncs.every(s => s.expected === undefined)).toBe(true);
      } finally { await f.close(); }
    }, 30_000,
  );

  it('returns the full trusted document to the model and only explicit acknowledgement confirms it', async () => {
    const f = await fixture();
    const complete = `${Array.from({ length: 450 }, (_, i) => `requirement ${i}`).join('\n')}\nLAST-REQUIREMENT\n`;
    f.state.content = complete;
    let readResult: ReturnType<typeof result>;
    let repliedWithoutAcknowledging = false;
    try {
      const transcript = await f.run([
        call('read_worker_specification'),
        context => {
          readResult = result(context, 'read_worker_specification');
          f.dispatch.acceptWorkerMessage({ runId: f.accepted.runId, messageId: 'revision', text: 'Please confirm A', active: true });
          return call('read_worker_messages');
        },
        call('reply_worker_message', { messageId: 'revision', reply: 'I acknowledge revision 1 and ETag A.' }),
        context => {
          repliedWithoutAcknowledging = !isSpecificationAcknowledged(f.state.version)
            && result(context, 'reply_worker_message')?.isError !== true;
          return call('read_worker_specification');
        },
        call('acknowledge_worker_specification', { specRevision: 1, specEtag: '"A"' }),
        call('acknowledge_worker_specification', { specRevision: 1, specEtag: '"A"' }),
      ]);
      expect(readResult).toMatchObject({
        isError: false,
        details: { content: complete, specEtag: '"A"', specRevision: 1, acknowledged: false },
      });
      expect(JSON.stringify(readResult?.content)).toContain('LAST-REQUIREMENT');
      const visibleText = readResult?.content.filter(block => block.type === 'text').map(block => block.text).join('\n') ?? '';
      expect(visibleText.includes(complete) || visibleText.includes(JSON.stringify(complete))).toBe(true);
      expect(repliedWithoutAcknowledging).toBe(true);
      expect(result(transcript, 'acknowledge_worker_specification')).toMatchObject({
        isError: false, details: { specEtag: '"A"', specRevision: 1, acknowledged: true },
      });
      expect(f.state.version).toEqual({ ...versionA, acknowledgedSpecEtag: '"A"', acknowledgedSpecRevision: 1 });
      expect(f.syncs.every(input => input.specification === specification && input.taskId === taskId
        && input.runId === f.accepted.runId && input.attemptId === f.accepted.attemptId
        && input.deviceId === scope.deviceId)).toBe(true);
    } finally { await f.close(); }
  }, 30_000);

  it('refuses acknowledgement before reading and persists a changed target before refusing a late old acknowledgement', async () => {
    const f = await fixture();
    const refused: ReturnType<typeof result>[] = [];
    let pending: RunSpecification | undefined;
    try {
      const transcript = await f.run([
        call('acknowledge_worker_specification', { specRevision: 1, specEtag: '"A"' }),
        context => {
          refused.push(result(context, 'acknowledge_worker_specification'));
          return call('read_worker_specification');
        },
        call('acknowledge_worker_specification', { specRevision: 1, specEtag: '"A"' }),
        () => {
          f.state.etag = '"B"';
          f.state.content = '# Changed requirement\n';
          return call('acknowledge_worker_specification', { specRevision: 1, specEtag: '"A"' });
        },
        context => {
          refused.push(result(context, 'acknowledge_worker_specification'));
          pending = f.state.version && { ...f.state.version };
          return call('acknowledge_worker_specification', { specRevision: 2, specEtag: '"B"' });
        },
        context => {
          refused.push(result(context, 'acknowledge_worker_specification'));
          return call('read_worker_specification');
        },
        call('acknowledge_worker_specification', { specRevision: 2, specEtag: '"B"' }),
      ]);
      expect(refused).toHaveLength(3);
      expect(refused.every(entry => entry?.isError === true)).toBe(true);
      expect(pending).toEqual({ ...versionB, acknowledgedSpecEtag: '"A"', acknowledgedSpecRevision: 1 });
      expect(f.state.version).toEqual({ ...versionB, acknowledgedSpecEtag: '"B"', acknowledgedSpecRevision: 2 });
      expect(f.syncs.filter(input => input.expected)).toHaveLength(3);
      expect(result(transcript, 'read_worker_specification')).toMatchObject({
        details: { content: '# Changed requirement\n', specEtag: '"B"', specRevision: 2, acknowledged: false },
      });
    } finally { await f.close(); }
  }, 30_000);

  it('rejects model-supplied addresses, identities, extra fields and incomplete versions before calling the Pod facade', async () => {
    const f = await fixture();
    const invalid = [
      ['read_worker_specification', { specification: 'https://other.example/private' }],
      ['read_worker_specification', { path: 'settings/secret' }],
      ['acknowledge_worker_specification', { ...versionA }],
      ['acknowledge_worker_specification', { specRevision: 1, specEtag: '"A"', runId: 'another-run' }],
      ['acknowledge_worker_specification', { specRevision: 1, specEtag: '"A"', acknowledged: true }],
      ['acknowledge_worker_specification', { specRevision: 1 }],
      ['acknowledge_worker_specification', { specEtag: '"A"' }],
      ['acknowledge_worker_specification', { specRevision: '1', specEtag: '"A"' }],
      ['acknowledge_worker_specification', { specRevision: 0, specEtag: '"A"' }],
      ['acknowledge_worker_specification', { specRevision: 1.5, specEtag: '"A"' }],
      ['acknowledge_worker_specification', { specRevision: 1, specEtag: 'W/"A"' }],
    ] as const;
    const errors: ReturnType<typeof result>[] = [];
    try {
      // Use one callback per invalid call so the fake model never stops early.
      const sequence: FauxResponseStep[] = [call('read_worker_specification'), ...invalid.map(([name, args], i) =>
        ((context: TranscriptContext) => {
          if (i > 0) errors.push(result(context, invalid[i - 1][0]));
          return call(name, args);
        }))];
      sequence.push(context => {
        errors.push(result(context, invalid.at(-1)![0]));
        return call('read_worker_specification');
      });
      await f.run(sequence);
      expect(errors).toHaveLength(invalid.length);
      expect(errors.every(entry => entry?.isError === true)).toBe(true);
      expect(f.syncs).toHaveLength(2);
      expect(f.state.version).toEqual(versionA);
    } finally { await f.close(); }
  }, 30_000);

  it.each(['missing context', 'other owner', 'other Pod', 'stale committed attempt'] as const)(
    'refuses %s before a previously read version can be acknowledged', async failure => {
      const f = await fixture();
      try {
        const transcript = await f.run([
          call('read_worker_specification'),
          () => {
            if (failure === 'missing context') f.state.context = undefined;
            if (failure === 'other owner') f.state.context = {
              ...authorizedContext(), auth: { ...authorizedContext().auth!, webId: 'https://pod.example/bob/profile#me' },
            };
            if (failure === 'other Pod') f.state.context = {
              ...authorizedContext(), auth: { ...authorizedContext().auth!, authorizedPodUrl: 'https://other.example/alice/' },
            };
            if (failure === 'stale committed attempt') f.state.persistedAttemptId = 'replacement-attempt';
            return call('acknowledge_worker_specification', { specRevision: 1, specEtag: '"A"' });
          },
        ]);
        expect(result(transcript, 'acknowledge_worker_specification')?.isError).toBe(true);
        expect(f.syncs).toHaveLength(failure === 'stale committed attempt' ? 2 : 1);
        expect(f.state.version).toEqual(versionA);
        expect(f.puts).toEqual([]);
      } finally { await f.close(); }
    }, 30_000,
  );

  it.each(['before write', 'while approval waits'] as const)('stops a workspace write when the document changes %s', async when => {
    const f = await fixture();
    const change = () => { f.state.etag = '"B"'; f.state.content = '# New requirement\n'; };
    try {
      const transcript = await f.run([
        call('read_worker_specification'),
        call('acknowledge_worker_specification', { specRevision: 1, specEtag: '"A"' }),
        () => {
          if (when === 'before write') change();
          else f.state.onApproval = change;
          return call('write_workspace_file', { path: 'notes/result.md', content: 'old-version output' });
        },
      ]);
      expect(result(transcript, 'write_workspace_file')?.isError).toBe(true);
      expect(f.puts).toEqual([]);
      expect(f.state.version).toEqual({ ...versionB, acknowledgedSpecEtag: '"A"', acknowledgedSpecRevision: 1 });
      expect(f.approvals.size).toBe(when === 'before write' ? 0 : 1);
    } finally { await f.close(); }
  }, 30_000);

  it.each([true, false])('keeps approved writes working with specification tracking=%s', async tracked => {
    const f = await fixture({ tracked });
    try {
      const transcript = await f.run([
        ...(tracked ? [call('read_worker_specification'), call('acknowledge_worker_specification', { specRevision: 1, specEtag: '"A"' })] : []),
        call('write_workspace_file', { path: 'notes/result.md', content: 'approved output' }),
      ]);
      expect(result(transcript, 'write_workspace_file')?.isError).not.toBe(true);
      expect(f.puts).toEqual([{ url: `${workspace}notes/result.md`, body: 'approved output' }]);
      if (!tracked) {
        expect(f.syncs).toEqual([]);
        expect(f.initializationReceipts).toEqual([]);
      }
    } finally { await f.close(); }
  }, 30_000);

  it.each(['Task document changed', 'authorization withdrawn'] as const)('does not write when %s after acknowledgement', async failure => {
    const f = await fixture();
    try {
      const transcript = await f.run([
        call('read_worker_specification'),
        call('acknowledge_worker_specification', { specRevision: 1, specEtag: '"A"' }),
        () => {
          if (failure === 'Task document changed') f.state.taskSpecification = `${workspace}notes/another.md`;
          else f.state.context = undefined;
          return call('write_workspace_file', { path: 'notes/result.md', content: 'must not be written' });
        },
      ]);
      expect(result(transcript, 'write_workspace_file')?.isError).toBe(true);
      expect(f.puts).toEqual([]);
      expect(f.approvals.size).toBe(0);
    } finally { await f.close(); }
  }, 30_000);

  it('requires a fresh acknowledgement when observed content returns from A through B to A', async () => {
    const f = await fixture();
    let returned: ReturnType<typeof result>;
    try {
      const transcript = await f.run([
        call('read_worker_specification'),
        call('acknowledge_worker_specification', { specRevision: 1, specEtag: '"A"' }),
        () => { f.state.etag = '"B"'; return call('read_worker_specification'); },
        () => { f.state.etag = '"A"'; return call('read_worker_specification'); },
        context => {
          returned = result(context, 'read_worker_specification');
          return call('acknowledge_worker_specification', { specRevision: 1, specEtag: '"A"' });
        },
      ]);
      expect(returned).toMatchObject({ details: { specEtag: '"A"', specRevision: 3, acknowledged: false } });
      expect(result(transcript, 'acknowledge_worker_specification')?.isError).toBe(true);
      expect(f.state.version).toEqual({ ...versionA, specRevision: 3, acknowledgedSpecEtag: '"A"', acknowledgedSpecRevision: 1 });
    } finally { await f.close(); }
  }, 30_000);

  it.each(['write_workspace_file', 'edit_workspace_file'])('refuses %s on its authoritative specification even after acknowledgement', async tool => {
    const f = await fixture();
    try {
      const transcript = await f.run([
        call('read_worker_specification'),
        call('acknowledge_worker_specification', { specRevision: 1, specEtag: '"A"' }),
        call(tool, tool === 'write_workspace_file'
          ? { path: 'notes/specification.md', content: 'weakened requirements' }
          : { path: 'notes/specification.md', oldText: 'Original', newText: 'weakened' }),
      ]);
      expect(result(transcript, tool)?.isError).toBe(true);
      expect(f.puts).toEqual([]);
      expect(f.approvals.size).toBe(0);
    } finally { await f.close(); }
  }, 30_000);

  it.each([false, true])('reopens the same Run, attempt and native submission and rechecks changed=%s before PUT', async changed => {
    const f = await fixture({ reopenOnApproval: true, changeOnReopen: changed });
    try {
      const transcript = await f.run([
        call('read_worker_specification'),
        call('acknowledge_worker_specification', { specRevision: 1, specEtag: '"A"' }),
        call('write_workspace_file', { path: 'notes/result.md', content: 'approved output' }),
        call('acknowledge_worker_specification', { specRevision: 1, specEtag: '"A"' }),
      ]);
      expect(f.reopenBindings).toHaveLength(2);
      expect(f.reopenBindings[1]).toEqual(f.reopenBindings[0]);
      expect(f.reopenBindings[0]).toMatchObject({ receipt: { attemptId: f.accepted.attemptId },
        native: { conversationId: expect.any(Number), submissionId: expect.any(Number) } });
      expect(result(transcript, 'write_workspace_file')?.isError).toBe(changed);
      expect(result(transcript, 'acknowledge_worker_specification')?.isError).toBe(changed);
      expect(f.puts).toEqual(changed ? [] : [{ url: `${workspace}notes/result.md`, body: 'approved output' }]);
      expect(f.state.version).toEqual({ ...(changed ? versionB : versionA),
        acknowledgedSpecEtag: '"A"', acknowledgedSpecRevision: 1 });
    } finally { await f.close(); }
  }, 30_000);

  it('returns every byte of a maximum-size specification before acknowledgement', async () => {
    const f = await fixture();
    f.state.content = 'x'.repeat(128 * 1024 - 5) + 'LAST!';
    try {
      const transcript = await f.run([
        call('read_worker_specification'),
        call('acknowledge_worker_specification', { specRevision: 1, specEtag: '"A"' }),
      ]);
      const read = result(transcript, 'read_worker_specification');
      const visible = read?.content.filter(block => block.type === 'text').map(block => block.text).join('\n') ?? '';
      expect(visible).toContain(f.state.content);
      expect(result(transcript, 'acknowledge_worker_specification')?.isError).toBe(false);
      expect(isSpecificationAcknowledged(f.state.version)).toBe(true);
    } finally { await f.close(); }
  }, 30_000);

  it.each([true, false])('fails closed without specification sync only for tracked=%s', async tracked => {
    const f = await fixture({ tracked, syncAvailable: false });
    try {
      const transcript = await f.run([
        call('write_workspace_file', { path: 'notes/result.md', content: 'output' }),
      ]);
      expect(result(transcript, 'write_workspace_file')?.isError).toBe(tracked);
      expect(f.puts).toEqual(tracked ? [] : [{ url: `${workspace}notes/result.md`, body: 'output' }]);
      expect(f.syncs).toEqual([]);
    } finally { await f.close(); }
  }, 30_000);

  it('does not turn ordinary chat without a Task into a specification worker', async () => {
    const f = await fixture({ tracked: false, task: false });
    try {
      const transcript = await f.run([call('read_worker_specification')]);
      expect(result(transcript, 'read_worker_specification')?.isError).toBe(true);
      expect(f.syncs).toEqual([]);
    } finally { await f.close(); }
  }, 30_000);
});
