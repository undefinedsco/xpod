import type { CommandModule } from 'yargs';
import {
  createPod,
  discoverPodRootFromWebId,
  getAccountData,
  getStoredAuthStatus,
  loadCredentials,
  login,
  normalizeBaseUrl,
} from '@undefineds.co/xpod-client';
import { formatUnreachableServerMessage, resolveLoginServerUrl } from '../lib/login-server';
import { promptPassword, promptText } from '../lib/prompt';
import { handleCliError, writeJsonResult } from '../lib/output';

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
}

async function resolveAccountSession(input: {
  explicitUrl?: string;
  storedUrl?: string;
  email?: string;
  password?: string;
  json?: boolean;
}): Promise<{ baseUrl: string; token: string }> {
  const resolved = await resolveLoginServerUrl({
    explicitUrl: input.explicitUrl ?? input.storedUrl,
  });
  if (!resolved.reachable) {
    handleCliError(new Error(formatUnreachableServerMessage(resolved)), input.json === true, 'server_unreachable');
  }
  const baseUrl = resolved.url;

  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY) && !input.json;
  let email = input.email?.trim() || '';
  let password = input.password || '';

  if ((!email || !password) && !interactive) {
    handleCliError(
      new Error('Creating or managing account-level Pods requires --email and --password in non-interactive mode.'),
      input.json === true,
      'auth_required',
    );
  }

  if (!email) {
    console.log(`Server: ${baseUrl}`);
    email = (await promptText('Email: ')).trim();
    if (!email) {
      handleCliError(new Error('Email is required.'), input.json === true, 'missing_email');
    }
  }
  if (!password) {
    password = await promptPassword('Password: ');
    if (!password) {
      handleCliError(new Error('Password is required.'), input.json === true, 'missing_password');
    }
  }

  const token = await login(email, password, baseUrl);
  if (!token) {
    handleCliError(new Error(`Sign-in failed for ${baseUrl}. Check your email and password.`), input.json === true, 'auth_failed');
  }
  return { baseUrl, token };
}

const podCreateCommand: CommandModule<PodArgs, PodCreateArgs> = {
  command: 'create <name>',
  describe: 'Create a new Pod on your account',
  builder: (yargs) =>
    yargs
      .positional('name', { type: 'string', demandOption: true, description: 'New Pod name' })
      .option('email', { type: 'string', description: 'Account email (prompts if omitted)' })
      .option('password', { type: 'string', description: 'Account password (prompts if omitted)' })
      .option('json', { type: 'boolean', default: false, description: 'Output JSON envelope' }),
  handler: async (argv) => {
    const creds = loadCredentials();
    const { baseUrl, token } = await resolveAccountSession({
      explicitUrl: argv.url,
      storedUrl: creds?.url,
      email: argv.email,
      password: argv.password,
      json: argv.json,
    });

    const data = await getAccountData(token, baseUrl);
    if (!data?.controls.pod) {
      handleCliError(new Error(`Server at ${baseUrl} does not expose a Pod creation endpoint.`), argv.json === true, 'pod_create_unsupported');
    }

    const result = await createPod(token, data.controls.pod, argv.name);
    if (!result) {
      handleCliError(new Error(`Failed to create Pod "${argv.name}".`), argv.json === true, 'pod_create_failed');
    }

    if (argv.json) {
      writeJsonResult(result);
      return;
    }
    console.log('Pod created:');
    console.log(`  Pod URL: ${result.podUrl}`);
    console.log(`  WebID:   ${result.webId}`);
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

    const { baseUrl, token } = await resolveAccountSession({
      explicitUrl: argv.url,
      storedUrl: creds?.url,
      email: argv.email,
      password: argv.password,
      json: argv.json,
    });

    const data = await getAccountData(token, baseUrl);
    if (!data) {
      handleCliError(new Error('Failed to read account information.'), argv.json === true, 'account_read_failed');
    }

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
