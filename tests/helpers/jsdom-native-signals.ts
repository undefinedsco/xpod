import { transferableAbortController } from 'node:util';

/**
 * jsdom replaces AbortController/AbortSignal while Request and fetch stay Node's own, and Node's
 * undici only accepts its native signal. Browsers keep signals and fetch in one realm, so give the
 * jsdom environment Node's native abort primitives back; no DOM API under test takes a signal.
 */
export function useNativeAbortSignals(): void {
  const NativeAbortController = transferableAbortController().constructor as typeof AbortController;
  const NativeAbortSignal = new NativeAbortController().signal.constructor as typeof AbortSignal;
  if (globalThis.AbortController !== NativeAbortController) {
    globalThis.AbortController = NativeAbortController;
    globalThis.AbortSignal = NativeAbortSignal;
  }
}
