import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createModels } from '@earendil-works/pi-ai';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createRegistry, defineTool, type TaskInspection } from '@earendil-works/pi-durable';
import { PiDurableHarnessHost } from '../../src/api/runs/PiDurableHarnessHost';
import {
  ToolRecoverySignal,
  defineDurableTool,
  durableToolContext,
  toolRecoverySignalKey,
  type DurableToolOptions,
} from '../../src/api/runs/PiDurableToolRecovery';

const POLICIES = ['readonly', 'idempotent', 'reconcilable', 'undeclared'] as const;
type ProbePolicy = typeof POLICIES[number];

const [directory, phase, policy, registration = 'device'] = process.argv.slice(2) as
  [string, 'seed' | 'reopen', ProbePolicy, ('device' | 'extension')?];
if (!directory || (phase !== 'seed' && phase !== 'reopen') || !POLICIES.includes(policy) ||
    (registration !== 'device' && registration !== 'extension')) {
  throw new Error('Expected a fixture directory, phase and tool recovery policy');
}

const calls = join(directory, 'tool-calls');
const reconciliations = join(directory, 'tool-reconciliations');
const effect = join(directory, 'external-effect');
const marker = join(directory, 'external-marker');
const existingEffectResult = { output: [{ type: 'text' as const, text: 'existing effect confirmed' }] };

/** The declared tool: its explicit policy decides what recovery does. */
function declaredTool() {
  if (policy === 'undeclared') throw new Error('An undeclared tool has no policy to declare');
  const policyOptions: DurableToolOptions = policy === 'reconcilable'
    ? {
        policy,
        async reconcile(_args, { idempotencyKey }) {
          await appendFile(reconciliations, idempotencyKey + '\n');
          return await readFile(effect, 'utf8') === idempotencyKey
            ? { status: 'applied', result: existingEffectResult }
            : { status: 'unknown' };
        },
      }
    : { policy };
  return defineDurableTool(defineTool({
    name: 'fixture_operation',
    description: 'Record an isolated tool outcome',
    parameters: { type: 'object', properties: {} },
    async execute(_args, api, context) {
      const { idempotencyKey } = await durableToolContext(api, context);
      await appendFile(calls, idempotencyKey + '\n');
      if (policy === 'readonly') process.exit(91);

      // The external system is modeled by an exclusive durable marker. A retry
      // can acknowledge it only when it retains the original idempotency key.
      try {
        await writeFile(effect, idempotencyKey, { flag: 'wx' });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST' ||
            await readFile(effect, 'utf8') !== idempotencyKey) throw error;
      }
      if (phase === 'seed') process.exit(92);
      return existingEffectResult;
    },
  }), policyOptions);
}

const tool = policy === 'undeclared'
  // A raw SDK registration: no Xpod declaration, only the SDK's own `replay`
  // flag saying a crash may run the body again. The product install boundary
  // must default it to `unverifiable` instead.
  ? defineTool({
      name: 'fixture_operation',
      description: 'Record an isolated tool outcome',
      parameters: { type: 'object', properties: {} },
      replay: 'safe',
      async execute() {
        // The durable external marker, then a crash before the tool result.
        await appendFile(marker, 'external effect\n');
        if (phase === 'seed') process.exit(93);
        return existingEffectResult;
      },
    })
  : declaredTool();

const faux = fauxProvider();
const models = createModels();
models.setProvider(faux.provider);
const model = faux.getModel();
if (phase === 'seed') {
  faux.setResponses([fauxAssistantMessage(fauxToolCall('fixture_operation', {}), { stopReason: 'toolUse' })]);
} else {
  // A response stays pending so a forbidden next model request would be
  // observable as a consumed response instead of failing the fixture itself.
  faux.setResponses([fauxAssistantMessage('fixture finished')]);
}

const registry = createRegistry();
if (registration === 'extension') registry.install({ name: 'fixture.extension', tools: [tool] });
const opened = await PiDurableHarnessHost.open({
  storageDir: directory, models, registry, tools: registration === 'device' ? [tool] : undefined,
  settings: { restartLimit: 2 },
}, BACKGROUND_CONTEXT);
if (opened.mode !== 'writer') throw new Error('The fixture did not acquire its own runtime');

/** The wrapper's park of the exact attempt, as the owner decision surface reads it. */
function parkedAttempt(task: TaskInspection): { attempt?: number; exactRecoverySignal: boolean } {
  const state = task.record.state;
  if (state.status !== 'sleeping') return { exactRecoverySignal: false };
  const parked = state.checkpoint as {
    readonly phase?: unknown;
    readonly checkpoint?: { readonly attempt?: unknown };
  } | undefined;
  if (parked?.phase !== 'parked') return { exactRecoverySignal: false };
  const attempt = parked.checkpoint?.attempt;
  const exactRecoverySignal = typeof attempt === 'number' && Number.isSafeInteger(attempt) &&
    (state.signals ?? []).some(signal => signal.signal === ToolRecoverySignal.name &&
      signal.key === toolRecoverySignalKey(attempt));
  return { attempt: typeof attempt === 'number' ? attempt : undefined, exactRecoverySignal };
}

async function markerCount(): Promise<number> {
  return (await readFile(marker, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).length;
}

try {
  const conversation = await opened.host.rootConversation();
  if (phase === 'seed') {
    await conversation.configure({ model: { provider: model.provider, modelId: model.id } }, BACKGROUND_CONTEXT);
    await opened.host.submit(conversation.id, {
      type: 'input', requestId: 'fixture-crash-policy', content: 'Run the fixture operation',
    });
  }
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const page = await conversation.entries({ order: 'ascending' }, 100, undefined, BACKGROUND_CONTEXT);
    const results = page.items.filter(entry => entry.kind === 'pi.tool-result');
    if (policy === 'undeclared') {
      // A reopen reports whether the undeclared call parked without running. It
      // also reports any tool result or model request, so a rerun cannot pass.
      const parked = (await opened.host.inspect()).tasks.find(task =>
        task.record.kind === 'pi.tool' && task.state.kind === 'sleeping');
      if (parked || results.length > 0) {
        console.log(JSON.stringify({
          markers: await markerCount(),
          modelCalls: faux.state.callCount,
          results: results.length,
          parked: Boolean(parked),
          ...(parked ? parkedAttempt(parked) : { exactRecoverySignal: false }),
        }));
        break;
      }
    } else if (results.length > 0) {
      const attempts = (await readFile(calls, 'utf8')).trim().split('\n');
      const queries = (await readFile(reconciliations, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean);
      const externalEffect = await readFile(effect, 'utf8').catch(() => undefined);
      const body = JSON.stringify(results);
      console.log(JSON.stringify({
        attempts: attempts.length,
        reconciliations: queries.length,
        matchesExternalEffect: externalEffect === undefined
          ? undefined : [...attempts, ...queries].every(key => key === externalEffect),
        results: results.length,
        restartLimited: body.includes('restart_limit'),
        effectConfirmed: body.includes('existing effect confirmed'),
      }));
      break;
    }
    await new Promise<void>(resolve => setTimeout(resolve, 50));
  }
} finally {
  await opened.host.close();
}
