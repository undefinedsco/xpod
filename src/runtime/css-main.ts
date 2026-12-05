import { createRequire } from 'node:module';
import path from 'node:path';
import { PACKAGE_ROOT } from './package-root';
import { ensureSupportedBun } from './compat/ensureSupportedBun';
import { ensureBunUndiciCompat, ensureBunCommunitySolidServerJwkCompat } from './compat/ensureBunUndiciCompat';
import { createPackageRootPreferredAppRunner, type CssModuleLoaderOptions } from './runner/node/CommunitySolidServerCssRunner';
import { runCssCliLifecycle } from './css-cli-lifecycle';
import { closeAllIdentityConnections } from '../identity/drizzle/db';
import { closeSharedPostgresPools } from '../storage/database/PostgresPoolManager';

/** Canonical CSS process startup, shared by the service host and CSS module. */
export async function runCssCli(argv: string[] = process.argv, options: CssModuleLoaderOptions = {}): Promise<void> {
  await runCssCliLifecycle(async() => {
    ensureSupportedBun();
    ensureBunUndiciCompat();
    const css = process.env.XPOD_BUN_SINGLE_RUNTIME === '1'
      ? createRequire(path.join(PACKAGE_ROOT, 'package.json'))(path.join(PACKAGE_ROOT, 'node_modules/@solid/community-server/dist/__bundle__.cjs')) as typeof import('@solid/community-server')
      : await import('@solid/community-server');
    ensureBunCommunitySolidServerJwkCompat(css);
    const app = await createPackageRootPreferredAppRunner(css.AppRunner, PACKAGE_ROOT, options).createCli(argv);
    return {
      start: () => app.start(),
      async stop() {
        await app.stop();
        await closeAllIdentityConnections();
        await closeSharedPostgresPools();
      },
    };
  }, (error: unknown) => {
    process.stderr.write(`CSS shutdown failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
