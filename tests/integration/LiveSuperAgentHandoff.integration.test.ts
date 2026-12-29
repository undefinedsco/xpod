import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { asValue } from 'awilix';
import { drizzle } from '@undefineds.co/drizzle-solid';
import { approvalResource } from '@undefineds.co/models';
import { expect, it, vi } from 'vitest';
import { createApiContainer, type ApiContainerConfig } from '../../src/api/container';
import { registerRoutes } from '../../src/api/container/routes';
import { createInstalledLocalPiExecution, localPiStorageRoot } from '../../src/api/runs/createInstalledLocalPiExecution';
import { SuperAgentHost } from '../../src/api/runs/SuperAgentHost';
import { openManagedRunPodAuthority } from '../../src/api/runs/ManagedRunPodBindings';
import { LocalRunDispatchStore } from '../../src/api/runs/LocalRunDispatchStore';
import { getSqliteRuntime, type SqliteDatabase } from '../../src/storage/SqliteRuntime';
import { resolveTaskResource } from '../../src/api/tasks/store';
import { extractResourceLocalId, generateRunResourceId, resolveDataResource } from '../../src/api/runs/store';
import { createTaskCredentialSource } from '../../src/api/tasks/TaskCredentialStore';
import { DeploymentRootKeyProvider, SecretCellVault } from '../../src/security/secret-cell';
import type { askWorker } from '../../src/cli/commands/superagent-control';
import { approveLiveHandoffWrites } from '../helpers/LiveHandoffPodApproval';
import { startLiveHandoffController } from '../helpers/LiveHandoffControllerProcess';
import { scriptedHandoffModel } from '../helpers/HandoffScriptedModel';
import { XpodTestStack } from '../helpers/XpodTestStack';
import { loginWithClientCredentials, setupAccount } from './helpers/solidAccount';

const command = promisify(execFile);
const CREATION_WAIT = 45_000;
const modelEndpoint = 'http://127.0.0.1:3000/v1';
const deviceOrigin = 'https://handoff-mini-fixture.invalid';

async function modelGateway() {
  const config = JSON.parse(await readFile(path.join(homedir(), '.config/xpod/subagents/connection.json'), 'utf8'));
  if (config.endpoint !== modelEndpoint || typeof config.apiKey !== 'string' || !config.apiKey.trim() ||
      typeof config.model !== 'string' || !config.model.startsWith('custom/deepseek-')) {
    throw new Error('The configured local DeepSeek Gateway is unavailable');
  }
  const model = config.model.slice('custom/'.length);
  const calls: { status: number; session: string | null }[] = [];
  return {
    model,
    calls,
    invocationKeys: { issue: async () => ({ baseUrl: modelEndpoint, apiKey: config.apiKey, model }) },
    gateway: {
      canonicalBaseUrl: modelEndpoint,
      runtimeBaseUrl: modelEndpoint,
      async fetch(input: RequestInfo | URL, init?: RequestInit) {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.href !== `${modelEndpoint}/chat/completions`) throw new Error('Unexpected fixture model destination');
        const headers = new Headers(init?.headers);
        // The test Pod and the existing Gateway credential have separate
        // owner scopes. Only the approved Gateway credential selects a model.
        headers.delete('x-xpod-pod-url');
        const response = await fetch(input, { ...init, headers, redirect: 'error' });
        calls.push({ status: response.status, session: headers.get('x-opencode-session') });
        return response;
      },
    },
  };
}

// The scripted cases exercise real processes, Pod storage, Pi tools and HTTP. Only
// the model replies are supplied locally. The live gate always requires its own Gateway.
function handoffScenario(mode: 'live' | 'scripted' | 'crash') {
  return async () => {
    const versioned = mode !== 'live';
    const live = mode === 'live' ? await modelGateway() : scriptedHandoffModel();
    const current = path.resolve('.test-data/live-superagent-handoff');
    await mkdir(current, { recursive: true, mode: 0o700 });
    const root = await mkdtemp(path.join(current, 'fixture-'));
    const stack = new XpodTestStack();
    type Controller = Awaited<ReturnType<typeof startLiveHandoffController>>;
    const controllers: Controller[] = [];
    let controllerDatabase: SqliteDatabase | undefined;
    let authority: Awaited<ReturnType<typeof openManagedRunPodAuthority>> | undefined;
    let api: ReturnType<typeof createApiContainer> | undefined;
    let accountSession: Awaited<ReturnType<typeof loginWithClientCredentials>> | undefined;
    try {
      const podData = path.join(root, 'pod-data');
      await stack.start('local', {
        runtimeRoot: path.join(root, 'pod-runtime'), rootFilePath: podData, transport: 'port', apiOpen: false, logLevel: 'warn',
      });
      const owner = await setupAccount(stack.baseUrl, 'live-handoff');
      if (!owner) throw new Error('Could not provision the isolated Pod owner');
      accountSession = await loginWithClientCredentials(owner);
      const db = drizzle({ info: { webId: owner.webId, isLoggedIn: true }, fetch: accountSession.fetch },
        { podUrl: owner.podUrl, schema: { approvalResource } });
      const podName = new URL(owner.podUrl).pathname.split('/').filter(Boolean).at(-1);
      if (!podName || !/^[a-zA-Z0-9_-]+$/.test(podName)) throw new Error('Unexpected fixture Pod identity');
      const worktree = path.join(podData, podName);
      await command('git', ['init', '--quiet', '--separate-git-dir', path.join(root, 'workspace.git'), worktree]);

      const spec = 'For this handoff fixture, the assigned Worker must reply with its exact output filename. After a second message saying BEGIN, write the single assigned file with its short implementation or verification plan.';
      const specUrl = new URL('handoff-spec.txt', owner.podUrl);
      const seed = await accountSession.fetch(specUrl, { method: 'PUT', headers: { 'content-type': 'text/plain' }, body: spec });
      expect(seed.ok).toBe(true);
      await seed.arrayBuffer();
      expect(await readFile(path.join(worktree, 'handoff-spec.txt'), 'utf8')).toBe(spec);
      await command('git', ['-C', worktree, 'add', '--', 'handoff-spec.txt']);
      await command('git', ['-C', worktree, '-c', 'user.name=Xpod Fixture', '-c', 'user.email=fixture@xpod.invalid',
        'commit', '--quiet', '-m', 'Handoff worktree baseline']);
      const initialHead = (await command('git', ['-C', worktree, 'rev-parse', 'HEAD'])).stdout.trim();

      const deviceId = 'live-handoff-mini';
      const solidRootFilePath = path.join(root, 'mini-data');
      await mkdir(solidRootFilePath, { recursive: true });
      const databaseUrl = `sqlite:${path.join(root, 'mini.sqlite')}`;
      const storageRoot = localPiStorageRoot(databaseUrl, solidRootFilePath);
      if (!storageRoot) throw new Error('Missing isolated native writer storage');
      const scope = { webId: owner.webId, podIri: owner.podUrl, deviceId };
      authority = await openManagedRunPodAuthority({
        storageRoot, deviceId, cloudApiEndpoint: stack.baseUrl, origin: deviceOrigin, local: async () => undefined,
      });
      const confirmed = [{ id: 'live-fixture-pairing', webId: scope.webId, podIri: scope.podIri }];
      authority.update(confirmed);
      const issuer = `${deviceOrigin}/`;
      const config = {
        edition: 'local', authMode: 'acp', host: '127.0.0.1', port: 0, corsOrigins: [],
        databaseUrl, nodeId: deviceId, solidRootFilePath, publicUrl: issuer, solidBaseUrl: issuer,
        cloudApiEndpoint: stack.baseUrl, oidcIssuer: owner.issuer, cssTokenEndpoint: `${owner.issuer}.oidc/token`,
        managedRunPodAuthority: authority,
        secretCellVaultFactory: () => new SecretCellVault({
          rootKeys: new DeploymentRootKeyProvider({ activeKeyId: 'fixture', keys: { fixture: Buffer.alloc(32, 11) } }),
        }),
        inngest: { enabled: false },
      } as ApiContainerConfig;
      api = createApiContainer(config);
      const store = api.resolve('managedDeviceTaskStore');
      const credentialStore = api.resolve('taskCredentialStore');
      if (!store || !credentialStore) throw new Error('Missing isolated device authorities');
      const execution = createInstalledLocalPiExecution({
        storageRoot, deviceId, pod: store, resolvePod: authority.resolveAdmission, recoveryPod: authority.resolveKnown,
        managedPairings: true, podAccess: api.resolve('ownerPodAccess'),
        grants: createTaskCredentialSource({ store: credentialStore, issuer }),
        invocationKeys: live.invocationKeys, gateway: live.gateway,
      });
      api.register({ installedLocalRunExecution: asValue(execution) });
      registerRoutes(api);
      const server = api.resolve('apiServer');
      await server.start();
      execution.start?.(async () => { authority?.update(confirmed); });
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing isolated device API address');
      const gatewayUrl = `http://127.0.0.1:${address.port}`;
      const fixtureAuth = `sk-${Buffer.from(`${owner.clientId}:${owner.clientSecret}`).toString('base64')}`;
      const grantResponse = await fetch(new URL('/api/ai/task-credentials', gatewayUrl), {
        method: 'POST',
        headers: { authorization: `Bearer ${fixtureAuth}`, 'content-type': 'application/json', 'x-xpod-pod-url': owner.podUrl },
        body: JSON.stringify({ apiKey: fixtureAuth }),
      });
      expect(grantResponse.status).toBe(201);
      const grant = (await grantResponse.json() as { credential: { credentialRef: string; version: number } }).credential;
      const devices = api.resolve('installedTaskDevices');
      const taskService = api.resolve('managedDeviceTaskService');
      const codec = api.resolve('invocationTokenCodec');
      const context = await devices?.managedTaskContextFor(scope);
      const local = context && await devices?.resolveDeviceTaskCreation(context, deviceId);
      if (!context || !local || !taskService || !codec) throw new Error('Unverified fixture task grant');

      const unattended = {
        runner: 'pi:pi', workspace: owner.podUrl, triggerKind: 'interval' as const,
        intervalSeconds: 300, authBinding: local.binding.authBinding,
      };
      if (versioned) {
        controllerDatabase = getSqliteRuntime().openDatabase(path.join(root, 'controller-dispatch.sqlite'));
      }
      const controllerDispatch = controllerDatabase && new LocalRunDispatchStore(controllerDatabase, scope);
      const { task: parent } = await taskService.createTask({
        ...unattended, title: 'Handoff parent', prompt: spec, agentId: 'superagent', agentRole: 'superagent',
        ...(versioned && { specification: specUrl.href, executionDeviceId: deviceId }),
      }, context);
      const { task: reviewer } = await taskService.createTask({
        ...unattended, title: 'Handoff reviewer', prompt: 'Coordinate the verification Worker',
        agentId: 'reviewer', agentRole: 'worker', parentTaskId: parent.id, metadata: { parentThreadId: parent.thread },
      }, context);
      const saveActor = async (task: typeof parent, key: string, agentId: string, agentRole: 'superagent' | 'worker') => {
        const runId = generateRunResourceId({
          parentKind: 'task', parentKey: extractResourceLocalId(task.id), key, createdAt: task.createdAt,
        });
        const dispatch = agentRole === 'superagent' ? controllerDispatch : undefined;
        await store.saveRun({
          id: runId, task: task.id, thread: task.thread, workspace: task.workspace, runner: 'pi:pi', status: dispatch ? 'queued' : 'running',
          createdAt: task.createdAt, updatedAt: task.updatedAt, metadata: { agentId, agentRole },
        }, context);
        const receipt = dispatch?.accept({
          requestId: `controller-${key}`, runId, targetDeviceId: deviceId, body: task.prompt,
          projection: { thread: resolveDataResource(owner.podUrl, task.thread),
            task: resolveTaskResource(owner.podUrl, task.id), workspace: task.workspace,
            runner: 'pi:pi', createdAt: task.createdAt, specification: specUrl.href },
        }, scope);
        if (dispatch && receipt) {
          await store.initializeAcceptedRun(dispatch, runId, scope, context);
          const startedAt = Math.floor(Date.now() / 1000);
          await store.projectRunStatus({ runId, version: 1, status: 'running', startedAt, updatedAt: startedAt },
            { ...scope, attemptId: receipt.attemptId }, context);
        }
        const issuedAt = new Date();
        const token = codec.encode({
          deployment: 'local', audience: deviceOrigin, issuer: deviceOrigin, webId: owner.webId, podUrl: owner.podUrl,
          issuedAt, expiresAt: new Date(issuedAt.getTime() + 480_000),
          scopes: agentRole === 'worker'
            ? ['models:read', 'inference:write']
            : ['models:read', 'inference:write', 'sparql:read', 'orchestrate:tasks'],
          taskCredential: { credentialRef: grant.credentialRef, version: grant.version },
          actor: { agentId, agentRole, runId, threadId: task.thread, taskId: task.id },
        });
        const controller = await startLiveHandoffController({ gatewayUrl, podUrl: owner.podUrl, token, deviceOrigin });
        controllers.push(controller);
        return { runId, token, controller, receipt };
      };
      const a = await saveActor(parent, 'run_superagent_a', 'superagent', 'superagent');
      const b = await saveActor(parent, 'run_superagent_b', 'superagent', 'superagent');
      const c = await saveActor(parent, 'run_superagent_c', 'superagent', 'superagent');
      const r = await saveActor(reviewer, 'run_reviewer', 'reviewer', 'worker');
      // Only fixture controllers are acknowledged here. Child ACKs must come from Pi tools.
      const acknowledgeController = async (actor: typeof a) => {
        if (!actor.receipt) throw new Error('Missing original controller receipt');
        const binding = { runId: actor.runId, taskId: parent.id, specification: specUrl.href,
          deviceId: actor.receipt.targetDeviceId, attemptId: actor.receipt.attemptId };
        const read = await store.syncWorkerSpecification(context, binding);
        const result = await store.syncWorkerSpecification(context, { ...binding, expected: read.version });
        expect(result.acknowledged).toBe(true);
        return result.version;
      };
      const firstVersion = versioned ? await acknowledgeController(a) : undefined;
      expect(new Set(controllers.map(controller => controller.pid)).size).toBe(4);
      expect(await a.controller.invoke(['superagent', 'claim'])).toMatchObject({ current: { generation: 1 } });

      await a.controller.holdLease();
      expect(await a.controller.readSpec()).toBe(spec);
      const filenames = ['implementation.txt', 'verification.txt'];
      const work = filenames.map((file, index) => {
        const prompt = `Read handoff-spec.txt. Immediately call read_worker_messages with waitSeconds 120 to await one question. Reply using reply_worker_message with the exact message ID and the text ${file}. Call read_worker_messages again with waitSeconds 120 and wait for BEGIN. Only after BEGIN use write_workspace_file with path ${file} and content that gives three concrete steps for the assigned ${index === 0 ? 'implementation' : 'verification'} of durable Worker handoff. Do not write other files. After the approved write finishes, end the turn.`;
        return ['task', 'dispatch', '--work-key', `fixture-${index + 1}`, '--target-agent', `handoff-worker-${index + 1}`,
          '--instruction', prompt, '--owned-path', file, '--workspace', owner.podUrl,
          '--runner', 'pi:pi', '--execution-device', deviceId, '--notify-on-finish=false'];
      });
      const children = await Promise.all(work.map(args =>
        a.controller.invoke(args) as Promise<{ taskId: string; runId: string }>));
      expect(new Set(children.map(child => child.taskId)).size).toBe(2);
      expect(new Set(children.map(child => child.runId)).size).toBe(2);
      const accepted = await vi.waitFor(async () => {
        const records = await Promise.all(children.map(child => store.loadCommittedRun(child.runId, context)));
        for (const record of records) {
          expect(record).toMatchObject({ status: 'running', deliveryState: 'accepted', executionDeviceId: deviceId });
          expect(record.executionAttemptId).toBeTruthy();
        }
        return records;
      }, { timeout: CREATION_WAIT, interval: 250 });
      let previous = a.controller;
      if (mode === 'crash') {
        await a.controller.crash();
        await expect(b.controller.invoke(['superagent', 'claim'])).rejects.toThrow(/HTTP 409/);
        // Use the server's view of expiry, including the last renewal before SIGKILL.
        await vi.waitFor(async () => {
          expect(await b.controller.invoke(['superagent', 'status'])).toMatchObject({
            current: { generation: 1 }, expired: true,
          });
        }, { timeout: 155_000, interval: 3_000 });
        expect(await b.controller.invoke(['superagent', 'claim'])).toMatchObject({
          status: 'current', current: { generation: 2 }, recoveryPending: true,
        });
        await expect(b.controller.invoke(work[0])).rejects.toThrow(/HTTP 409/);
        const snapshot = await b.controller.invoke(['superagent', 'recovery']) as {
          children: { taskId: string }[]; snapshotDigest: string;
        };
        for (const child of children) {
          expect(snapshot.children.filter(item => item.taskId === child.taskId)).toHaveLength(1);
        }
        expect(await b.controller.invoke(['superagent', 'resume', '--expected-generation', '2',
          '--snapshot-digest', snapshot.snapshotDigest])).toMatchObject({ recoveryPending: false });
        // Restart the former identity only, with no new Run or lease.
        previous = await startLiveHandoffController({ gatewayUrl, podUrl: owner.podUrl, token: a.token, deviceOrigin });
        controllers.push(previous);
        expect(previous.pid).not.toBe(a.controller.pid);
      } else {
        expect(await a.controller.invoke(['superagent', 'handoff', '--target-run-id', b.runId, '--operation-id', 'live-controlled-transfer']))
          .toMatchObject({ status: 'handed-off', current: { generation: 2 } });
      }
      await b.controller.holdLease();
      if (firstVersion) {
        await expect(b.controller.invoke(work[0])).rejects.toThrow(/DISPATCH_CONFLICT, HTTP 409/);
        expect(await acknowledgeController(b)).toMatchObject(firstVersion);
      }
      for (const [index, child] of children.entries()) {
        expect(await b.controller.invoke(work[index])).toMatchObject({
          taskId: child.taskId, runId: child.runId, replayed: true,
        });
      }

      // Negative 1: old controller A is rejected after handoff on dispatch, cancel, message, and review.
      await expect(previous.invoke(['task', 'dispatch', '--work-key', 'stale', '--target-agent', 'stale-worker',
        '--instruction', 'must fail', '--owned-path', 'stale.txt', '--workspace', owner.podUrl, '--notify-on-finish=false']))
        .rejects.toThrow(/HTTP 409/);
      await expect(previous.invoke(['task', 'cancel', children[0].taskId, '--reason', 'stale cancel']))
        .rejects.toThrow(/HTTP 409/);
      await expect(previous.ask({
        operation: 'admit-message', runId: children[0].runId, messageId: 'stale-a-question', text: 'must fail',
      }, 1_000)).rejects.toThrow(/HTTP 409/);
      await expect(previous.invoke(['report', 'submit', '--task', parent.id, '--run', a.runId,
        '--verdict', 'approved', '--summary', 'stale review']))
        .rejects.toThrow(/HTTP 409/);

      await previous.close();
      expect(await b.controller.invoke(['superagent', 'status'])).toMatchObject({ current: { generation: 2 } });
      expect(await b.controller.readSpec()).toBe(spec);
      const discovered = await b.controller.invoke(['superagent', 'workers']) as {
        workers: { runId: string; attemptId: string; deviceId: string; agentId: string }[];
      };
      expect(discovered.workers).toHaveLength(2);
      for (const [index, previous] of accepted.entries()) {
        expect(discovered.workers.find(worker => worker.agentId === `handoff-worker-${index + 1}`))
          .toMatchObject({ runId: previous.id, attemptId: previous.executionAttemptId, deviceId });
      }
      expect(await b.controller.invoke(['superagent', 'grant-reviewer', '--reviewer-run-id', r.runId, '--run-id', children[1].runId]))
        .toMatchObject({ current: { generation: 2 } });
      expect(await r.controller.invoke(['superagent', 'reviewer-discover', '--run-id', children[1].runId]))
        .toMatchObject({ runId: children[1].runId, attemptId: accepted[1].executionAttemptId, deviceId });
      await expect(r.controller.invoke(['superagent', 'reviewer-discover', '--run-id', children[0].runId]))
        .rejects.toThrow(/HTTP 403/);

      // Negative 2: reviewer subagent is rejected on dispatch, cancel, and final review.
      await expect(r.controller.invoke(['task', 'dispatch', '--work-key', 'review', '--target-agent', 'rev-worker',
        '--instruction', 'must fail', '--owned-path', 'rev.txt', '--workspace', owner.podUrl, '--notify-on-finish=false']))
        .rejects.toThrow(/HTTP (401|403)/);
      await expect(r.controller.invoke(['task', 'cancel', children[1].taskId, '--reason', 'reviewer cancel']))
        .rejects.toThrow(/HTTP (401|403)/);
      await expect(r.controller.invoke(['report', 'submit', '--task', parent.id, '--run', r.runId,
        '--verdict', 'approved', '--summary', 'reviewer final review']))
        .rejects.toThrow(/HTTP (401|403)/);

      const ask = (index: number, messageId: string, text: string, waitMs: number) =>
        (index === 0 ? b : r).controller.ask({
          operation: index === 0 ? 'admit-message' : 'reviewer-admit-message',
          runId: discovered.workers.find(worker => worker.agentId === `handoff-worker-${index + 1}`)!.runId, messageId, text,
        }, waitMs) as ReturnType<typeof askWorker>;
      const replies = await Promise.all(filenames.map((file, index) => ask(index, 'output-path',
        `Which file will hold the result? Reply exactly ${file}, then wait for BEGIN.`, 90_000)));
      for (const [index, reply] of replies.entries()) {
        expect(reply).toMatchObject({
          runId: children[index].runId, attemptId: accepted[index].executionAttemptId,
          messageId: 'output-path', targetDeviceId: deviceId, receipt: { status: 'replied', reply: filenames[index] },
        });
        expect(await b.controller.readReceipt({ runId: children[index].runId, messageId: 'output-path' }))
          .toEqual({ ...reply, recordedStatus: 'replied' });
        expect((await store.loadCommittedRun(reply.runId, context)).status).toBe('running');
      }
      // A real output-path reply follows the script's successful v1 read and ACK.
      // Read these facts once; do not retry a failed specification tool or its 404.
      let revisedVersion = firstVersion;
      if (firstVersion) {
        for (const [index, child] of children.entries()) {
          expect(await store.loadCommittedRun(child.runId, context)).toMatchObject({
            status: 'running', executionAttemptId: accepted[index].executionAttemptId,
            specification: specUrl.href, specRevision: 1, specEtag: firstVersion.specEtag,
            acknowledgedSpecRevision: 1, acknowledgedSpecEtag: firstVersion.specEtag,
          });
        }
        expect(firstVersion.specEtag).toMatch(/^"[^"\r\n]+"$/);
        const revisionWrite = await accountSession.fetch(specUrl, { method: 'PUT',
          headers: { 'content-type': 'text/plain', 'if-match': firstVersion.specEtag },
          body: `${spec}\nREVISION TWO\n` });
        expect(revisionWrite.ok).toBe(true);
        await revisionWrite.arrayBuffer();
        await expect(b.controller.invoke(work[0])).rejects.toThrow(/DISPATCH_CONFLICT, HTTP 409/);
        revisedVersion = await acknowledgeController(b);
        expect(revisedVersion).toMatchObject({ specification: specUrl.href, specRevision: 2 });
        expect(revisedVersion.specEtag).not.toBe(firstVersion.specEtag);
      }
      await Promise.all(filenames.map((_, index) => ask(index, 'finish', 'BEGIN. Follow the original task to write only the assigned file.', 0)));
      const fileUrls = filenames.map(file => new URL(file, owner.podUrl).href);
      const results = await vi.waitFor(async () => {
        await approveLiveHandoffWrites({ database: db, ownerWebId: owner.webId, allowedTargets: fileUrls });
        const records = await Promise.all(children.map(child => store.loadCommittedRun(child.runId, context)));
        for (const record of records) expect(record.status).toBe('completed');
        const evidence = await Promise.all(children.map(child => store.listEvidence(context, { runId: child.runId })));
        for (const list of evidence) expect(list).toHaveLength(1);
        return { records, evidence: evidence.flat() };
      }, { timeout: 135_000, interval: 500 });
      for (const [index, run] of results.records.entries()) {
        if (revisedVersion) {
          expect(run).toMatchObject({ specification: specUrl.href, specRevision: 2,
            specEtag: revisedVersion.specEtag, acknowledgedSpecRevision: 2,
            acknowledgedSpecEtag: revisedVersion.specEtag });
          expect(results.evidence[index]).toMatchObject({ specification: specUrl.href,
            specRevision: 2, specEtag: revisedVersion.specEtag });
        }
        expect(run).toMatchObject({
          id: accepted[index].id, task: accepted[index].task, workspace: accepted[index].workspace,
          executionDeviceId: deviceId, executionAttemptId: accepted[index].executionAttemptId,
          startedAt: accepted[index].startedAt,
        });
        expect((await store.listRuns({ task: children[index].taskId }, context)).map(candidate => candidate.id))
          .toEqual([run.id]);
        expect(await readFile(path.join(worktree, filenames[index]), 'utf8')).not.toBe('');
        expect(await b.controller.invoke(['superagent', 'worker-result', '--run-id', run.id]))
          .toMatchObject({ latestRun: { runId: run.id, status: 'completed' }, evidences: [{ outcome: 'completed' }] });
      }
      expect((await command('git', ['-C', worktree, 'rev-parse', 'HEAD'])).stdout.trim()).toBe(initialHead);
      expect((await command('git', ['-C', worktree, 'status', '--short', '--', ...filenames])).stdout)
        .toContain('implementation.txt');
      const staleReviewer = await startLiveHandoffController({ gatewayUrl, podUrl: owner.podUrl, token: a.token, deviceOrigin });
      controllers.push(staleReviewer);
      const reviews = [];
      for (const [index, child] of children.entries()) {
        const submit = ['report', 'submit', '--task', child.taskId, '--run', child.runId,
          '--reviewer-run-id', r.runId, '--verdict', 'approved', '--summary', 'Independent Worker verification passed.',
          '--evidence', results.evidence[index].id];
        await expect(b.controller.invoke(['superagent', 'grant-reviewer',
          '--reviewer-run-id', child.runId, '--run-id', child.runId])).rejects.toThrow(/HTTP 400/);
        const grantReview = await b.controller.invoke(['superagent', 'grant-reviewer',
          '--reviewer-run-id', r.runId, '--run-id', child.runId]) as { review: { evidenceDigest: string } };
        const inspected = await r.controller.invoke(['superagent', 'reviewer-inspect', '--run-id', child.runId]) as {
          review: { evidenceDigest: string };
        };
        expect(inspected.review.evidenceDigest).toBe(grantReview.review.evidenceDigest);
        await expect(b.controller.invoke(submit)).rejects.toThrow(/HTTP 409/);
        expect(await r.controller.invoke(['superagent', 'reviewer-opinion', '--run-id', child.runId,
          '--evidence-digest', inspected.review.evidenceDigest, '--verdict', 'approved', '--summary',
          'The original attempt produced the assigned file.'])).toMatchObject({ review: { opinion: 'approved' } });
        // The same otherwise valid decision is rejected under the superseded identity.
        await expect(staleReviewer.invoke(submit)).rejects.toThrow(/HTTP 409/);
        expect(await store.listReports(context, { taskId: child.taskId })).toHaveLength(0);
        const review = await b.controller.invoke(submit) as { reportId: string };
        expect(review).toMatchObject({ ok: true, reportOutcome: 'accepted', evidenceCount: 1 });
        expect(review.reportId).toBeTruthy();
        if (revisedVersion) {
          expect(await store.getReport(context, review.reportId)).toMatchObject({
            run: child.runId, specification: specUrl.href, specRevision: 2,
            specEtag: revisedVersion.specEtag, evidence: [results.evidence[index].id],
          });
        }
        expect(await b.controller.invoke(submit)).toMatchObject({ reportId: review.reportId });
        expect(await store.listReports(context, { taskId: child.taskId })).toHaveLength(1);
        if (index === 0 && mode !== 'live') {
          const host = new SuperAgentHost({ store, taskService });
          expect(await host.currentReview(review.reportId, context)).toMatchObject({ id: review.reportId });
          await store.saveEvidence(context, {
            evidenceKind: 'test', about: child.taskId, task: child.taskId, run: child.runId,
            thread: results.records[index].thread, summary: 'A new check changes the evidence set.', outcome: 'passed',
          });
          expect(await host.currentReview(review.reportId, context)).toBeUndefined();
          await expect(b.controller.invoke(submit)).rejects.toThrow(/HTTP 409/);
          expect(await store.listReports(context, { taskId: child.taskId })).toHaveLength(1);
        }
        reviews.push(review);
      }
      expect(new Set(reviews.map(review => review.reportId)).size).toBe(2);

      // Negative 3: second handoff B -> C invalidates reviewer grant immediately.
      expect(await b.controller.invoke(['superagent', 'handoff', '--target-run-id', c.runId, '--operation-id', 'live-second-transfer']))
        .toMatchObject({ status: 'handed-off', current: { generation: 3 } });
      await expect(r.controller.invoke(['superagent', 'reviewer-discover', '--run-id', children[1].runId]))
        .rejects.toThrow(/HTTP 403/);
      await expect(r.controller.ask({
        operation: 'reviewer-admit-message', runId: children[1].runId, messageId: 'after-second-transfer', text: 'must fail',
      }, 1_000)).rejects.toThrow(/HTTP 403/);
      expect(live.calls.length).toBeGreaterThanOrEqual(4);
      expect(live.calls.every(call => call.status === 200 && call.session)).toBe(true);
      expect(new Set(live.calls.map(call => call.session)).size).toBe(2);
      if (mode !== 'live') return;
      const artifactDir = path.join(current, 'last-worktree-outputs');
      await mkdir(artifactDir, { recursive: true, mode: 0o700 });
      const artifacts = await Promise.all(filenames.map(async filename => {
        const file = await readFile(path.join(worktree, filename));
        await writeFile(path.join(artifactDir, filename), file, { mode: 0o600 });
        return { filename, sha256: createHash('sha256').update(file).digest('hex') };
      }));
      await writeFile(path.join(current, 'last-result.json'), JSON.stringify({
        source: 'live installed Pi through configured Xpod Gateway', model: live.model, modelCalls: live.calls.length,
        controllerPids: controllers.map(controller => controller.pid), aExitedBeforeReplies: true,
        generation: 2, device: deviceId, worktreeBase: initialHead,
        specReadBeforeAndAfterHandoff: true, workers: results.records.map(run => ({
          runId: run.id, taskId: run.task, attemptId: run.executionAttemptId,
        })), discovered, replies, controllerReadBothReceiptsBeforeFinish: true, artifacts, evidenceIds: results.evidence.map(item => item.id), reviews,
      }, null, 2), { mode: 0o600 });
    } finally {
      for (const controller of controllers.reverse()) await controller.close();
      await api?.resolve('apiServer').stop?.();
      await authority?.close();
      controllerDatabase?.close();
      await accountSession?.logout();
      await stack.stop();
      await rm(root, { recursive: true, force: true });
    }
  };
}

it.skipIf(process.env.XPOD_LIVE_SUPERAGENT_HANDOFF !== '1')(
  'hands off the controller while two real DeepSeek Workers stay on their original paired device attempts',
  handoffScenario('live'), 325_000);

it.skipIf(process.env.XPOD_TEST_SUPERAGENT_HANDOFF !== '1')(
  'replays real dispatches and reviews each Worker independently with scripted model responses',
  handoffScenario('scripted'), 325_000);

it.skipIf(process.env.XPOD_TEST_SUPERAGENT_CRASH !== '1')(
  'recovers two Worker attempts after a controller SIGKILL and real lease expiry with scripted model responses',
  handoffScenario('crash'), 480_000);
