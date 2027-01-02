import { describe, expect, it } from 'vitest';
import { InMemoryStore, type StoreContext } from '../../../src/api/chatkit/store';
import { ASSISTANT_TASK_TOOL_NAMES, createPodAssistantTaskTools } from '../../../src/api/runs/PodAssistantTasks';

const POD = 'https://pod.example/alice/';
const THREAD = `${POD}.data/chat/default/index.ttl#thread_1`;
const PREFIXES = '@prefix udfs: <https://undefineds.co/ns#> . @prefix dcterms: <http://purl.org/dc/terms/> . @prefix xsd: <http://www.w3.org/2001/XMLSchema#> . @prefix ldp: <http://www.w3.org/ns/ldp#> .\n';
const target = (device: string, label: string, workspace: string, seen = new Date(), runner = 'acp:claude', model?: string, id = `${workspace.length}`): string =>
  `<#${id}> a udfs:WorkerTarget ; udfs:executionDeviceId "${device}" ; dcterms:title "${label}" ; udfs:workspace <${workspace}> ; udfs:runner "${runner}" ${model ? `; udfs:model "${model}" ` : ''}; dcterms:modified "${seen.toISOString()}"^^xsd:dateTime .\n`;

function setup(documents: Record<string, string>) {
  const store = new InMemoryStore<StoreContext>();
  const context: StoreContext = { userId: 'alice' };
  const fetchPod = (async (url: string) => {
    if (url === `${POD}.data/worker/`) return new Response(`${PREFIXES}<> ldp:contains ${Object.keys(documents).map(name => `<${name}>`).join(', ') || '<none>'} .`);
    if (url === `${POD}.data/task/index.ttl`) {
      return new Response(PREFIXES + (await store.listTasks({}, context)).map(({ id, status, title, prompt, notes, metadata }) => {
        const key = id.split('#')[1];
        return `<#${key}> udfs:status "${status}" ; dcterms:title "${title}" ; udfs:instruction "${prompt}" ${notes ? `; dcterms:description "${notes}" ` : ''}; udfs:metadata <#${key}-meta> .
          <#${key}-meta> udfs:executionDeviceId "${metadata!.executionDeviceId}" ; udfs:runner "${metadata!.runner}" .`;
      }).join('\n'));
    }
    const text = documents[url.slice(`${POD}.data/worker/`.length)];
    return text === undefined ? new Response('', { status: 404 }) : new Response(PREFIXES + text);
  }) as unknown as typeof fetch;
  const tools = createPodAssistantTaskTools({ access: { podUrl: POD, fetch: fetchPod }, store, context, thread: THREAD });
  const use = async (name: typeof ASSISTANT_TASK_TOOL_NAMES[number], args: Record<string, unknown> = {}): Promise<string> =>
    ((await tools.find(tool => tool.name === name)!.execute('call', args as never, undefined, undefined, undefined as never)).content[0] as { text: string }).text;
  return { store, context, use, tasks: () => store.listTasks({}, context) };
}

describe('handing work to the machines of the owner', () => {
  it('writes the task for the machine, once per turn, with the way back to this chat', async () => {
    const { use, tasks } = setup({ 'mini.ttl': target('worker-1', 'Mac mini', 'https://pod.example/alice/workspaces/app/') });
    expect(await use('list_devices')).toContain('Mac mini (device_id worker-1), acp:claude, https://pod.example/alice/workspaces/app/: online');
    const [ first, again ] = await Promise.all([ use('dispatch_task', { instruction: 'Run the tests' }), use('dispatch_task', { instruction: 'Run the tests' }) ]);
    expect(again).toBe(first);
    const [ task, ...others ] = await tasks();
    expect(others).toEqual([]);
    expect(task).toMatchObject({ prompt: 'Run the tests', status: 'active', source: THREAD, workspace: 'https://pod.example/alice/workspaces/app/',
      metadata: { agentId: 'worker', runner: 'acp:claude', executionDeviceId: 'worker-1', notifyOnFinish: true } });
    expect(task.id).toMatch(/^index\.ttl#task-[a-z0-9]{12}$/u);
  });

  it('asks where when several places fit, and refuses when none does', async () => {
    const { use, tasks } = setup({ 'mini.ttl': target('worker-1', 'Mac mini', 'https://pod.example/alice/a/') + target('worker-1', 'Mac mini', 'https://pod.example/alice/bb/') });
    expect(await use('dispatch_task', { instruction: 'x' })).toContain('Several places fit');
    expect(await use('dispatch_task', { instruction: 'x', device_id: 'other' })).toContain('No machine takes tasks');
    expect(await tasks()).toEqual([]);
    expect(await use('dispatch_task', { instruction: 'x', device_id: 'Mac mini', workspace: 'https://pod.example/alice/bb/' })).toContain('was written');
    expect(await tasks()).toHaveLength(1);
  });

  it('says when a machine is probably off, and when there is none', async () => {
    expect(await setup({ 'mini.ttl': target('worker-1', 'Mac mini', `${POD}a/`, new Date(Date.now() - 3_600_000)) }).use('list_devices')).toContain('probably off');
    expect(await setup({}).use('list_devices')).toContain('No machine takes tasks');
  });

  it('reads results and stops a task, but not one that has ended', async () => {
    const { store, context, use, tasks } = setup({ 'mini.ttl': target('worker-1', 'Mac mini', `${POD}a/`) });
    await use('dispatch_task', { instruction: 'Run the tests', title: 'Tests' });
    const [ task ] = await tasks();
    const id = task.id.split('#')[1];
    await store.saveTask({ ...task, notes: '12 passed' }, context);
    expect(await use('list_tasks')).toContain(`[active] Tests (task_id ${id}, acp:claude) — 12 passed`);
    expect(await use('get_task_result', { task_id: id })).toContain('Asked: Run the tests\nReported: 12 passed');
    expect(await use('stop_task', { task_id: id })).toContain('cancelled');
    expect((await tasks())[0].status).toBe('cancelled');
    expect(await use('stop_task', { task_id: id })).toContain('already ended');
    expect(await use('get_task_result', { task_id: 'task-none' })).toContain('no such task');
  });

  it('lists and dispatches the matching WorkerTarget when a runner advertises multiple models', async () => {
    const workspace = `${POD}workspaces/app/`;
    const now = new Date();
    const { use, tasks } = setup({
      'mini.ttl':
        target('worker-1', 'Mac mini', workspace, now, 'acp:codex', 'gpt-6.3-astra', 'target-1') +
        target('worker-1', 'Mac mini', workspace, now, 'acp:codex', 'gpt-6.1-terra', 'target-2'),
    });
    const listed = await use('list_devices');
    expect(listed).toContain(`acp:codex, model gpt-6.3-astra, ${workspace}: online`);
    expect(listed).toContain(`acp:codex, model gpt-6.1-terra, ${workspace}: online`);

    expect(await use('dispatch_task', {
      instruction: 'Check models', device_id: 'worker-1', workspace, runner: 'acp:codex', model: 'opus',
    })).toContain('No machine takes tasks');
    expect(await tasks()).toEqual([]);

    const replyTerra = await use('dispatch_task', {
      instruction: 'Check models', device_id: 'worker-1', workspace, runner: 'acp:codex', model: 'gpt-6.1-terra',
    });
    expect(replyTerra).toContain('acp:codex, model gpt-6.1-terra');

    const replyAstra = await use('dispatch_task', {
      instruction: 'Check models', device_id: 'worker-1', workspace, runner: 'acp:codex', model: 'gpt-6.3-astra',
    });
    expect(replyAstra).toContain('acp:codex, model gpt-6.3-astra');

    const saved = await tasks();
    expect(saved).toHaveLength(2);
    expect(saved.map(task => task.metadata?.model).sort()).toEqual([ 'gpt-6.1-terra', 'gpt-6.3-astra' ]);
  });
});
