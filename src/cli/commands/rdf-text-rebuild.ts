import type { CommandModule } from 'yargs';
import type { RdfIndexSolidFsRebuildResult } from '../../solidfs';
import type { LocalRdfIndexAccessor } from '../../storage/accessors/MixDataAccessor';
import { handleCliError, writeJsonResult } from '../lib/output';
import { createRdfCommand, rdfOptions, type RdfArgs } from './rdf';

/**
 * `xpod rdf text-rebuild` needs the SolidFS and SQLite text-index runtime, so it
 * lives apart from `rdf.ts`: the sandboxed agent CLI must not bundle server code.
 */

interface RdfTextRebuildArgs extends RdfArgs {
  workspace: string;
  'source-path'?: string;
  'text-index': string;
  'dry-run': boolean;
  reset: boolean;
}

export interface RdfTextRebuildCommandInput {
  workspace: string;
  sourcePath?: string;
  textIndex: string;
  dryRun?: boolean;
  reset?: boolean;
}

const textRebuildNoopRdfIndex: LocalRdfIndexAccessor = {
  async syncLocalRdfDocument() {},
  async deleteLocalRdfIndex() {},
};

export async function executeRdfTextRebuildCommand(
  input: RdfTextRebuildCommandInput,
): Promise<RdfIndexSolidFsRebuildResult> {
  const [{ LocalSolidFS, RdfIndexSolidFsSyncer }, { RdfTextIndex }] = await Promise.all([
    import('../../solidfs'),
    import('../../storage/rdf'),
  ]);
  const textIndex = new RdfTextIndex({ path: input.textIndex });
  textIndex.open();
  try {
    const syncer = new RdfIndexSolidFsSyncer({
      index: textRebuildNoopRdfIndex,
      textIndex,
      resolveIdentifier: () => undefined,
    });
    const solidfs = new LocalSolidFS({ syncer });
    const workspace = await solidfs.prepare({
      workspace: input.workspace,
      sourcePath: input.sourcePath,
      projection: 'direct',
    });
    return await syncer.rebuildWorkspace(workspace.manifest, {
      dryRun: input.dryRun,
      resetDerivedIndexes: input.reset,
    });
  } finally {
    textIndex.close();
  }
}

export const textRebuildCommand: CommandModule<object, RdfTextRebuildArgs> = {
  command: 'text-rebuild <workspace>',
  describe: 'Rebuild derived RDF text indexes for a SolidFS workspace',
  builder: (yargs) =>
    rdfOptions<RdfTextRebuildArgs>(yargs)
      .positional('workspace', { type: 'string', demandOption: true, description: 'Workspace URI or absolute local path' })
      .option('source-path', { type: 'string', description: 'Local source directory when workspace is a remote URI' })
      .option('text-index', { type: 'string', demandOption: true, description: 'SQLite RDF text index path' })
      .option('dry-run', { type: 'boolean', default: false, description: 'Scan and report without writing derived index rows' })
      .option('reset', { type: 'boolean', default: false, description: 'Clear derived text index rows before rebuilding' }),
  handler: async (argv) => {
    try {
      const result = await executeRdfTextRebuildCommand({
        workspace: argv.workspace,
        sourcePath: argv['source-path'],
        textIndex: argv['text-index'],
        dryRun: argv['dry-run'],
        reset: argv.reset,
      });
      if (argv.json) {
        writeJsonResult(result, 'rdf_text_rebuild');
        return;
      }
      console.log(JSON.stringify(result, null, 2));
    } catch (error) {
      handleCliError(error, argv.json);
    }
  },
};


/** The full CLI's `rdf` command: the shared subcommands plus `text-rebuild`. */
export const fullRdfCommand: CommandModule<object, RdfArgs> = createRdfCommand([textRebuildCommand]);
