import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import * as path from 'node:path';
import { ChatKitService } from '../../src/api/chatkit/service';
import { InMemoryStore, type StoreContext } from '../../src/api/chatkit/store';
import { AcpRunExecutionBackend } from '../helpers/AcpRunExecutionBackend';
import { createReviewedAcpInstallation } from '../../src/api/runs/createReviewedAcpInstallation';
import type { RunExecutionInput } from '../../src/api/runs/RunExecutionBackend';
import { launchFixture, reviewedClaudeFixture } from '../helpers/fixtureAcpLaunch';

function repoRoot(): string {
  return path.resolve(__dirname, '../..');
}

const fixtureAiConnection = {
  baseUrl: 'http://127.0.0.1:3000/v1',
  apiKey: 'sk-xpod-multi-agent-fixture',
  model: 'fixture-model',
};

function decodeSseEvents(chunks: Uint8Array[]): any[] {
  const text = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
  const events: any[] = [];
  for (const line of text.split('\n')) {
    if (!line.startsWith('data: ')) continue;
    const json = line.slice('data: '.length).trim();
    if (!json) continue;
    try {
      events.push(JSON.parse(json));
    } catch {
      // ignore
    }
  }
  return events;
}

async function collectStreamingEvents(service: ChatKitService, body: unknown, context: StoreContext): Promise<any[]> {
  const result = await service.process(JSON.stringify(body), context);
  if (result.type !== 'streaming') {
    throw new Error('Expected streaming result');
  }
  const chunks: Uint8Array[] = [];
  for await (const c of result.stream()) {
    chunks.push(c);
  }
  return decodeSseEvents(chunks);
}

function lastAssistantText(events: any[]): string {
  let text = '';
  for (const ev of events) {
    if (ev?.type === 'thread.item.updated' && ev.update?.type === 'assistant_message.content_part.text_delta') {
      text += ev.update.delta ?? '';
    }
  }
  return text;
}

function extractDelegateTask(secretaryText: string, who: 'claude' | 'codebuddy'): string {
  for (const line of secretaryText.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith('DELEGATE ') && trimmed.includes(`${who}:`)) {
      return trimmed.split(`${who}:`)[1].trim();
    }
  }
  return '';
}

describe('Multi-agent orchestration over ChatKit threads (service)', () => {
  const root = repoRoot();
  const agentScriptPath = path.join(root, 'tests/fixtures/acp-multi-agent.js');

  let store: InMemoryStore<StoreContext>;
  let service: ChatKitService<StoreContext>;
  const context: StoreContext = {
    userId: 'local-user',
    aiConnection: fixtureAiConnection,
  };

  beforeAll(() => {
    store = new InMemoryStore<StoreContext>();
    service = new ChatKitService<StoreContext>({
      store,
      aiProvider: {
        async *streamResponse() {
          yield 'not-used';
        },
      },
      enableAgentRuntime: true,
      acpExecutors: [ 'codex', 'codebuddy' ],
      runExecutionBackend: new AcpRunExecutionBackend(),
    });
  });

  afterAll(() => {
    store.clear();
  });

  it('aggregates results from a reviewed native Claude worker and a CodeBuddy fixture', async () => {
    const node = process.execPath;
    const workspaceRef = `file://localhost${root}`;

    const secretaryEvents = await collectStreamingEvents(service, {
      type: 'threads.create',
      params: { workspace: workspaceRef, input: undefined },
      metadata: {
        runtime: {
          runner: {
            type: 'codex',
            protocol: 'acp',
            allowCustomArgv: true,
            argv: [node, agentScriptPath, 'secretary'],
          },
        },
      },
    }, context);
    const secretaryThread = secretaryEvents.find((e) => e.type === 'thread.created')?.thread;
    const secretaryThreadId = secretaryThread?.id;
    expect(typeof secretaryThreadId).toBe('string');
    expect(secretaryThread?.metadata?.chat_id).toBeUndefined();

    const buddyEvents = await collectStreamingEvents(service, {
      type: 'threads.create',
      params: { workspace: workspaceRef, input: undefined },
      metadata: {
        runtime: {
          runner: {
            type: 'codebuddy',
            protocol: 'acp',
            allowCustomArgv: true,
            argv: [node, agentScriptPath, 'worker-codebuddy'],
          },
        },
      },
    }, context);
    const buddyThread = buddyEvents.find((e) => e.type === 'thread.created')?.thread;
    const buddyThreadId = buddyThread?.id;
    expect(typeof buddyThreadId).toBe('string');
    expect(buddyThread?.metadata?.chat_id).toBeUndefined();

    const secretaryRound1 = await collectStreamingEvents(service, {
      type: 'threads.add_user_message',
      params: {
        thread_id: secretaryThreadId,
        input: { content: [{ type: 'input_text', text: 'REQUEST: Please delegate two tasks and wait.' }] },
      },
    }, context);

    // ACP auth link should surface as a runtime effect for the secretary.
    expect(secretaryRound1.some((e) => e?.type === 'client_effect' && e?.effect?.effect_type === 'runtime.auth_required')).toBe(true);

    const secretaryText1 = lastAssistantText(secretaryRound1);
    expect(secretaryText1).toContain('DELEGATE');

    const claudeTask = extractDelegateTask(secretaryText1, 'claude');
    const buddyTask = extractDelegateTask(secretaryText1, 'codebuddy');
    expect(claudeTask.length).toBeGreaterThan(0);
    expect(buddyTask.length).toBeGreaterThan(0);

    const fixtureDirectory = path.join(root, '.test-data', 'multi-agent-orchestration');
    await mkdir(fixtureDirectory, { recursive: true });
    const nativeRoot = await mkdtemp(path.join(fixtureDirectory, 'native-'));
    let installation: Awaited<ReturnType<typeof createReviewedAcpInstallation>> | undefined;
    let claudeOut = '';
    try {
      const { reviewed } = reviewedClaudeFixture(nativeRoot);
      const workdir = path.join(nativeRoot, 'approved-workspace');
      await mkdir(workdir);
      const scope = { webId: 'https://issuer.example.test/alice/card#me', podIri: 'https://pod.example.test/alice/', deviceId: 'mini' };
      const workspace = new URL('workspace/', scope.podIri).href;
      const nativeContext: StoreContext = {
        userId: scope.webId,
        auth: { type: 'solid', webId: scope.webId, authorizedPodUrl: scope.podIri },
      };
      const launch = vi.fn((policy: Parameters<typeof launchFixture>[0]) =>
        launchFixture({ ...policy, env: { HOME: policy.sessionDir } }));
      installation = await createReviewedAcpInstallation({
        storageRoot: path.join(nativeRoot, 'storage'),
        executors: [reviewed],
        supervisor: { launch },
        resolveContext: async () => nativeContext,
        resolveWorkspace: async request => request.scope.deviceId === scope.deviceId
          && request.scope.webId === scope.webId && request.scope.podIri === scope.podIri
          && request.workspace === workspace ? { workdir } : undefined,
      });
      const { registry } = installation;
      expect(registry.taskExecutorStatuses?.()).toEqual([expect.objectContaining({
        runner: 'acp:claude', installed: true, probed: true, availability: 'unverified',
      })]);
      const confirmTurnCompleted = vi.fn();
      const input: RunExecutionInput = {
        runId: 'claude-fixture-run',
        threadId: 'claude-fixture-thread',
        prompt: claudeTask,
        conversation: [],
        config: { workspace, runner: { type: 'claude', protocol: 'acp' } },
        context: nativeContext,
        localExecution: { scope, requestId: 'claude-fixture-request', attemptId: randomUUID(), confirmTurnCompleted },
      };
      launch.mockClear();
      const refused = [];
      for await (const event of registry.start({
        ...input,
        config: { ...input.config, runner: { ...input.config.runner, argv: [node, agentScriptPath, 'worker-claude'] } },
      })) refused.push(event);
      expect(refused).toEqual([
        { type: 'error', message: 'The installed ACP executor does not accept caller-supplied argv' },
      ]);
      expect(launch).not.toHaveBeenCalled();
      expect(confirmTurnCompleted).not.toHaveBeenCalled();
      for await (const event of registry.start(input)) {
        expect(event.type).not.toBe('error');
        if (event.type === 'text') claudeOut += event.text;
      }
      expect(claudeOut).toBe(`echo:${claudeTask}`);
      expect(launch).toHaveBeenCalledOnce();
      expect(launch).toHaveBeenCalledWith(expect.objectContaining({
        workdir,
        descriptor: expect.objectContaining({ executable: reviewed.resolveDescriptor().executable }),
      }));
      expect(confirmTurnCompleted).toHaveBeenCalledOnce();
      expect(await installation.hasNativeSession?.({
        scope, workspace, executor: 'claude', threadId: input.threadId,
        runId: input.runId, attemptId: input.localExecution!.attemptId, signal: new AbortController().signal,
      })).toBe(true);
    } finally {
      try { await installation?.close?.(); } finally { await rm(nativeRoot, { recursive: true, force: true }); }
    }

    const buddyRun = await collectStreamingEvents(service, {
      type: 'threads.add_user_message',
      params: {
        thread_id: buddyThreadId,
        input: { content: [{ type: 'input_text', text: buddyTask }] },
      },
    }, context);
    const buddyOut = lastAssistantText(buddyRun).trim();
    expect(buddyOut).toContain('RESULT');

    const secretaryRound2 = await collectStreamingEvents(service, {
      type: 'threads.add_user_message',
      params: {
        thread_id: secretaryThreadId,
        input: {
          content: [{
            type: 'input_text',
            text: `RESULTS: claude=${claudeOut} | codebuddy=${buddyOut}`,
          }],
        },
      },
    }, context);
    const secretaryText2 = lastAssistantText(secretaryRound2);
    expect(secretaryText2).toContain('FINAL');
    expect(secretaryText2).toContain('claude=');
    expect(secretaryText2).toContain('codebuddy=');
  }, 30_000);
});
