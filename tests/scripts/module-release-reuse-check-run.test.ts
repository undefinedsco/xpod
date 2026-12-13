import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { reuseProblems, type Artifact, type Job, type Run } from '../../scripts/module-release/reuse-check-run';

const sha = 'a'.repeat(40);
const runId = '123';
const run: Run = { path: '.github/workflows/module-release.yml', head_branch: 'staging', head_sha: sha, event: 'workflow_dispatch', status: 'completed', conclusion: 'success' };
const installs = (module: string, conclusion = 'success'): Job[] =>
  ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64'].map(target => ({ name: `${module}-install (${target})`, conclusion }));
const packageOf = (module: string): Artifact[] => [{ name: `module-release-${module}-package-${sha}-${runId}`, expired: false }];

describe('publishing a passed check run without rebuilding', () => {
  it('accepts module-release on staging for the same commit with every install passed', () => {
    expect(reuseProblems({ run, jobs: installs('css'), artifacts: packageOf('css'), module: 'css', sha, runId })).toEqual([]);
    expect(reuseProblems({ run, jobs: [{ name: 'check', conclusion: 'success' }],
      artifacts: [{ name: `module-release-cli-packages-${sha}-${runId}`, expired: false }], module: 'cli', sha, runId })).toEqual([]);
  });

  it('refuses another workflow, branch, commit or conclusion', () => {
    for (const [change, reason] of [
      [{ path: '.github/workflows/ci.yml' }, 'not .github/workflows/module-release.yml'],
      [{ head_branch: 'feature' }, 'not staging'],
      [{ head_sha: 'b'.repeat(40) }, `not ${sha}`],
      [{ conclusion: 'failure' }, 'not completed/success'],
    ] as const) {
      expect(reuseProblems({ run: { ...run, ...change }, jobs: installs('css'), artifacts: packageOf('css'), module: 'css', sha, runId }).join('\n')).toContain(reason);
    }
  });

  it('refuses a run whose installs did not all pass or whose package is gone', () => {
    const partial = [...installs('css').slice(0, 3), { name: 'css-install (linux-x64)', conclusion: 'cancelled' }];
    expect(reuseProblems({ run, jobs: partial, artifacts: packageOf('css'), module: 'css', sha, runId }).join('\n')).toContain('3/4 passed install checks');
    expect(reuseProblems({ run, jobs: installs('css'), artifacts: [{ ...packageOf('css')[0], expired: true }], module: 'css', sha, runId }).join('\n')).toContain('no unexpired');
    expect(reuseProblems({ run, jobs: installs('css'), artifacts: packageOf('css'), module: 'afs', sha, runId }).join('\n')).toContain('0/4 passed install checks for afs');
  });

  it('skips every build when publishing a check run, and hands its packages to the later jobs', () => {
    const workflow = parse(readFileSync(path.resolve(import.meta.dir, '../../.github/workflows/module-release.yml'), 'utf8'));
    expect(workflow.on.workflow_dispatch.inputs.from_check_run.type).toBe('string');
    for (const name of ['build', 'api-build', 'css-build', 'afs-native']) expect(workflow.jobs[name].if).toContain("inputs.from_check_run == ''");
    // The target jobs only compute matrices; the registry installs of a reused publish expand them.
    for (const name of ['api-targets', 'css-targets']) expect(workflow.jobs[name].if).not.toContain('from_check_run');
    const publish = workflow.jobs.publish;
    expect(publish.if).toContain("inputs.from_check_run != ''");
    expect(publish.permissions.actions).toBe('read');
    const steps = publish.steps as { name?: string; uses?: string; if?: string; run?: string; with?: Record<string, string> }[];
    const check = steps.findIndex(step => step.run?.includes('reuse-check-run.ts'));
    const download = steps.findIndex(step => step.with?.['run-id'] === '${{ inputs.from_check_run }}');
    const upload = steps.findIndex(step => step.with?.name === 'module-release-${{ inputs.module }}-reused-${{ github.sha }}-${{ github.run_id }}');
    const publishStep = steps.findIndex(step => step.name === 'Publish to next with provenance');
    expect(check).toBeGreaterThan(-1);
    expect(check < download && download < upload && upload < publishStep).toBe(true);
    expect(steps[download].with?.pattern).toBe('module-release-${{ inputs.module }}-*-${{ github.sha }}-${{ inputs.from_check_run }}');
  });
});
