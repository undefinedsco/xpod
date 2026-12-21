import type { CommandModule } from 'yargs';
import {
  createAccountPod,
  discoverPodRootFromWebId,
  getStoredAuthStatus,
  loadCredentials,
  normalizeBaseUrl,
} from '@undefineds.co/xpod-client';
import {
  issueCliCredentials,
  podCreateFailureError,
  resolveAccountSession,
  type AccountSession,
} from '../lib/account-session';
import { formatUnreachableServerMessage, resolveLoginServerUrl } from '../lib/login-server';
import { promptConfirm } from '../lib/prompt';
import { CliCommandError, handleCliError, writeJsonResult } from '../lib/output';

interface PodArgs {
  url?: string;
  json?: boolean;
}

interface PodAuthArgs extends PodArgs {
  email?: string;
  password?: string;
}

interface PodCreateArgs extends PodAuthArgs {
  name: string;
  switch?: boolean;
}

function isInteractive(json: boolean | undefined): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY) && json !== true;
}

async function openAccountSession(argv: PodAuthArgs, storedUrl?: string): Promise<AccountSession> {
  const json = argv.json === true;
  const resolved = await resolveLoginServerUrl({ explicitUrl: argv.url ?? storedUrl });
  if (!resolved.reachable) {
    handleCliError(new CliCommandError('server_unreachable', formatUnreachableServerMessage(resolved), 1), json);
  }
  try {
    return await resolveAccountSession({
      baseUrl: resolved.url,
      email: argv.email,
      password: argv.password,
      interactive: isInteractive(argv.json),
    });
  } catch (error) {
    handleCliError(error, json);
  }
}

const podCreateCommand: CommandModule<PodArgs, PodCreateArgs> = {
  command: 'create <name>',
  describe: 'Create a new Pod on your account',
  builder: (yargs) =>
    yargs
      .positional('name', { type: 'string', demandOption: true, description: 'New Pod name' })
      .option('email', { type: 'string', description: 'Account email (prompts if omitted)' })
      .option('password', { type: 'string', description: 'Account password (prompts if omitted)' })
      .option('switch', { type: 'boolean', description: 'Switch the CLI to the new Pod (asks when interactive; --no-switch skips)' })
      .option('json', { type: 'boolean', default: false, description: 'Output JSON envelope' }),
  handler: async (argv) => {
    const json = argv.json === true;
    const creds = loadCredentials();
    const session = await openAccountSession(argv, creds?.url);
    const { baseUrl, token, data } = session;
    if (!data.controls.pod) {
      handleCliError(new CliCommandError('pod_create_unsupported', `Server at ${baseUrl} does not expose a Pod creation endpoint.`, 1), json);
    }

    const created = await createAccountPod(token, data.controls.pod, argv.name);
    if (!created.ok) {
      handleCliError(podCreateFailureError(created, baseUrl, argv.name), json);
    }
    const result = created.value;

    // Ask only in an interactive terminal; scripts opt in with --switch.
    const asking = argv.switch === undefined && isInteractive(argv.json);
    let switchNow = argv.switch === true;
    if (asking) {
      console.log('Pod created:');
      console.log(`  Pod URL: ${result.podUrl}`);
      console.log(`  WebID:   ${result.webId}`);
      switchNow = await promptConfirm('Switch the CLI to the new Pod now?', true);
    }

    let credentialsPath: string | undefined;
    let switchError: unknown;
    if (switchNow) {
      try {
        if (!data.controls.clientCredentials) {
          throw new CliCommandError('credentials_unsupported', `Server at ${baseUrl} does not expose a client credentials endpoint, cannot switch to the new Pod.`, 1);
        }
        const issued = await issueCliCredentials({
          baseUrl,
          token,
          credentialsEndpoint: data.controls.clientCredentials,
          webId: result.webId,
          podRoot: result.podUrl,
          accountWebIds: Object.keys(data.webIds),
        });
        credentialsPath = issued.credentialsPath;
      } catch (error) {
        // The Pod already exists; surface the failed switch after reporting the Pod.
        switchError = error;
      }
    }
    const switched = switchNow && !switchError;

    if (json) {
      if (switchError) handleCliError(switchError, true);
      writeJsonResult({ ...result, switched, credentialsPath });
      return;
    }
    if (!asking) {
      console.log('Pod created:');
      console.log(`  Pod URL: ${result.podUrl}`);
      console.log(`  WebID:   ${result.webId}`);
    }
    if (switchError) {
      handleCliError(switchError, false);
    }
    if (switched) {
      console.log(`\nSwitched the CLI to the new Pod. Credentials saved to ${credentialsPath}.`);
    } else if (!asking) {
      console.log('\nTo use it, run again with --switch, or `xpod login --web-id <WebID>`.');
    } else {
      console.log('\nNot switched. To use it later: `xpod login --web-id <WebID>`.');
    }
  },
};

const podListCommand: CommandModule<PodArgs, PodAuthArgs> = {
  command: 'list',
  describe: 'Show your signed-in Pod (or list all account Pods with --email/--password)',
  builder: (yargs) =>
    yargs
      .option('email', { type: 'string', description: 'Account email to query all Pods via account API' })
      .option('password', { type: 'string', description: 'Account password' })
      .option('json', { type: 'boolean', default: false, description: 'Output JSON envelope' }),
  handler: async (argv) => {
    const creds = loadCredentials();

    // Fast path: when already signed in and no account email/password was explicitly passed,
    // show the signed-in user's Pod directly without asking for a password again.
    if (!argv.email && !argv.password && creds) {
      const status = getStoredAuthStatus(argv.url);
      const podUrl = creds.podUrl
        ? normalizeBaseUrl(creds.podUrl)
        : await discoverPodRootFromWebId(creds.webId);
      const payload = {
        pods: [{ url: podUrl }],
        webId: creds.webId,
        server: status.baseUrl ?? normalizeBaseUrl(creds.url),
        authType: creds.authType,
      };
      if (argv.json) {
        writeJsonResult(payload);
        return;
      }
      console.log('Signed-in Pod:');
      console.log(`  Pod URL: ${podUrl}`);
      console.log(`  WebID:   ${creds.webId}`);
      console.log(`  Server:  ${payload.server}`);
      console.log('\nTip: run `xpod list` to browse files in your Pod.');
      return;
    }

    if (!argv.email && !argv.password && !creds) {
      handleCliError(new Error('Not signed in. Run `xpod login` first.'), argv.json === true, 'auth_required');
    }

    const { baseUrl, data } = await openAccountSession(argv, creds?.url);

    const podEntries = Object.entries(data.pods);
    if (argv.json) {
      writeJsonResult({
        server: baseUrl,
        pods: podEntries.map(([url, name]) => ({ url, name })),
        webIds: Object.keys(data.webIds),
      });
      return;
    }

    if (podEntries.length === 0) {
      console.log('No Pods found on this account.');
      return;
    }

    console.log(`Found ${podEntries.length} Pod(s):\n`);
    for (const [url, name] of podEntries) {
      console.log(`  ${name}`);
      console.log(`    URL: ${url}`);
    }

    const webIdEntries = Object.entries(data.webIds);
    if (webIdEntries.length > 0) {
      console.log('\nWebIDs:');
      for (const [url] of webIdEntries) {
        console.log(`  ${url}`);
      }
    }
  },
};

export const podCommand: CommandModule<object, PodArgs> = {
  command: 'pod',
  describe: 'Show or create Pods',
  builder: (yargs) =>
    yargs
      .option('url', {
        alias: 'u',
        type: 'string',
        description: 'Identity server URL override',
      })
      .command(podListCommand)
      .command(podCreateCommand)
      .demandCommand(1, 'Please specify a pod subcommand (list or create)'),
  handler: () => {},
};
