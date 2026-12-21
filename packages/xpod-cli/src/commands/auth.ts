import type { CommandModule } from 'yargs';
import {
  accountSessionStore,
  listClientCredentials,
  revokeClientCredential,
} from '@undefineds.co/xpod-client';
import { formatUnreachableServerMessage, resolveLoginServerUrl } from '../lib/login-server';
import { runLoginFlow } from '../lib/login-flow';
import { issueCliCredentials, resolveAccountSession, selectAccountWebId, type AccountSession } from '../lib/account-session';
import { clearCredentials } from '../lib/credentials-store';
import { getStoredAuthStatus } from '../lib/auth-context';
import { clearOidcSessionStorage } from '../lib/oidc-session-storage';
import { CliCommandError, handleCliError, writeJsonResult } from '../lib/output';

interface AuthArgs {
  url?: string;
  json?: boolean;
}

interface LoginArgs extends AuthArgs {
  email?: string;
  password?: string;
  issuer?: string;
  'web-id'?: string;
  browser?: boolean;
  'password-login'?: boolean;
}

interface CreateCredentialsArgs extends AuthArgs {
  email?: string;
  password?: string;
  'web-id'?: string;
  name?: string;
  output?: boolean;
}

interface ListArgs extends AuthArgs {
  email?: string;
  password?: string;
}

interface RevokeArgs extends AuthArgs {
  email?: string;
  password?: string;
  'client-id': string;
}

/** Resolve the server and a signed-in account session (cached, remembered email, or prompt). */
async function openAccountSession(argv: AuthArgs & { email?: string; password?: string }): Promise<AccountSession> {
  const resolved = await resolveLoginServerUrl({ explicitUrl: argv.url });
  if (!resolved.reachable) {
    console.error(formatUnreachableServerMessage(resolved));
    process.exit(1);
  }
  if (resolved.source === 'auto' && resolved.alternateUrl) {
    console.log(`Server: ${resolved.url} (use --url ${resolved.alternateUrl} to switch)`);
  }
  try {
    return await resolveAccountSession({
      baseUrl: resolved.url,
      email: argv.email,
      password: argv.password,
      interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    });
  } catch (error) {
    handleCliError(error, false);
  }
}

const loginCommand: CommandModule<AuthArgs, LoginArgs> = {
  command: 'login',
  describe: 'Sign in and store CLI credentials (browser OAuth or email/password)',
  builder: (yargs) =>
    yargs
      .option('issuer', { type: 'string', description: 'Issuer/base URL alias for --url' })
      .option('browser', { type: 'boolean', default: false, description: 'Sign in via browser (OIDC OAuth)' })
      .option('password-login', { type: 'boolean', default: false, description: 'Sign in with email & password in terminal' })
      .option('email', { type: 'string', description: 'Account email (implies password sign-in)' })
      .option('password', { type: 'string', description: 'Account password (implies password sign-in)' })
      .option('web-id', { type: 'string', description: 'WebID to bind credentials to when multiple identities exist' })
      .option('json', { type: 'boolean', default: false, description: 'Output JSON envelope' }),
  handler: async (argv) => {
    try {
      await runLoginFlow({
        explicitUrl: argv.issuer ?? argv.url,
        email: argv.email,
        password: argv.password,
        webId: argv['web-id'],
        browser: argv.browser,
        passwordLogin: argv['password-login'],
        json: argv.json,
      });
    } catch (error) {
      handleCliError(error, argv.json === true, 'auth_failed');
    }
  },
};

const createCredentialsCommand: CommandModule<AuthArgs, CreateCredentialsArgs> = {
  command: 'create-credentials',
  describe: 'Create client credentials (client_id/secret)',
  builder: (yargs) =>
    yargs
      .option('email', { type: 'string', description: 'Account email (will prompt if not provided)' })
      .option('password', { type: 'string', description: 'Account password (will prompt securely if not provided)' })
      .option('web-id', { type: 'string', description: 'WebID to bind credentials to' })
      .option('name', { type: 'string', description: 'Credential label' })
      .option('output', { type: 'boolean', default: false, description: 'Do not save credentials; print non-secret metadata only' }),
  handler: async (argv) => {
    const { baseUrl, token, data } = await openAccountSession(argv);
    if (!data.controls.clientCredentials) {
      console.error('Cannot find client credentials endpoint.');
      process.exit(1);
    }

    let webId: string;
    try {
      webId = await selectAccountWebId({
        accountWebIds: Object.keys(data.webIds),
        explicitWebId: argv['web-id'],
        interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
      });
    } catch (error) {
      handleCliError(error, false);
    }

    let issued;
    try {
      issued = await issueCliCredentials({
        baseUrl,
        token,
        credentialsEndpoint: data.controls.clientCredentials,
        webId,
        podRoot: Object.keys(data.pods)[0] ?? '',
        credentialName: argv.name,
        accountWebIds: Object.keys(data.webIds),
        outputOnly: argv.output === true,
      });
    } catch (error) {
      handleCliError(error, false);
    }

    if (!argv.output) {
      console.log(`\nSaved to ${issued.credentialsPath}`);
      console.log('\n✓ Setup complete! You can now use xpod commands without entering password.');
      console.log('  Example: xpod auth whoami');
    } else {
      console.log('Credentials created.');
    }
    console.log(`  client_id: ${issued.clientId}`);
    console.log(`  webId:     ${webId}`);
  },
};

const listCommand: CommandModule<AuthArgs, ListArgs> = {
  command: 'list',
  describe: 'List client credentials',
  builder: (yargs) =>
    yargs
      .option('email', { type: 'string', description: 'Account email (will prompt if not provided)' })
      .option('password', { type: 'string', description: 'Account password (will prompt securely if not provided)' }),
  handler: async (argv) => {
    const { baseUrl, token } = await openAccountSession(argv);

    const creds = await listClientCredentials(token, baseUrl);
    if (creds.length === 0) {
      console.log('No client credentials found.');
      return;
    }

    console.log(`Found ${creds.length} credential(s):\n`);
    for (const c of creds) {
      console.log(`  ${c.id}`);
      if (c.webId) console.log(`    webId: ${c.webId}`);
    }
  },
};

const revokeCommand: CommandModule<AuthArgs, RevokeArgs> = {
  command: 'revoke',
  describe: 'Revoke a client credential',
  builder: (yargs) =>
    yargs
      .option('email', { type: 'string', description: 'Account email (will prompt if not provided)' })
      .option('password', { type: 'string', description: 'Account password (will prompt securely if not provided)' })
      .option('client-id', { type: 'string', demandOption: true, description: 'Client ID to revoke' }),
  handler: async (argv) => {
    const { baseUrl, token } = await openAccountSession(argv);

    const ok = await revokeClientCredential(token, argv['client-id'], baseUrl);
    if (ok) {
      console.log(`Credential ${argv['client-id']} revoked.`);
    } else {
      console.error(`Failed to revoke credential ${argv['client-id']}.`);
      process.exit(1);
    }
  },
};

const logoutCommand: CommandModule<AuthArgs, AuthArgs> = {
  command: 'logout',
  describe: 'Remove stored credentials from the shared Solid auth store',
  builder: (yargs) => yargs.option('json', { type: 'boolean', default: false, description: 'Output JSON envelope' }),
  handler: async (argv) => {
    clearOidcSessionStorage();
    clearCredentials();
    accountSessionStore.clear();
    if (argv.json) {
      writeJsonResult({ authenticated: false });
      return;
    }
    console.log('Credentials removed.');
  },
};

const statusCommand: CommandModule<AuthArgs, AuthArgs> = {
  command: 'status',
  describe: 'Show stored authentication status',
  builder: (yargs) => yargs.option('json', { type: 'boolean', default: false, description: 'Output JSON envelope' }),
  handler: async (argv) => {
    const status = getStoredAuthStatus(argv.url);
    if (argv.json) {
      writeJsonResult(status);
      return;
    }
    if (!status.authenticated) {
      console.log('Not signed in. Run `xpod login`.');
      return;
    }
    console.log('Authenticated.');
    console.log(`  webId:   ${status.webId}`);
    console.log(`  podRoot: ${status.podRoot}`);
    console.log(`  server:  ${status.baseUrl}`);
  },
};

const whoamiCommand: CommandModule<AuthArgs, AuthArgs> = {
  command: 'whoami',
  describe: 'Show acting WebID and Pod root',
  builder: (yargs) => yargs.option('json', { type: 'boolean', default: false, description: 'Output JSON envelope' }),
  handler: async (argv) => {
    const status = getStoredAuthStatus(argv.url);
    if (!status.authenticated) {
      if (argv.json) {
        handleCliError(new CliCommandError('auth_required', 'Not signed in. Run `xpod login` first.', 2), true);
      }
      console.error('Not signed in. Run `xpod login`.');
      process.exit(1);
    }
    if (argv.json) {
      writeJsonResult(status);
      return;
    }
    console.log(status.webId);
  },
};

export const authCommand: CommandModule<object, AuthArgs> = {
  command: 'auth',
  describe: 'Authentication and credential management',
  builder: (yargs) =>
    yargs
      .option('url', {
        alias: 'u',
        type: 'string',
        description: 'Server base URL',
      })
      .command(statusCommand)
      .command(loginCommand)
      .command(createCredentialsCommand)
      .command(logoutCommand)
      .command(whoamiCommand)
      .command(listCommand)
      .command(revokeCommand)
      .demandCommand(1, 'Please specify an auth subcommand'),
  handler: () => {
    // parent command, no-op
  },
};
