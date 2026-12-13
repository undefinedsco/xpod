import type { LocalRunDispatchStore, LocalRunProjectionBinding } from './LocalRunDispatchStore';
import type { RunProjectionOutbox, RunProjectionSnapshot } from './RunProjectionOutbox';

type NativeRunObserver = {
  readonly mode: 'writer' | 'readonly';
  observeRunSubmission(binding: LocalRunProjectionBinding): Promise<Pick<RunProjectionSnapshot, 'status' | 'startedAt'>>;
};

/** Use the Pi task graph as a wake-up; each pass reads the canonical submission. */
export async function watchLocalPiRuns(
  dispatch: LocalRunDispatchStore,
  outbox: RunProjectionOutbox,
  native: NativeRunObserver & {
    watchProjection(sink: () => Promise<void>): Promise<{ stop(): Promise<void> }>;
  },
  onReconciled?: (enteredWaitingInput: boolean) => void,
  onNativeChange?: () => void,
): Promise<{ reconcile(): Promise<void>; stop(): Promise<void> } | undefined> {
  if (native.mode !== 'writer') return undefined;
  let tail = Promise.resolve();
  const reconcile = (): Promise<void> => {
    const next = tail.then(async () => {
      onReconciled?.(await reconcileLocalPiRuns(dispatch, outbox, native));
    });
    tail = next.catch(() => undefined);
    return next;
  };
  const watcher = await native.watchProjection(async () => {
    await reconcile();
    onNativeChange?.();
  });
  return {
    reconcile,
    async stop() {
      await watcher.stop();
      await tail;
    },
  };
}

/** Rebuild pending Pod state from the scope's committed Pi submissions. */
export async function reconcileLocalPiRuns(
  dispatch: LocalRunDispatchStore,
  outbox: RunProjectionOutbox,
  native: NativeRunObserver,
  now: () => number = Date.now,
): Promise<boolean> {
  if (native.mode !== 'writer') return false;
  let enteredWaitingInput = false;
  for (const binding of dispatch.pendingNativeProjections()) {
    const { status, startedAt } = await native.observeRunSubmission(binding);
    const changed = outbox.reconcileNativeStatus({ runId: binding.runId, status, startedAt, updatedAt: now() });
    if (changed && status === 'waiting_input') enteredWaitingInput = true;
    if (outbox.isTerminal(status)) dispatch.confirmTerminalProjection(binding);
  }
  return enteredWaitingInput;
}
