import { spawnSync } from 'node:child_process';

declare const __XPOD_PACKAGED_CAPABILITIES__: boolean;

/** Prefer Bun; Node is a compatibility fallback when Bun is not installed. */
export function resolveJsRuntime(options: {
  isBun?: boolean;
  execPath?: string;
  findBun?: () => string | undefined;
} = {}): { command: string; isBun: boolean } {
  const execPath = options.execPath ?? process.execPath;
  if (options.isBun ?? (typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined')) {
    return { command: execPath, isBun: true };
  }
  const bun = (options.findBun ?? findBunExecutable)();
  return bun ? { command: bun, isBun: true } : { command: execPath, isBun: false };
}

function findBunExecutable(): string | undefined {
  const result = spawnSync('bun', ['--no-env-file', '-e', 'process.stdout.write(process.execPath)'], {
    encoding: 'utf8', timeout: 5_000, windowsHide: true,
  });
  return result.status === 0 ? result.stdout.trim() || undefined : undefined;
}

export function jsEntrypointArgs(entrypoint: string, isBun: boolean): string[] {
  if (!isBun) {
    if (!entrypoint.endsWith('.ts')) return [entrypoint];
    if (typeof __XPOD_PACKAGED_CAPABILITIES__ === 'undefined' || !__XPOD_PACKAGED_CAPABILITIES__) {
      return ['-r', require.resolve('ts-node/register/transpile-only'), entrypoint];
    }
    throw new Error('Packaged services require compiled JavaScript entrypoints');
  }
  // A child service runs on the environment its parent decided for it. Without this, Bun loads
  // whichever .env files happen to sit in the child's cwd, so a checkout's developer env files
  // leak into a runtime that was started standalone (`bun run local` already loads them once, for
  // the parent, on purpose).
  return ['--no-env-file', entrypoint];
}
