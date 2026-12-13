import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { defineTool } from '@earendil-works/pi-durable';
import {
  applyDurableToolDefaults,
  createLocalPiApprovalTool,
  defineDurableTool,
  requestApprovalTool,
} from '../../src/api/runs/PiDurableToolRecovery';

const run = promisify(execFile);
const fixture = path.resolve('tests/helpers/piDurableCrashProbe.ts');
const root = path.resolve('.test-data/pi-durable-crash-policies');

type Policy = 'readonly' | 'idempotent' | 'reconcilable' | 'undeclared';

async function invoke(directory: string, phase: 'seed' | 'reopen', policy: Policy,
  registration: 'device' | 'extension' = 'device') {
  try {
    const { stdout } = await run(process.env.BUN_BIN ?? 'bun', ['--no-env-file', fixture, directory, phase, policy, registration], {
      timeout: 12_000, encoding: 'utf8',
    });
    return { code: 0, result: JSON.parse(stdout.trim()) as unknown };
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code !== 91 && code !== 92 && code !== 93) throw error;
    return { code };
  }
}

async function inFixture(policy: Policy, exercise: (directory: string) => Promise<void>) {
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(path.join(root, policy + '-'));
  try {
    await exercise(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

it('commits one restart-limit result instead of starting a read-only tool a third time', async () => {
  await inFixture('readonly', async directory => {
    expect((await invoke(directory, 'seed', 'readonly')).code).toBe(91);
    expect((await invoke(directory, 'reopen', 'readonly')).code).toBe(91);
    const limited = await invoke(directory, 'reopen', 'readonly');
    expect(limited).toEqual({ code: 0, result: {
      attempts: 2, reconciliations: 0, results: 1, restartLimited: true, effectConfirmed: false,
    } });
    expect(await invoke(directory, 'reopen', 'readonly')).toEqual(limited);
  });
}, 30_000);

it.each([
  ['idempotent', 2, 0],
  ['reconcilable', 1, 1],
] as const)('recovers a %s operation whose external effect preceded a crash', async (policy, attempts, reconciliations) => {
  await inFixture(policy, async directory => {
    expect((await invoke(directory, 'seed', policy)).code).toBe(92);
    const recovered = await invoke(directory, 'reopen', policy);
    expect(recovered).toEqual({ code: 0, result: {
      attempts, reconciliations, matchesExternalEffect: true, results: 1,
      restartLimited: false, effectConfirmed: true,
    } });
    expect(await invoke(directory, 'reopen', policy)).toEqual(recovered);
  });
}, 30_000);

// An SDK-native registration carrying only `replay: 'safe'` bypasses
// `defineDurableTool` entirely. Left alone, the SDK would run its body again on
// recovery, repeating the external effect. The product install boundary must
// default it to `unverifiable`: after the crash the call parks for the owner,
// with no second marker, no tool result and no next model request.
it.each(['device', 'extension'] as const)('parks an undeclared raw replay-safe %s tool after a crash', async registration => {
  await inFixture('undeclared', async directory => {
    expect((await invoke(directory, 'seed', 'undeclared', registration)).code).toBe(93);
    const parked = { code: 0, result: {
      markers: 1, modelCalls: 0, results: 0, parked: true, attempt: 1, exactRecoverySignal: true,
    } };
    // A later reopen observes the same single park; nothing reruns.
    expect(await invoke(directory, 'reopen', 'undeclared', registration)).toEqual(parked);
    expect(await invoke(directory, 'reopen', 'undeclared', registration)).toEqual(parked);
  });
}, 30_000);

it('defaults only undeclared registrations and keeps program declarations intact', () => {
  const raw = defineTool({
    name: 'raw_effect', description: 'raw SDK registration', parameters: { type: 'object', properties: {} },
    replay: 'safe',
    async execute() {
      return { output: [{ type: 'text', text: 'raw' }] };
    },
  });
  const declared = defineDurableTool(raw, { policy: 'idempotent' });
  const [defaulted] = applyDurableToolDefaults([raw, declared, requestApprovalTool]);
  // The raw registration gets the safe default as a new registration; its own
  // `replay: 'safe'` no longer decides what happens after a crash.
  expect(defaulted).not.toBe(raw);
  expect(defaulted?.replay).toBe('safe');
  expect(defaulted?.name).toBe('raw_effect');
  // A program declaration is the same object: its policy is never overwritten.
  expect(applyDurableToolDefaults([declared])[0]).toBe(declared);
  // Applying the boundary again is a no-op: a defaulted tool is a declaration.
  expect(applyDurableToolDefaults([defaulted!])[0]).toBe(defaulted);
  // Listing one raw registration twice yields one wrapper, not nested policies.
  const [first, second] = applyDurableToolDefaults([raw, raw]);
  expect(first).toBe(second);
  // Both approval helpers are declared safe to repeat, so an already parked
  // approval keeps its exact original signal instead of becoming manual
  // side-effect recovery.
  expect(applyDurableToolDefaults([requestApprovalTool])[0]).toBe(requestApprovalTool);
  const localApproval = createLocalPiApprovalTool({ binding: { listCandidates: () => [] } });
  expect(applyDurableToolDefaults([localApproval])[0]).toBe(localApproval);
});
