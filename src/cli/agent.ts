#!/usr/bin/env node
/**
 * Entry of the single-file `xpod` a sandboxed SuperAgent runs (see
 * scripts/build-agent-cli.ts and src/api/runs/XpodCliShim.ts).
 *
 * It registers only the control surface the sandbox may use: superagent, task,
 * report and read-only rdf. Server-side commands (start, pod, ...) and
 * `rdf text-rebuild` are left out so the bundle stays free of server code.
 */
import '../runtime/configure-drizzle-solid';
import './lib/configure-client-sdk';
import { runCommands, type CommandLoader } from './run';

const commandLoaders: CommandLoader[] = [
  { names: ['rdf'], load: async () => { const module = await import('./commands/rdf'); return [module.rdfCommand]; } },
  { names: ['superagent'], hidden: true, load: async () => { const module = await import('./commands/superagent-control'); return [module.superAgentControlCommand]; } },
  { names: ['task'], load: async () => { const module = await import('./commands/task'); return [module.taskCommand]; } },
  { names: ['report'], load: async () => { const module = await import('./commands/report'); return [module.reportCommand]; } },
];

runCommands(commandLoaders, process.argv.slice(2)).catch((error) => {
  console.error('Fatal error:', error);
  process.exit(1);
});
