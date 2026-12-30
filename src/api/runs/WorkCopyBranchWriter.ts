import { createHash } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { GitFailure, runHostGit } from './WorkCopyGit';

/**
 * Puts saved work into the registered source repository as one new branch.
 *
 * The owner's repository is trusted, but the objects come from a work copy, so nothing is taken on faith:
 * the pack is checked object by object (`index-pack --strict`) before it is stored, the new commit must
 * connect to what the repository already has, and the branch is created only if no ref of that name
 * exists. Nothing else changes: no checkout, index, working tree, stash, config or existing ref, and no hook runs.
 */
export interface BranchWriteInput {
  source: string;
  /** A private home for git; never the owner's. */
  home: string;
  /** The commit to save and the baseline it grew from. */
  tip: string;
  base: string;
  /** A self-contained pack of what `tip` has beyond `base`. */
  pack: string;
  /** The task's name, as the owner wrote it. */
  title: string;
  /** Tells apart two branches of one name; stable for one copy so that saving twice finds the first. */
  salt: string;
  /** Ends up in the reflog of the new branch. */
  reason: string;
}

export interface WrittenBranch {
  /** The short branch name, `xpod/…`. */
  branch: string;
  commit: string;
  /** The same commit was already saved under this name by an earlier attempt. */
  reused: boolean;
}

const NAMESPACE = 'xpod/';
const MAX_SLUG = 40;
const MAX_ATTEMPTS = 8;

/** A branch-safe name made of the task's words: ASCII letters and digits joined by single dashes, limited in length. */
export function branchSlug(title: string, fallback: string): string {
  const slug = title.normalize('NFKD').toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, MAX_SLUG)
    .replace(/-+$/u, '');
  return slug || `task-${createHash('sha256').update(fallback).digest('hex').slice(0, 8)}`;
}

export async function writeBranch(input: BranchWriteInput): Promise<WrittenBranch> {
  const options = { cwd: input.source, home: input.home, ceiling: parentOf(input.source) };
  const git = (args: string[], extra: { input?: string; inputFile?: string } = {}) => runHostGit(args, { ...options, ...extra });
  const zero = '0'.repeat(input.tip.length);

  const existing = new Map<string, string>();
  for (const line of (await git([ 'for-each-ref', '--format=%(refname)%00%(objectname)', 'refs/heads/xpod' ])).split('\n')) {
    const [ name, object ] = line.split('\0');
    if (name && object) existing.set(name.slice('refs/heads/'.length), object);
  }
  for (const [ name, object ] of existing) {
    if (object === input.tip) return { branch: name, commit: input.tip, reused: true };
  }

  // The pack is checked in a scratch repository that borrows the objects of the source: every object must pass
  // the object check and the commit must connect to what the source has. Only then is it stored in the source,
  // so a refused pack leaves nothing behind there.
  const scratch = path.join(path.dirname(input.pack), 'verify');
  await mkdir(scratch, { recursive: true, mode: 0o700 });
  const sourceObjects = (await git([ 'rev-parse', '--path-format=absolute', '--git-path', 'objects' ])).trim();
  const inScratch = (args: string[], extra: { inputFile?: string } = {}) => runHostGit(args, {
    cwd: scratch, home: input.home, env: { GIT_DIR: scratch, GIT_ALTERNATE_OBJECT_DIRECTORIES: sourceObjects }, ...extra,
  });
  await runHostGit([ 'init', '--bare', '-q', scratch ], { cwd: scratch, home: input.home });
  await inScratch([ 'index-pack', '--stdin', '--strict' ], { inputFile: input.pack });
  await inScratch([ 'rev-list', '--objects', '--quiet', input.tip, '--not', input.base ]);
  await git([ 'index-pack', '--stdin', '--strict' ], { inputFile: input.pack });
  await rm(input.pack, { force: true });

  const slug = branchSlug(input.title, input.salt);
  const suffix = createHash('sha256').update(input.salt).digest('hex').slice(0, 6);
  const candidates = [ slug, `${slug}-${suffix}`, ...Array.from({ length: MAX_ATTEMPTS }, (_, index) => `${slug}-${suffix}-${index + 2}`) ];
  for (const candidate of candidates) {
    const branch = `${NAMESPACE}${candidate}`;
    if (existing.has(branch)) continue;
    if (!await git([ 'check-ref-format', `refs/heads/${branch}` ]).then(() => true, () => false)) continue;
    try {
      // The old value of all zeros means the ref must not exist yet, so nothing is ever overwritten.
      await git([ 'update-ref', '-m', input.reason, `refs/heads/${branch}`, input.tip, zero ]);
      return { branch, commit: input.tip, reused: false };
    } catch (error) {
      if (!(error instanceof GitFailure)) throw error;
      existing.set(branch, '');
    }
  }
  throw new Error('No free branch name');
}

function parentOf(directory: string): string {
  return directory.slice(0, Math.max(1, directory.lastIndexOf('/')));
}
