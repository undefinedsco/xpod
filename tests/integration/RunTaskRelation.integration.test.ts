import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { expect, it } from 'vitest';
import { PodChatKitStore } from '../../src/api/chatkit/pod-store';
import { generateRunResourceId } from '../../src/api/runs/store';
import { resolveTaskResource } from '../../src/api/tasks/store';
import { XpodTestStack } from '../helpers/XpodTestStack';
import { loginWithClientCredentials, setupAccount } from './helpers/solidAccount';

// xpod worker finds a finished execution's Run with listRuns({ task: <relative Task id> }).
// The Pod stores the Run's task as an absolute IRI, so this proves the relative id still matches.
it('listRuns finds a Run by the relative Task id however its task relation was written', async () => {
  const directory = path.resolve('.test-data/run-task-relation');
  await mkdir(directory, { recursive: true });
  const root = await mkdtemp(path.join(directory, 'fixture-'));
  const stack = new XpodTestStack();
  try {
    await stack.start('local', { runtimeRoot: root, transport: 'port', apiOpen: false, logLevel: 'warn' });
    const owner = await setupAccount(stack.baseUrl, 'run-task-relation');
    if (!owner) throw new Error('Fixture could not provision Pod owner');
    const session = await loginWithClientCredentials(owner);
    const store = new PodChatKitStore({});
    const context = await store.createTrustedContext({ webId: owner.webId, podUrl: owner.podUrl, fetch: session.fetch });
    const createdAt = Math.floor(Date.now() / 1000);
    const thread = 'task/relation/index.ttl#thread_relation';
    const seed = async (key: string, task: string) => {
      const id = generateRunResourceId({ parentKind: 'task', parentKey: 'relation', key, createdAt });
      await store.saveRun({
        id, task, thread, workspace: owner.podUrl, runner: 'acp:claude', status: 'completed', createdAt, updatedAt: createdAt,
      }, context);
      return id;
    };
    const relativeTask = 'index.ttl#task_offer_relative';
    const absoluteTask = 'index.ttl#task_offer_absolute';
    const writtenRelative = await seed('run_relative', relativeTask);
    const writtenAbsolute = await seed('run_absolute', resolveTaskResource(owner.podUrl, absoluteTask));

    // What the Pod actually holds for the Run written with the relative id.
    const document = await (await session.fetch(new URL(`.data/${writtenRelative.split('#')[0]}`, owner.podUrl))).text();
    expect(document).toContain('task_offer_relative');
    expect(document).toMatch(/https?:\/\/[^\s>]*task_offer_relative/u);

    const ids = async (task: string) => (await store.listRuns({ task, limit: 1 }, context)).map(run => run.id);
    expect(await ids(relativeTask)).toEqual([ writtenRelative ]);
    expect(await ids(absoluteTask)).toEqual([ writtenAbsolute ]);
    expect(await ids(resolveTaskResource(owner.podUrl, absoluteTask))).toEqual([ writtenAbsolute ]);
    expect(await ids('index.ttl#task_unknown')).toEqual([]);
  } finally {
    await stack.stop();
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);
