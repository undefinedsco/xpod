import { expect, test } from 'bun:test';
import yargs from 'yargs';
import { buildTaskDispatchSparqlUpdate, taskCommand, type TaskDispatchClientInput } from '../src/commands/task';

test('dispatch writes the explicit work key on metadata alongside supersedes', () => {
  const update = buildTaskDispatchSparqlUpdate({
    instruction: 'Build the replacement',
    workKey: 'build_v2-1',
    supersedesTaskId: 'task-old',
  });
  expect(update).toMatch(/<#task-[a-f0-9]+-meta> udfs:workKey "build_v2-1"/);
  expect(update).toContain('udfs:supersedesTaskId "task-old"');
});

test('legacy dispatch does not invent a work key', () => {
  expect(buildTaskDispatchSparqlUpdate({ instruction: 'Legacy task' })).not.toContain('udfs:workKey');
});

test.each(['', ' key', 'key ', 'key\n', 'a.b', 'a/b', 'é', 'a'.repeat(129), null, 42])(
  'dispatch rejects invalid work key %p without normalization', (workKey) => {
    expect(() => buildTaskDispatchSparqlUpdate({
      instruction: 'Build',
      workKey,
    } as TaskDispatchClientInput)).toThrow(/workKey/);
  },
);

test('dispatch accepts the maximum work key length unchanged', () => {
  const key = 'A'.repeat(128);
  expect(buildTaskDispatchSparqlUpdate({ instruction: 'Build', workKey: key }))
    .toContain('udfs:workKey "' + key + '"');
});

test('dispatch help documents managed work keys and replacement semantics', async () => {
  const help = await new Promise<string>((resolve, reject) => {
    yargs().wrap(null).command(taskCommand).help().exitProcess(false)
      .parse('task dispatch --help', (error, _argv, output) => error ? reject(error) : resolve(output));
  });
  expect(help).toContain('--work-key');
  expect(help).toMatch(/required.*managed/i);
  expect(help).toMatch(/new key.*--supersedes/i);
});
