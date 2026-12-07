import type { CommandModule } from 'yargs';
import { runLoginFlow } from '../lib/login-flow';
import { handleCliError } from '../lib/output';

interface LoginArgs {
  url?: string;
  email?: string;
  password?: string;
  'web-id'?: string;
  name?: string;
  browser?: boolean;
  'password-login'?: boolean;
  output?: boolean;
  json?: boolean;
}

export const loginCommandModule: CommandModule<object, LoginArgs> = {
  command: 'login',
  describe: 'Sign in to Xpod / Solid Pod (browser OAuth or email/password)',
  builder: (yargs) =>
    yargs
      .option('url', {
        alias: 'u',
        type: 'string',
        description: 'Identity server URL (interactive picker / auto .cn & .co by default)',
      })
      .option('browser', { type: 'boolean', default: false, description: 'Sign in via browser (OIDC OAuth)' })
      .option('password-login', { type: 'boolean', default: false, description: 'Sign in with email & password in terminal' })
      .option('email', { type: 'string', description: 'Account email (implies password sign-in)' })
      .option('password', { type: 'string', description: 'Account password (implies password sign-in)' })
      .option('web-id', { type: 'string', description: 'WebID to bind credentials to' })
      .option('name', { type: 'string', description: 'Credential label' })
      .option('output', { type: 'boolean', default: false, description: 'Do not save credentials; print non-secret metadata only' })
      .option('json', { type: 'boolean', default: false, description: 'Output JSON envelope' }),
  handler: async (argv) => {
    try {
      await runLoginFlow({
        explicitUrl: argv.url,
        email: argv.email,
        password: argv.password,
        webId: argv['web-id'],
        credentialName: argv.name,
        browser: argv.browser,
        passwordLogin: argv['password-login'],
        outputOnly: argv.output,
        json: argv.json,
      });
    } catch (error) {
      handleCliError(error, argv.json === true, 'auth_failed');
    }
  },
};
