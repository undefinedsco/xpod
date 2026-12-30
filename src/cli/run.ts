import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import type { Argv, CommandModule } from 'yargs';

/** Set when bundled for the agent sandbox, where the package manifest yargs looks up is not readable. */
const EMBEDDED_VERSION = process.env.XPOD_BUNDLED_CLI_VERSION;
const withVersion = <T>(parser: Argv<T>): Argv<T> => EMBEDDED_VERSION ? parser.version(EMBEDDED_VERSION) : parser.version();

// Command declarations own both help names and lazy host registration.
// Builders own each command's argument types; the heterogeneous host registry
// erases only that type parameter, after each module has been typechecked.
export interface CommandLoader {
  names: string[];
  hidden?: boolean;
  load(): Promise<Array<CommandModule<object, any>>>;
}

/** Parse and run `argv` (without node/script) against the given lazily loaded commands. */
export async function runCommands(commandLoaders: CommandLoader[], argv: string[]): Promise<void> {
  const knownCommands = commandLoaders.flatMap((loader) => loader.names);
  const visibleCommands = commandLoaders.filter((loader) => !loader.hidden).flatMap((loader) => loader.names);

  const createRootParser = () => withVersion(yargs(hideBin(process.argv)).scriptName('xpod').usage('$0 <command> [options]')
    .epilog(`Commands: ${visibleCommands.join(', ')}`).help());

  const createCommandParser = async (requestedCommand?: string) => {
    let parser = createRootParser();
    // Flags before the command retain the complete legacy parser.
    const selected = knownCommands.includes(requestedCommand ?? '')
      ? commandLoaders.filter((loader) => loader.names.includes(requestedCommand!)) : commandLoaders;
    for (const loader of selected) {
      for (const command of await loader.load()) parser = parser.command(command);
    }
    return withVersion(parser.strict().help());
  };

  const wantsRootHelp = argv.length === 0 || argv[0] === 'help' || argv[0] === '--help' || argv[0] === '-h';
  const wantsVersion = argv[0] === '--version' || argv[0] === '-v';

  if (wantsRootHelp || wantsVersion) {
    const parser = wantsRootHelp ? await createCommandParser() : createRootParser();
    parser.parse(wantsVersion ? [ '--version' ] : [ '--help' ]);
    return;
  }

  (await createCommandParser(argv[0]))
    .demandCommand(1, 'Please specify an operations command')
    .parse();
}
