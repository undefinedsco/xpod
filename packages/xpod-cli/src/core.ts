import yargs from 'yargs';
import { writeSync } from 'node:fs';
import { MODULE_CATALOG, moduleDefinition } from './module-catalog';
import { ModuleStore } from './module-store';
import { writeJsonResult } from './lib/output';
import { XPOD_CLI_VERSION } from './manifest';
import { runnerCommand } from './commands/runner';
import { startCommand } from './commands/start';

import { moduleStoreContext } from './module-store-context';
export { moduleStoreContext } from './module-store-context';

/** Public CLI contains client operations and the module host, never server or AFS code. */
export async function runCli(args: string[], store = new ModuleStore(moduleStoreContext())): Promise<number> {
  const module = moduleDefinition(args[0]);
  if (module?.kind === 'executable') return store.run(module.id, args.slice(1));
  // The worker needs the agent runtime, which the default CLI build does not carry.
  if (args[0] === 'worker') return store.run('api', [ 'agent-worker', ...args.slice(1) ]);
  const [auth, login, resources, pod, device, superagent, rdf, task, report, mesh, sessions] = await Promise.all([
    import('./commands/auth'), import('./commands/login'), import('./commands/resource'), import('./commands/pod'),
    import('./commands/device'), import('./commands/superagent-control'), import('./commands/rdf'), import('./commands/task'), import('./commands/report'),
    import('./commands/mesh'), import('./commands/sessions'),
  ]);
  await yargs(args).scriptName('xpod').usage('$0 <command> [options]')
    .command(startCommand(store))
    .command(runnerCommand(store))
    .command(auth.authCommand).command(login.loginCommandModule).command(pod.podCommand).command(device.deviceCommand)
    .command(superagent.superAgentControlCommand)
    .command(rdf.rdfCommand).command(task.taskCommand).command(report.reportCommand).command(mesh.meshCommand).command(sessions.sessionsCommand)
    .command(resources.getCommand).command(resources.putCommand).command(resources.patchCommand)
    .command(resources.deleteCommand).command(resources.headCommand).command(resources.listCommand)
    .command(resources.watchCommand)
    .command('module <operation> [id]', 'Manage optional Xpod modules', parser => parser
      .version(false)
      .positional('operation', { choices: ['list', 'install', 'remove'] as const, demandOption: true })
      .positional('id', { type: 'string' }).option('diagnostics', { type: 'boolean', default: false, description: 'Write bounded module install phase timings to stderr' }).option('version', { type: 'string', default: 'latest', description: 'Exact module version, or latest on explicit installation' }), async argv => {
      if (argv.operation === 'list') {
        writeJsonResult(await Promise.all(MODULE_CATALOG.map(async definition => ({ id: definition.id, installed: await store.current(definition.id) ?? null }))));
      } else {
        if (!argv.id) throw new Error(`Specify a module id: ${MODULE_CATALOG.map(row => row.id).join(', ')}.`);
        if (argv.operation === 'install') writeJsonResult(await store.install(argv.id, argv.version, argv.diagnostics ? event => { writeSync(2, JSON.stringify(event) + '\n'); } : undefined));
        else { await store.remove(argv.id); writeJsonResult({ id: argv.id, removed: true }); }
      }
    })
    .epilog('Optional commands: css, api, afs (agent-fs), runner (headless AI runner without local CSS), worker (runs your Pod\'s tasks on this machine; uses the api module). First use downloads the selected module; installed versions remain pinned until an explicit install.')
    .strict().help().version(XPOD_CLI_VERSION).demandCommand(1).parseAsync(args.length ? args : ['--help']);
  return 0;
}
