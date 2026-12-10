#!/usr/bin/env bun
/**
 * Decide whether a publish may reuse the packages of an earlier module-release run instead
 * of rebuilding them (docs/module-publication-v2.md §10.7 P13). The run must be this
 * workflow on staging, for the same commit, concluded success, with every install check of
 * the module passed and its package artifact still present.
 *
 * Usage: GH_TOKEN=… bun scripts/module-release/reuse-check-run.ts --run <id> --module <id> --sha <commit>
 */
const WORKFLOW = '.github/workflows/module-release.yml';
const TARGETS = 4;

export interface Run { path?: string; head_branch?: string; head_sha?: string; event?: string; conclusion?: string | null; status?: string }
export interface Job { name: string; conclusion: string | null }
export interface Artifact { name: string; expired: boolean }

/** The jobs whose success proves the module's packages were installed and run. */
function installJobs(module: string, jobs: Job[]): Job[] {
  if (module === 'cli') return jobs.filter(job => job.name === 'check');
  return jobs.filter(job => job.name.startsWith(`${module}-install (`));
}

export function reuseProblems(input: { run: Run; jobs: Job[]; artifacts: Artifact[]; module: string; sha: string; runId: string }): string[] {
  const { run, jobs, artifacts, module, sha, runId } = input;
  const problems: string[] = [];
  if (!['cli', 'api', 'css', 'afs'].includes(module)) problems.push(`unknown module ${module}`);
  if (!/^[0-9a-f]{40}$/u.test(sha)) problems.push('exact commit required');
  if (run.path !== WORKFLOW) problems.push(`run ${runId} is ${run.path}, not ${WORKFLOW}`);
  if (run.head_branch !== 'staging') problems.push(`run ${runId} ran on ${run.head_branch}, not staging`);
  if (run.event !== 'workflow_dispatch') problems.push(`run ${runId} was triggered by ${run.event}`);
  if (run.head_sha !== sha) problems.push(`run ${runId} built ${run.head_sha}, not ${sha}`);
  if (run.status !== 'completed' || run.conclusion !== 'success') problems.push(`run ${runId} is ${run.status}/${run.conclusion}, not completed/success`);
  const installs = installJobs(module, jobs);
  const expected = module === 'cli' ? 1 : TARGETS;
  if (installs.length !== expected || installs.some(job => job.conclusion !== 'success')) {
    problems.push(`run ${runId} has ${installs.filter(job => job.conclusion === 'success').length}/${expected} passed install checks for ${module}`);
  }
  const suffix = `-${sha}-${runId}`;
  const packages = artifacts.filter(row => !row.expired && row.name.startsWith(`module-release-${module}-`) && row.name.endsWith(suffix)
    && !row.name.includes('-reports-'));
  if (!packages.length) problems.push(`run ${runId} has no unexpired module-release-${module}-*${suffix} package artifact`);
  return problems;
}

async function api<T>(path: string): Promise<T> {
  const response = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY ?? 'undefinedsco/xpod'}/${path}`, {
    headers: { authorization: `Bearer ${process.env.GH_TOKEN ?? ''}`, accept: 'application/vnd.github+json' },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`GitHub ${path} answered ${response.status}`);
  return await response.json() as T;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const value = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : '');
  const runId = value('--run'), module = value('--module'), sha = value('--sha');
  if (!/^[1-9]\d*$/u.test(runId) || !module || !sha) {
    console.error('usage: reuse-check-run.ts --run <id> --module <id> --sha <commit>');
    process.exit(64);
  }
  const run = await api<Run>(`actions/runs/${runId}`);
  const jobs = (await api<{ jobs: Job[] }>(`actions/runs/${runId}/jobs?per_page=100`)).jobs;
  const artifacts = (await api<{ artifacts: Artifact[] }>(`actions/runs/${runId}/artifacts?per_page=100`)).artifacts;
  const problems = reuseProblems({ run, jobs, artifacts, module, sha, runId });
  for (const problem of problems) console.error(`FAIL ${problem}`);
  if (problems.length) process.exit(1);
  console.log(`ok   publishing the ${module} packages of run ${runId} (${sha})`);
}
