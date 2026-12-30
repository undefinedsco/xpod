#!/usr/bin/env node
import { ensureSupportedBun } from '../runtime/compat/ensureSupportedBun';
import { ensureBunUndiciCompat } from '../runtime/compat/ensureBunUndiciCompat';
import '../runtime/configure-drizzle-solid';
import './lib/configure-client-sdk';
import { runCommands, type CommandLoader } from './run';

// See ./run.ts for the loader contract.
const commandLoaders: CommandLoader[] = [
  { names: ['start'], load: async () => { const module = await import('./commands/start'); return [module.startCommand]; } },
  { names: ['stop'], load: async () => { const module = await import('./commands/stop'); return [module.stopCommand]; } },
  { names: ['status'], load: async () => { const module = await import('./commands/status'); return [module.statusCommand]; } },
  { names: ['logs'], load: async () => { const module = await import('./commands/logs'); return [module.logsCommand]; } },
  { names: ['server'], load: async () => { const module = await import('./commands/server'); return [module.serverCommand]; } },
  { names: ['get', 'put', 'patch', 'delete', 'head', 'list'], load: async () => { const module = await import('./commands/resource'); return [module.getCommand, module.putCommand, module.patchCommand, module.deleteCommand, module.headCommand, module.listCommand]; } },
  { names: ['rdf'], load: async () => { const module = await import('./commands/rdf-text-rebuild'); return [module.fullRdfCommand]; } },
  { names: ['obj'], load: async () => { const module = await import('./commands/obj'); return [module.objCommand]; } },
  { names: ['secret'], load: async () => { const module = await import('./commands/secret'); return [module.secretCommand]; } },
  { names: ['auth'], load: async () => { const module = await import('./commands/auth'); return [module.authCommand]; } },
  { names: ['login'], load: async () => { const module = await import('./commands/login'); return [module.loginCommandModule]; } },
  { names: ['import'], load: async () => { const module = await import('./commands/import'); return [module.importCommand]; } },
  { names: ['pod'], load: async () => { const module = await import('./commands/pod'); return [module.podCommand]; } },
  { names: ['device'], load: async () => { const module = await import('./commands/device'); return [module.deviceCommand]; } },
  { names: ['account'], load: async () => { const module = await import('./commands/account'); return [module.accountCommand]; } },
  { names: ['backup', 'restore'], load: async () => { const module = await import('./commands/backup'); return [module.backupCommand, module.restoreCommand]; } },
  { names: ['doctor'], load: async () => { const module = await import('./commands/doctor'); return [module.doctorCommand]; } },
  { names: ['superagent'], hidden: true, load: async () => { const module = await import('./commands/superagent-control'); return [module.superAgentControlCommand]; } },
  { names: ['run'], load: async () => { const module = await import('./commands/run-delivery'); return [module.runDeliveryCommand]; } },
  { names: ['agent-fs'], load: async () => { const module = await import('./commands/agent-fs'); return [module.agentFsCommand]; } },
  { names: ['task'], load: async () => { const module = await import('./commands/task'); return [module.taskCommand]; } },
  { names: ['report'], load: async () => { const module = await import('./commands/report'); return [module.reportCommand]; } },
  { names: ['sessions'], load: async () => { const module = await import('./commands/sessions'); return [module.sessionsCommand]; } },
];

async function main() {
  ensureSupportedBun();
  // Command imports can load Components.js, which needs Bun's Undici cache APIs.
  ensureBunUndiciCompat();
  const argv = process.argv.slice(2);
  if (argv[0] === 'agent-fs' && argv[1] === 'rg') {
    const { runRgWrapperMain } = await import('./agent-fs/rg-entry');
    await runRgWrapperMain(argv.slice(2));
    return;
  }
  if (argv[0] === 'start' || argv[0]?.startsWith('__internal-')) {
    await import('../runtime/service-entry');
    return;
  }
  await runCommands(commandLoaders, argv);
}

main().catch((error) => {
  console.error('Fatal error:', error);
  process.exit(1);
});
