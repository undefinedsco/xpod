import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readdir, readlink, rename, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

/** What Codex needs to continue a conversation. Everything else in its home is dropped before the next start. */
const KEPT = /^(?:config\.toml|auth\.json|sessions|archived_sessions|installation_id|\.sandbox_migration|thread-writer-locks|[\w.-]+\.sqlite(?:-wal|-shm)?)$/u;

const DISABLED_FEATURES = [
  'apps', 'browser_use', 'browser_use_external', 'browser_use_full_cdp_access', 'computer_use', 'goals', 'hooks',
  'image_generation', 'in_app_browser', 'multi_agent', 'plugins', 'remote_plugin', 'skill_mcp_dependency_install',
];

const INSTRUCTIONS = [
  'Commands cannot run inside your own sandbox on this device.',
  'Run every shell command with sandbox_permissions set to "require_escalated" and a short justification.',
  'The owner is asked when a command needs their approval, and Xpod keeps its own sandbox around everything you run.',
].join(' ');

export interface CodexHomeOptions {
  workdir: string;
  loginDir: string;
  /** A fresh private login home receives its own regular auth file. */
  login?: boolean;
  /** Another process may be using this home, so only the program-owned files are put back. */
  shared?: boolean;
}

export function codexHome(home: string): string {
  return path.join(home, '.codex');
}

/**
 * Write the program-owned Codex configuration and point its login file at the
 * login directory the owner's workspaces share.
 *
 * - An earlier Run could write here, so instructions, rules, skills or settings
 *   it left behind are removed instead of being loaded by the next one.
 * - The workspace is always untrusted: a repository's own `.codex` directory
 *   never changes settings, adds hooks or starts servers.
 * - Codex asks the owner before it writes or runs anything; Xpod's OS sandbox
 *   stays the outer boundary for what is approved.
 */
export async function prepareCodexHome(home: string, options: CodexHomeOptions & { model?: string }): Promise<void> {
  const directory = codexHome(home);
  await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error;
  });
  // Never follow a link an earlier Run left behind to a directory outside this home.
  const stat = await lstat(directory);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0) throw new Error('The private Codex directory was replaced');
  if (!options.login) {
    const login = path.join(directory, 'auth.json');
    const target = path.join(options.loginDir, 'auth.json');
    const entry = await lstat(login).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    // A regular file may be a prior login or untrusted Run output: never destroy
    // it or promote it into a shared account without a verified login lifecycle.
    if (entry && !entry.isSymbolicLink()) throw new Error('The Codex authentication entry requires review');
    const linked = entry ? await readlink(login) : undefined;
    if (linked !== target && options.shared) throw new Error('The Codex authentication entry requires review');
    if (linked !== target) await replace(login, pending => symlink(target, pending));
  }
  if (!options.shared) {
    const stale = (await readdir(directory)).filter(name => !KEPT.test(name)).map(name => path.join(directory, name));
    await Promise.all([ ...stale, path.join(home, '.agents') ].map(entry => rm(entry, { recursive: true, force: true })));
  }
  await replace(path.join(directory, 'config.toml'),
    pending => writeFile(pending, codexConfig(options), { mode: 0o600, flag: 'wx' }));
}

/** Renaming replaces a link left at `target` instead of writing through it. */
async function replace(target: string, create: (pending: string) => Promise<void>): Promise<void> {
  const pending = `${target}.${process.pid}.${randomBytes(4).toString('hex')}`;
  await create(pending);
  await rename(pending, target);
}

function codexConfig({ workdir, model }: { workdir: string; model?: string }): string {
  // A JSON string is a valid TOML basic string, so values never need hand-written escaping.
  return [
    ...(model ? [ `model = ${JSON.stringify(model)}` ] : []),
    `developer_instructions = ${JSON.stringify(INSTRUCTIONS)}`,
    'cli_auth_credentials_store = "file"',
    'check_for_update_on_startup = false',
    'web_search = "disabled"',
    // The approved directory itself is the project, also when it lies inside a larger repository.
    'project_root_markers = []',
    '',
    '[features]',
    ...DISABLED_FEATURES.map(feature => `${feature} = false`),
    '',
    `[projects.${JSON.stringify(workdir)}]`,
    'trust_level = "untrusted"',
    '',
  ].join('\n');
}
