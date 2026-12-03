#!/usr/bin/env node
import { ensureSupportedBun } from '../runtime/compat/ensureSupportedBun';
import '../runtime/configure-drizzle-solid';
import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import { createRequire } from 'node:module';
import path from 'node:path';
import { PACKAGE_ROOT } from '../runtime/package-root';

// Known subcommands
const KNOWN_COMMANDS = [
  'get', 'put', 'patch', 'delete', 'head', 'list',
  'rdf', 'obj', 'secret', 'server', 'start', 'stop', 'status', 'logs',
  'auth', 'login', 'import', 'pod',
  'account', 'backup', 'restore', 'doctor', 'agent-fs',
  'task', 'report',
];

function createRootParser() {
  return yargs(hideBin(process.argv))
    .scriptName('xpod')
    .usage('$0 <command> [options]')
    .epilog(`Commands: ${KNOWN_COMMANDS.join(', ')}`)
    .help()
    .version();
}

async function createCommandParser() {
  const [
    { startCommand },
    { stopCommand },
    { statusCommand },
    { logsCommand },
    { serverCommand },
    { getCommand, putCommand, patchCommand, deleteCommand, headCommand, listCommand },
    { rdfCommand },
    { objCommand },
    { secretCommand },
    { authCommand },
    { loginCommandModule },
    { importCommand },
    { podCommand },
    { accountCommand },
    { backupCommand, restoreCommand },
    { doctorCommand },
    { agentFsCommand },
    { taskCommand },
    { reportCommand },
  ] = await Promise.all([
    import('./commands/start'),
    import('./commands/stop'),
    import('./commands/status'),
    import('./commands/logs'),
    import('./commands/server'),
    import('./commands/resource'),
    import('./commands/rdf'),
    import('./commands/obj'),
    import('./commands/secret'),
    import('./commands/auth'),
    import('./commands/login'),
    import('./commands/import'),
    import('./commands/pod'),
    import('./commands/account'),
    import('./commands/backup'),
    import('./commands/doctor'),
    import('./commands/agent-fs'),
    import('./commands/task'),
    import('./commands/report'),
  ]);

  return createRootParser()
    .command(startCommand)
    .command(stopCommand)
    .command(statusCommand)
    .command(logsCommand)
    .command(serverCommand)
    .command(getCommand)
    .command(putCommand)
    .command(patchCommand)
    .command(deleteCommand)
    .command(headCommand)
    .command(listCommand)
    .command(rdfCommand)
    .command(objCommand)
    .command(secretCommand)
    .command(authCommand)
    .command(loginCommandModule)
    .command(importCommand)
    .command(podCommand)
    .command(accountCommand)
    .command(backupCommand)
    .command(restoreCommand)
    .command(doctorCommand)
    .command(agentFsCommand)
    .command(taskCommand)
    .command(reportCommand)
    .strict()
    .help()
    .version();
}

async function main() {
  ensureSupportedBun();
  const argv = process.argv.slice(2);
  if (argv[0] === 'agent-fs' && argv[1] === 'rg') {
    const { runRgWrapperMain } = await import('./agent-fs/rg-entry');
    await runRgWrapperMain(argv.slice(2));
    return;
  }
  if (argv[0] === '__internal-api') {
    await import('../api/main');
    return;
  }
  if (argv[0] === '__internal-css') {
    process.argv = [process.argv[0], process.argv[1], ...argv.slice(1)];
    const { ensureBunUndiciCompat, ensureBunCommunitySolidServerJwkCompat } = await import('../runtime/compat/ensureBunUndiciCompat');
    ensureBunUndiciCompat();
    // The packaged module has CSS asset-path patches. An inlined copy in the
    // CLI bundle would resolve Components.js assets relative to the wrong file.
    const css = process.env.XPOD_BUN_SINGLE_RUNTIME === '1'
      ? createRequire(path.join(PACKAGE_ROOT, 'package.json'))(path.join(PACKAGE_ROOT, 'node_modules/@solid/community-server/dist/__bundle__.cjs')) as typeof import('@solid/community-server')
      : await import('@solid/community-server');
    ensureBunCommunitySolidServerJwkCompat(css);
    const { AppRunner } = css;
    await new AppRunner().runCli(process.argv);
    return;
  }
  const wantsRootHelp = argv.length === 0 || argv[0] === 'help' || argv[0] === '--help' || argv[0] === '-h';
  const wantsVersion = argv[0] === '--version' || argv[0] === '-v';

  if (wantsRootHelp || wantsVersion) {
    const parser = wantsRootHelp ? await createCommandParser() : createRootParser();
    parser.parse(wantsVersion ? [ '--version' ] : [ '--help' ]);
    return;
  }

  (await createCommandParser())
    .demandCommand(1, 'Please specify an operations command')
    .parse();
}

main().catch((error) => {
  console.error('Fatal error:', error);
  process.exit(1);
});
