import type { Argv, CommandModule } from 'yargs';
import {
  createAccountClientCredentials,
  normalizeBaseUrl,
  requireAuthContext,
} from '@undefineds.co/xpod-client';
import { resolveAccountSession, selectAccountWebId } from '../lib/account-session';
import type { DeviceLoginRole } from '../lib/device-login';
import {
  createDeviceInvite,
  createSystemSshRunner,
  joinWithDeviceInvite,
  planSshEnroll,
} from '../lib/device-enroll';
import { CliCommandError, handleCliError, writeJsonResult } from '../lib/output';

interface MeshBaseArgs {
  url?: string;
  json: boolean;
}

interface MeshInviteArgs extends MeshBaseArgs {
  'pod-url'?: string;
  'device-name'?: string;
  'device-role'?: DeviceLoginRole;
  'expires-in'?: number;
}

interface MeshJoinArgs extends MeshBaseArgs {
  invite?: string;
  'invite-stdin'?: boolean;
  'device-name'?: string;
  output?: boolean;
}

interface MeshEnrollArgs extends MeshBaseArgs {
  target: string;
  'pod-url'?: string;
  'device-name'?: string;
  'device-role'?: DeviceLoginRole;
  'install-dir'?: string;
  'release-tag'?: string;
  'install-base-url'?: string;
  'expected-sha256'?: string;
  'skip-install'?: boolean;
  'dry-run'?: boolean;
  email?: string;
  password?: string;
  'web-id'?: string;
}

async function readStdinTrimmed(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}

const inviteCommand: CommandModule<object, MeshInviteArgs> = {
  command: 'invite',
  describe: 'Mint a short-lived, single-use join invite command for a second machine (no long-lived secrets shared)',
  builder: (yargs) =>
    yargs
      .option('url', { alias: 'u', type: 'string', description: 'Server base URL override' })
      .option('pod-url', { type: 'string', description: 'Bind invite to a specific Pod URL' })
      .option('device-name', { type: 'string', description: 'Optional display name for the new device' })
      .option('device-role', {
        choices: ['workstation', 'controller'] as const,
        default: 'workstation' as const,
        description: 'Role shown during device approval',
      })
      .option('expires-in', {
        type: 'number',
        default: 600,
        description: 'Invite lifetime in seconds (60-1800, default 600)',
      })
      .option('json', { type: 'boolean', default: false, description: 'Output CLI JSON envelope' }),
  handler: async (argv) => {
    try {
      const auth = await requireAuthContext({ url: argv.url });
      const created = await createDeviceInvite({
        baseUrl: argv.url ?? auth.baseUrl,
        accessToken: auth.accessToken,
        podUrl: argv['pod-url'] ?? auth.podRoot,
        deviceName: argv['device-name'],
        deviceRole: argv['device-role'],
        expiresInSeconds: argv['expires-in'],
      });
      if (argv.json) {
        writeJsonResult(created, 'mesh_invite');
        return;
      }
      process.stdout.write(`Single-use invite created (expires in ${created.invite.expiresIn}s).\n`);
      process.stdout.write(`Run this on the second machine:\n\n  ${created.joinCommand}\n\n`);
      process.stdout.write('The invite is hashed server-side and consumed on first use. Owner approval is still required.\n');
    } catch (error) {
      handleCliError(error, argv.json);
    }
  },
};

const joinCommand: CommandModule<object, MeshJoinArgs> = {
  command: 'join',
  describe: 'Redeem a single-use invite token on a new machine and wait for owner approval',
  builder: (yargs) =>
    yargs
      .option('url', { alias: 'u', type: 'string', demandOption: true, description: 'Xpod server base URL' })
      .option('invite', { type: 'string', description: 'Single-use invite token from `xpod mesh invite`' })
      .option('invite-stdin', {
        type: 'boolean',
        default: false,
        description: 'Read single-use invite token from stdin (avoids exposing it in argv/process lists)',
      })
      .option('device-name', { type: 'string', description: 'Display name for this device' })
      .option('output', { type: 'boolean', default: false, description: 'Do not save credentials; print non-secret metadata only' })
      .option('json', { type: 'boolean', default: false, description: 'Output CLI JSON envelope' }),
  handler: async (argv) => {
    try {
      const inviteToken = argv['invite-stdin']
        ? await readStdinTrimmed()
        : (argv.invite?.trim() ?? '');
      if (!inviteToken) {
        throw new CliCommandError('invalid_argument', 'Provide --invite <token> or --invite-stdin.', 2);
      }
      const result = await joinWithDeviceInvite({
        baseUrl: argv.url!,
        inviteToken,
        deviceName: argv['device-name'],
        save: argv.output !== true,
        onVerificationCode: (info) => {
          // Emit the non-secret user code immediately so callers (including SSH auto-approve) can react.
          if (argv.json) {
            process.stderr.write(`${JSON.stringify({
              event: 'device_join_pending',
              userCode: info.userCode,
              verificationUriComplete: info.verificationUriComplete,
              expectedWebId: info.expectedWebId,
            })}\n`);
          } else {
            process.stdout.write(`Join code: ${info.userCode}\n`);
            process.stdout.write(`Approve at: ${info.verificationUriComplete}\n`);
            process.stdout.write('Waiting for owner approval...\n');
          }
        },
      });
      if (argv.json) {
        writeJsonResult(result, 'mesh_join');
        return;
      }
      process.stdout.write(`Device connected!\n  webId: ${result.webId}\n  pod:   ${result.podRoot}\n`);
    } catch (error) {
      handleCliError(error, argv.json);
    }
  },
};

const enrollCommand: CommandModule<object, MeshEnrollArgs> = {
  command: 'enroll <target>',
  describe: 'Install/verify xpod on a remote machine over SSH and enroll it with a fresh per-device credential',
  builder: (yargs) =>
    yargs
      .positional('target', { type: 'string', demandOption: true, description: 'SSH target (e.g. user@host)' })
      .option('url', { alias: 'u', type: 'string', description: 'Xpod server base URL (defaults to signed-in server)' })
      .option('pod-url', { type: 'string', description: 'Target Pod URL override' })
      .option('device-name', { type: 'string', description: 'Display name for the remote device' })
      .option('device-role', {
        choices: ['workstation', 'controller'] as const,
        default: 'workstation' as const,
        description: 'Role shown during device enrollment',
      })
      .option('install-dir', { type: 'string', description: 'Remote install directory override (default ~/.local/bin)' })
      .option('release-tag', { type: 'string', description: 'Optional release tag override for install-xpod.sh' })
      .option('install-base-url', { type: 'string', description: 'Optional download mirror base URL for install-xpod.sh' })
      .option('expected-sha256', { type: 'string', description: 'Optional pinned 64-hex SHA-256 digest for the remote binary' })
      .option('skip-install', { type: 'boolean', default: false, description: 'Skip remote install-xpod.sh step' })
      .option('dry-run', { type: 'boolean', default: false, description: 'Print the SSH enrollment plan without executing it' })
      .option('email', { type: 'string', description: 'Account email if account session must be refreshed' })
      .option('password', { type: 'string', description: 'Account password if account session must be refreshed' })
      .option('web-id', { type: 'string', description: 'Target WebID when account owns multiple identities' })
      .option('json', { type: 'boolean', default: false, description: 'Output CLI JSON envelope' }),
  handler: async (argv) => {
    try {
      const auth = argv['dry-run'] ? undefined : await requireAuthContext({ url: argv.url });
      const baseUrl = argv.url ?? auth?.baseUrl;
      if (!baseUrl) {
        throw new CliCommandError('invalid_argument', 'Pass --url <server-url> or sign in first with `xpod login`.', 2);
      }
      const plan = planSshEnroll({
        sshTarget: argv.target,
        baseUrl,
        deviceName: argv['device-name'],
        deviceRole: argv['device-role'],
        installDir: argv['install-dir'],
        releaseTag: argv['release-tag'],
        installBaseUrl: argv['install-base-url'],
        expectedSha256: argv['expected-sha256'],
        skipInstall: argv['skip-install'],
      });
      if (argv['dry-run']) {
        if (argv.json) {
          writeJsonResult(plan, 'mesh_enroll_plan');
          return;
        }
        process.stdout.write(`SSH enroll dry-run for ${plan.sshTarget}\n`);
        process.stdout.write(`  Server:  ${plan.baseUrl}\n`);
        process.stdout.write(`  Policy:  ${plan.credentialPolicy} (never copies local credentials)\n`);
        if (plan.installCommand) process.stdout.write(`  Install: ${plan.installCommand}\n`);
        process.stdout.write(`  Join:    ${plan.remoteJoinCommand} (invite token piped over SSH stdin)\n`);
        return;
      }

      const runner = createSystemSshRunner();
      if (plan.installSshArgs) {
        const installResult = await runner.runCommand(plan.installSshArgs);
        if (installResult.status !== 0) {
          throw new CliCommandError(
            'ssh_install_failed',
            `Remote xpod installation failed (exit ${installResult.status}): ${installResult.stderr.trim() || installResult.stdout.trim()}`,
            1,
          );
        }
      }

      const accountSession = await resolveAccountSession({
        baseUrl: plan.baseUrl,
        email: argv.email,
        password: argv.password,
        interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
      });
      const webId = await selectAccountWebId({
        accountWebIds: Object.keys(accountSession.data.webIds),
        explicitWebId: argv['web-id'] ?? auth!.webId,
        interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
      });
      const podUrl = argv['pod-url'] ?? auth!.podRoot;
      const created = await createDeviceInvite({
        baseUrl: plan.baseUrl,
        accessToken: auth!.accessToken,
        podUrl,
        deviceName: argv['device-name'] ?? argv.target,
        deviceRole: argv['device-role'],
        expiresInSeconds: 300,
      });

      const approvalState: { approved: boolean; userCode?: string; clientId?: string } = { approved: false };
      const joinResult = await runner.startJoin(plan.joinSshArgs, created.inviteToken, async (userCode) => {
        const credEndpoint = accountSession.data.controls.clientCredentials;
        if (!credEndpoint) {
          throw new CliCommandError('credentials_endpoint_missing', 'Account server did not advertise clientCredentials endpoint.', 1);
        }
        const label = `xpod-device:${argv['device-name'] ?? argv.target}`.slice(0, 64);
        const mintedResult = await createAccountClientCredentials(
          accountSession.token,
          credEndpoint,
          webId,
          label,
        );
        if (!mintedResult.ok || !mintedResult.value.id || !mintedResult.value.secret) {
          throw new CliCommandError('device_credential_mint_failed', 'Failed to mint a dedicated credential for the remote device.', 1);
        }
        const minted = mintedResult.value;
        const approveRes = await fetch(`${normalizeBaseUrl(plan.baseUrl)}v1/auth/device/approve`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            Authorization: `CSS-Account-Token ${accountSession.token}`,
          },
          body: JSON.stringify({
            userCode,
            webId,
            podUrl,
            clientId: minted.id,
            clientSecret: minted.secret,
          }),
        });
        if (!approveRes.ok) {
          const err = await approveRes.json().catch(() => ({})) as { error?: string };
          throw new CliCommandError(
            'device_approve_failed',
            err.error || `Failed to approve remote device (HTTP ${approveRes.status}).`,
            1,
          );
        }
        approvalState.approved = true;
        approvalState.userCode = userCode;
        approvalState.clientId = minted.id;
      });

      if (joinResult.status !== 0 || !approvalState.approved) {
        throw new CliCommandError(
          'ssh_enroll_failed',
          `Remote enrollment failed (exit ${joinResult.status}): ${joinResult.stderr.trim() || joinResult.stdout.trim()}`,
          1,
        );
      }

      const summary = {
        sshTarget: plan.sshTarget,
        baseUrl: plan.baseUrl,
        webId,
        podUrl,
        deviceName: argv['device-name'] ?? argv.target,
        deviceRole: plan.deviceRole,
        clientId: approvalState.clientId,
        userCode: approvalState.userCode,
        copiesLocalCredentials: false,
      };
      if (argv.json) {
        writeJsonResult(summary, 'mesh_enroll');
        return;
      }
      process.stdout.write(`Enrolled ${plan.sshTarget} as a new device.\n`);
      process.stdout.write(`  webId:     ${webId}\n`);
      process.stdout.write(`  client_id: ${approvalState.clientId}\n`);
      process.stdout.write('No local credentials were copied; the remote machine received its own revocable credential.\n');
    } catch (error) {
      handleCliError(error, argv.json);
    }
  },
};

export const meshCommand: CommandModule<object, MeshBaseArgs> = {
  command: 'mesh',
  describe: 'Multi-machine onboarding helpers (single-use invite, join, SSH enroll)',
  builder: (yargs) =>
    (yargs
      .command(inviteCommand)
      .command(joinCommand)
      .command(enrollCommand)
      .demandCommand(1, 'Please specify a mesh subcommand') as unknown as Argv<MeshBaseArgs>),
  handler: () => {},
};
