/**
 * Bundle the `xpod` command a sandboxed SuperAgent runs.
 *
 * The agent sandbox reads only what is mounted, so this must stay one file
 * with no package or checkout lookups. See src/api/runs/XpodCliShim.ts.
 */
import path from 'node:path';
import { version } from '../package.json';

const root = path.resolve(import.meta.dir, '..');
const result = await Bun.build({
  entrypoints: [ path.join(root, 'src/cli/index.ts') ],
  target: 'node',
  format: 'esm',
  define: { 'process.env.XPOD_BUNDLED_CLI_VERSION': JSON.stringify(version) },
  minify: { whitespace: true, syntax: true },
  outdir: path.join(root, 'dist/agent-cli'),
  naming: 'xpod.mjs',
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
