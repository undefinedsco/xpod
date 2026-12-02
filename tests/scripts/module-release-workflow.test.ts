import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { parse } from 'yaml';
import { provenanceProblems, waitForRegistry } from '../../scripts/module-release/verify-published';

const root = path.resolve(import.meta.dir, '../..');
const workflow = parse(readFileSync(path.join(root, '.github/workflows/module-release.yml'), 'utf8'));
const expected = { repository: 'undefinedsco/xpod', sha: 'a'.repeat(40), run: '123' };
const digest = 'b'.repeat(128);

/** Same shape as the SLSA v1 statement npm attaches to a provenance publish. */
function statement(overrides: { ref?: string; repository?: string; path?: string; commit?: string; run?: string; digest?: string } = {}) {
  return {
    subject: [{ name: 'pkg:npm/%40undefineds.co/xpod-cli@1.2.3', digest: { sha512: overrides.digest ?? digest } }],
    predicate: {
      buildDefinition: {
        externalParameters: { workflow: { ref: overrides.ref ?? 'refs/heads/staging', repository: overrides.repository ?? 'https://github.com/undefinedsco/xpod',
          path: overrides.path ?? '.github/workflows/module-release.yml' } },
        resolvedDependencies: [{ uri: 'git+https://github.com/undefinedsco/xpod@refs/heads/staging', digest: { gitCommit: overrides.commit ?? expected.sha } }],
      },
      runDetails: { metadata: { invocationId: `https://github.com/undefinedsco/xpod/actions/runs/${overrides.run ?? expected.run}/attempts/1` } },
    },
  };
}

describe('module release provenance read-back', () => {
  it('accepts a statement binding this package digest to the repo, staging, commit and run', () => {
    expect(provenanceProblems(statement(), '@undefineds.co/xpod-cli', digest, expected)).toEqual([]);
  });

  it('rejects provenance from another branch, workflow, commit, run or package digest', () => {
    const problems = (overrides: Parameters<typeof statement>[0]) => provenanceProblems(statement(overrides), '@undefineds.co/xpod-cli', digest, expected);
    expect(problems({ ref: 'refs/heads/feature' })).toEqual(['provenance ref is refs/heads/feature']);
    expect(problems({ path: '.github/workflows/other.yml' })).toEqual(['provenance workflow is .github/workflows/other.yml']);
    expect(problems({ commit: 'c'.repeat(40) })).toEqual([`provenance commit is ${'c'.repeat(40)}`]);
    expect(problems({ run: '999' })).toEqual(['provenance run is https://github.com/undefinedsco/xpod/actions/runs/999/attempts/1']);
    expect(problems({ digest: 'd'.repeat(128) })).toEqual(['provenance subject does not match the package digest']);
  });
});

describe('module release registry wait', () => {
  const responses = (...statuses: number[]) => {
    const queue = [...statuses];
    return async () => new Response(JSON.stringify({ ok: true }), { status: queue.shift() ?? 200 });
  };
  const fast = { waitMs: 60_000, firstDelayMs: 1, sleep: async () => {} };

  it('retries the 404 and 5xx of a first publish until the registry answers', async () => {
    expect(await waitForRegistry(responses(404, 503, 404, 200), response => response.json(), fast)).toEqual({ ok: true });
  });

  it('fails at once on other client errors and after the wait on lasting propagation', async () => {
    let error: unknown;
    await waitForRegistry(responses(403), response => response.json(), fast).catch(caught => { error = caught; });
    expect(String(error)).toContain('answered 403');
    error = undefined;
    await waitForRegistry(async () => new Response('', { status: 404 }), response => response.json(), { ...fast, waitMs: 0 }).catch(caught => { error = caught; });
    expect(String(error)).toContain('registry not ready');
  });

  it('retries while the parsed answer is not ready yet', async () => {
    let reads = 0;
    const value = await waitForRegistry(async () => new Response('{}'), async () => { reads += 1; if (reads < 3) throw new Error('packument lacks 1.0.0'); return reads; }, fast);
    expect(value).toEqual(3);
  });
});

describe('module release workflow', () => {
  const jobs = workflow.jobs as Record<string, { permissions?: Record<string, string>; env?: Record<string, string>; if?: string; steps: { run?: string }[] }>;

  it('builds only from staging and is dispatched by hand', () => {
    expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch']);
    expect(jobs.build.steps[0].run).toContain('refs/heads/staging');
  });

  it('gives the signing permission and the npm token only to the jobs that publish or promote', () => {
    for (const [name, job] of Object.entries(jobs)) {
      expect(job.permissions?.['id-token'] === 'write').toBe(name === 'publish');
      expect(Boolean(job.env?.NODE_AUTH_TOKEN)).toBe(name === 'publish' || name === 'promote');
      expect(job.permissions?.contents === 'write').toBe(name === 'promote');
    }
    expect(workflow.permissions).toEqual({ contents: 'read' });
  });

  it('publishes with provenance to next only in publish mode and promotes only on request', () => {
    expect(jobs.publish.if).toContain("inputs.mode == 'publish'");
    expect(jobs.publish.if).toContain("inputs.module == 'cli'");
    expect(workflow.jobs.publish.needs).toBe('check');
    expect(jobs.publish.steps.map(step => step.run ?? '').join('\n')).toContain('--provenance --access public --tag next');
    expect(jobs.promote.if).toContain('inputs.promote');
  });

  it('names package artifacts once per run so a rerun job finds what the build produced', () => {
    type Step = { uses?: string; with?: { name?: string; pattern?: string } };
    const steps = Object.values(workflow.jobs as Record<string, { steps: Step[] }>).flatMap(job => job.steps)
      .filter(step => /actions\/(upload|download)-artifact/u.test(step.uses ?? ''))
      .map(step => step.with?.name ?? step.with?.pattern ?? '')
      .filter(name => !name.includes('-reports-'));
    expect(steps.length).toBeGreaterThan(4);
    for (const name of steps) {
      expect(name.includes('run_attempt')).toBe(false);
      expect(name.endsWith('-${{ github.sha }}-${{ github.run_id }}')).toBe(true);
    }
    // The module-independent jobs read every package artifact of the module by one pattern.
    for (const job of ['publish', 'verify', 'promote']) {
      const download = (workflow.jobs[job].steps as Step[]).find(step => step.uses?.startsWith('actions/download-artifact'));
      expect(download?.with?.pattern).toBe('module-release-${{ inputs.module }}-*-${{ github.sha }}-${{ github.run_id }}');
    }
  });

  it('builds and installs each private API preview on its own native runner', () => {
    const api = workflow.jobs['api-build'] as { 'runs-on': string; steps: { run?: string }[] };
    expect(api['runs-on']).toBe('${{ matrix.runner }}');
    expect(workflow.jobs['api-targets'].steps[0].run).toContain('refs/heads/staging');
    const modeGuard = workflow.jobs['api-targets'].steps.find((step: { name?: string }) => step.name === 'Require API check mode');
    expect(modeGuard?.env).toEqual({ RELEASE_MODE: '${{ inputs.mode }}' });
    const runGuard = (mode: string) => spawnSync('sh', ['-c', modeGuard.run], {
      env: { RELEASE_MODE: mode }, encoding: 'utf8',
    });
    expect(runGuard('check').status).toBe(0);
    const publish = runGuard('publish');
    expect(publish.status).toBe(1);
    expect(publish.stdout).toContain('API publication requires verified release materials');
    const commands = api.steps.map(step => step.run ?? '').join('\n');
    expect(commands).toContain('scripts/api-module-producer.py');
    expect(commands).toContain('--notice-supplement packages/xpod-api/notice-supplements');
    expect(commands).toContain('--directory packages/xpod-api');
    expect(commands).not.toContain('--publishable');
    expect(commands).toContain('check-package.ts "$tarball" --module api --target');
    expect(commands).toContain('install-check.ts --cli dist/cli/cli.tgz --client dist/cli/client.tgz --module api');
    // The install check and the publish see the payload form npm accepts, after the package check read the files.
    const payload = commands.indexOf('payload-pack.ts "$tarball"');
    expect(payload > commands.indexOf('check-package.ts "$tarball"') && payload < commands.indexOf('install-check.ts --cli dist/cli/cli.tgz')).toBe(true);
  });
});
