import { randomBytes } from 'node:crypto';
import { lstat, mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { RunModelAccess } from './RunModelAccess';

/** The name under which DSH looks the Run token up in its own credential file. Never set as a variable. */
export const DSH_MODEL_CREDENTIAL = 'XPOD_RUN_MODEL_TOKEN';

const PROVIDER = 'xpod';

/**
 * Write the program-owned home patch DSH applies after its own profiles, and the
 * credential file it reads the Run token from.
 *
 * - The single configured provider is this Run's relay, so nothing falls back
 *   to a user key or another vendor.
 * - The `read-only` preset makes DSH ask the ACP client before every write and
 *   command. Xpod answers routine workspace operations itself
 *   (`RoutineWorkspaceApprovals`) and asks the owner for the rest; its OS
 *   sandbox stays the outer boundary for what is approved.
 * - Both files are replaced for every Run, so nothing an earlier Run stored in
 *   them is used again.
 */
export async function prepareDshRun(home: string, access: RunModelAccess): Promise<Record<string, string>> {
  const directory = path.join(home, '.dsh');
  await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error;
  });
  // An earlier Run could write here. Never follow a link it left behind to a
  // directory outside this home. The home belongs to one conversation, whose Runs
  // the device executes one at a time, so it cannot change now.
  const stat = await lstat(directory);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0) throw new Error('The private DSH directory was replaced');
  await replacePrivateFile(path.join(directory, '.credentials.yaml'), {
    version: 1, refs: { [DSH_MODEL_CREDENTIAL]: access.token },
  });
  await replacePrivateFile(path.join(directory, 'cordis.patch.yml'), dshHomePatch(access));
  return { DSH_HOME: directory };
}

/** Renaming replaces a link left at `target` instead of writing through it. */
async function replacePrivateFile(target: string, document: object): Promise<void> {
  const pending = `${target}.${process.pid}.${randomBytes(4).toString('hex')}`;
  // JSON is valid YAML, so values never need hand-written escaping.
  await writeFile(pending, `${JSON.stringify(document, undefined, 2)}\n`, { mode: 0o600, flag: 'wx' });
  await rename(pending, target);
}

function dshHomePatch({ baseUrl, model }: RunModelAccess): object[] {
  return [
    { id: 'agent-default-model', config: { provider: PROVIDER, model } },
    { id: 'acp', config: { provider: PROVIDER, model } },
    {
      id: 'llm-pi-ai',
      config: {
        providers: {
          [PROVIDER]: {
            apiKeyEnv: DSH_MODEL_CREDENTIAL,
            api: 'openai-completions',
            baseURL: baseUrl,
            reasoning: 'high',
            models: [ { id: model, contextWindow: 1_000_000, maxTokens: 64_000, reasoningEfforts: { high: 'high' } } ],
            compat: {
              thinkingFormat: 'deepseek',
              supportsStore: false,
              supportsDeveloperRole: false,
              requiresReasoningContentOnAssistantMessages: true,
              maxTokensField: 'max_tokens',
            },
          },
        },
      },
    },
    {
      id: 'permission',
      config: { presets: { 'read-only': { sandbox: 'read-only', approval: 'ask' } }, defaultPreset: 'read-only' },
    },
  ];
}
