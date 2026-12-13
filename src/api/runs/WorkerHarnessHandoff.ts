import { randomUUID } from 'node:crypto';
import type { LocalRunDispatchStore } from './LocalRunDispatchStore';
import type { RunProjectionScope } from './RunProjectionIdentity';

export interface WorkerHandoffPacket {
  readonly version: 1;
  readonly taskId: string;
  readonly runId: string;
  readonly deviceId: string;
  readonly workspacePath: string;
  readonly fromHarness: string;
  readonly toHarness: string;
  readonly fromAttemptId: string;
  readonly toAttemptId: string;
  readonly specRef?: string;
  readonly summary: string;
  readonly completedSteps: readonly string[];
  readonly gitStatusSummary?: string;
  readonly pendingMessageIds: readonly string[];
  readonly createdAt: number;
}

const HARNESS_PATTERN = /^[a-zA-Z0-9][\w.:-]{0,255}$/u;
const MAX_DISPATCH_LABEL = 256;
const MAX_SUMMARY = 4000;
const MAX_STEP = 500;
const MAX_STEPS = 40;
const MAX_PENDING_MESSAGES = 50;

function isDispatchLabel(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_DISPATCH_LABEL && value.trim() === value;
}

function clip(value: string, max: number): string {
  const text = value.trim();
  if (text.length <= max) return text;
  return max <= 1 ? '…'.slice(0, max) : `${text.slice(0, max - 1)}…`;
}

export function buildWorkerHandoffPrompt(packet: WorkerHandoffPacket): string {
  const lines: string[] = [
    '# Worker Harness Continuation',
    `Task: ${packet.taskId}`,
    `Run: ${packet.runId}`,
    `Device: ${packet.deviceId}`,
    `Workspace: ${packet.workspacePath}`,
    `Harness switch: ${packet.fromHarness} -> ${packet.toHarness}`,
    `Attempt switch: ${packet.fromAttemptId} -> ${packet.toAttemptId}`,
  ];
  const specRef = packet.specRef?.trim();
  if (specRef) lines.push(`Spec: ${clip(specRef, MAX_STEP)}`);
  lines.push('', '## Summary', clip(packet.summary, MAX_SUMMARY));
  const steps = packet.completedSteps.map(step => step.trim()).filter(Boolean).slice(0, MAX_STEPS);
  lines.push('', '## Completed steps');
  if (steps.length === 0) lines.push('- (none recorded)');
  else for (const step of steps) lines.push(`- ${clip(step, MAX_STEP)}`);
  const gitStatusSummary = packet.gitStatusSummary?.trim();
  if (gitStatusSummary) lines.push('', '## Git status', clip(gitStatusSummary, MAX_SUMMARY));
  const pendingIds = packet.pendingMessageIds.map(id => id.trim()).filter(Boolean);
  lines.push('', '## Pending inbox messages');
  if (pendingIds.length === 0) {
    lines.push('- (none pending)');
  } else {
    for (const id of pendingIds.slice(0, MAX_PENDING_MESSAGES)) lines.push(`- ${clip(id, 200)}`);
    if (pendingIds.length > MAX_PENDING_MESSAGES) {
      lines.push(`- (+${pendingIds.length - MAX_PENDING_MESSAGES} more pending messages in device inbox)`);
    }
    lines.push(
      '',
      'Read these pending messages from the neutral device inbox for this Run before continuing;',
      'reply through the same inbox so the owner sees a single neutral thread.',
    );
  }
  lines.push(
    '',
    'Continue the task in place in the same workspace. Do not repeat completed steps.',
    'Never paste raw secrets or vendor private session identifiers into replies.',
  );
  return lines.join('\n');
}

export interface SwitchWorkerHarnessInput {
  readonly dispatch: Pick<LocalRunDispatchStore, 'findProjection' | 'handoffWorkerInboxToAttempt'>;
  readonly scope: RunProjectionScope;
  readonly runId: string;
  readonly toHarness: string;
  readonly toAttemptId?: string;
  readonly workspacePath: string;
  readonly specRef?: string;
  readonly summary: string;
  readonly completedSteps?: readonly string[];
  readonly gitStatusSummary?: string;
  readonly expectedFromAttemptId?: string;
  readonly stopPreviousHarness?: (ctx: { runId: string; attemptId: string; harness: string }) => Promise<void> | void;
  readonly startNextHarness?: (ctx: { packet: WorkerHandoffPacket; continuationPrompt: string }) => Promise<void> | void;
  readonly now?: () => number;
}

export interface SwitchWorkerHarnessResult {
  readonly packet: WorkerHandoffPacket;
  readonly continuationPrompt: string;
  readonly resetMessageIds: readonly string[];
}

export async function switchWorkerHarnessInPlace(
  input: SwitchWorkerHarnessInput,
): Promise<SwitchWorkerHarnessResult> {
  const { dispatch, scope, runId } = input;
  const admitted = dispatch.findProjection(runId, scope);
  if (!admitted?.seed.task) throw new Error('Unknown Run cannot be switched');
  if (input.expectedFromAttemptId !== undefined && admitted.receipt.attemptId !== input.expectedFromAttemptId) {
    throw new Error('Stale Worker execution attempt cannot be switched');
  }
  const toHarness = input.toHarness.trim();
  if (!HARNESS_PATTERN.test(toHarness)) throw new Error('Invalid target Harness identifier');
  if (toHarness === admitted.seed.runner) throw new Error('Target Harness must differ from current Harness');
  if (admitted.seed.continueFrom !== undefined && toHarness !== 'pi:pi' && !toHarness.startsWith('acp:')) {
    throw new Error('Continuation Run requires a pi:pi or acp:* target Harness');
  }
  const toAttemptId = input.toAttemptId ?? randomUUID();
  if (!isDispatchLabel(toAttemptId)) {
    throw new Error('Invalid replacement execution attempt');
  }
  if (toAttemptId === admitted.receipt.attemptId) {
    throw new Error('Replacement attempt ID must differ from current attempt ID');
  }
  const summary = input.summary.trim();
  if (!summary) throw new Error('Harness handoff summary is required');
  const workspacePath = input.workspacePath.trim();
  if (!workspacePath) throw new Error('Harness handoff workspace path is required');
  const specRef = input.specRef?.trim() || undefined;
  const gitStatusSummary = input.gitStatusSummary?.trim() || undefined;
  const completedSteps = (input.completedSteps ?? []).map(step => step.trim()).filter(Boolean);

  await input.stopPreviousHarness?.({
    runId,
    attemptId: admitted.receipt.attemptId,
    harness: admitted.seed.runner,
  });

  const handoff = dispatch.handoffWorkerInboxToAttempt({
    runId,
    newAttemptId: toAttemptId,
    newRunner: toHarness,
  });

  const packet: WorkerHandoffPacket = {
    version: 1,
    taskId: admitted.seed.task,
    runId,
    deviceId: scope.deviceId,
    workspacePath,
    fromHarness: admitted.seed.runner,
    toHarness,
    fromAttemptId: handoff.previousAttemptId,
    toAttemptId,
    ...(specRef ? { specRef } : {}),
    summary,
    completedSteps,
    ...(gitStatusSummary ? { gitStatusSummary } : {}),
    pendingMessageIds: [...handoff.pendingMessageIds],
    createdAt: (input.now ?? Date.now)(),
  };
  const continuationPrompt = buildWorkerHandoffPrompt(packet);

  await input.startNextHarness?.({ packet, continuationPrompt });

  return { packet, continuationPrompt, resetMessageIds: handoff.resetMessageIds };
}
