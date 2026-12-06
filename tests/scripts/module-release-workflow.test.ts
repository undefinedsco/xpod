import { describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { provenanceProblems, waitForRegistry } from '../../scripts/module-release/verify-published';
import { publishNextPackage } from '../../scripts/module-release/publish-next';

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

describe('module release upload reconciliation', () => {
  async function fixture(run: (file: string, metadata: (integrity?: string) => Response) => Promise<void>) {
    const testRoot = path.join(root, '.test-data');
    mkdirSync(testRoot, { recursive: true });
    const temp = mkdtempSync(path.join(testRoot, 'module-publish-next-'));
    try {
      mkdirSync(path.join(temp, 'package'));
      const identity = { name: '@undefineds.co/xpod-test', version: '0.0.0-preview.1' };
      writeFileSync(path.join(temp, 'package/package.json'), JSON.stringify(identity));
      const file = path.join(temp, 'fixture.tgz');
      expect(spawnSync('tar', ['-czf', file, '-C', temp, 'package']).status).toBe(0);
      const exact = 'sha512-' + createHash('sha512').update(readFileSync(file)).digest('base64');
      await run(file, (integrity = exact) => Response.json({ ...identity, dist: { integrity } }));
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }

  it('uses existing identical bytes, and blocks missing integrity, conflicts and preflight outages', async () => {
    await fixture(async (file, metadata) => {
      const attempt = () => { throw Error('must not upload'); };
      expect(await publishNextPackage(file, { readRegistry: async () => metadata(), publishTarball: attempt })).toBe('existing');
      await expect(publishNextPackage(file, { readRegistry: async () => metadata('different'), publishTarball: attempt })).rejects.toThrow('different contents');
      await expect(publishNextPackage(file, { readRegistry: async () => Response.json({}), publishTarball: attempt })).rejects.toThrow('invalid registry');
      await expect(publishNextPackage(file, { readRegistry: async () => new Response(null, { status: 503 }), publishTarball: attempt })).rejects.toThrow('preflight answered 503');
    });
  });

  it('reads back after a failed upload without uploading a second time', async () => {
    await fixture(async (file, metadata) => {
      const responses = [new Response(null, { status: 404 }), new Response(null, { status: 503 }), metadata()];
      let attempts = 0;
      const state = await publishNextPackage(file, {
        readRegistry: async url => {
          expect(url).toBe('https://registry.npmjs.org/%40undefineds.co%2Fxpod-test/0.0.0-preview.1');
          return responses.shift()!;
        },
        publishTarball: () => { attempts++; return 1; },
        readback: { waitMs: 1000, firstDelayMs: 1, sleep: async () => {} },
      });
      expect(state).toBe('reconciled');
      expect(attempts).toBe(1);
      expect(responses).toHaveLength(0);
    });
  });

  it('fails closed when a failed upload has no visible version or another digest', async () => {
    await fixture(async (file, metadata) => {
      let attempts = 0;
      const failed = () => { attempts++; return 1; };
      const missing = () => new Response(null, { status: 404 });
      await expect(publishNextPackage(file, {
        readRegistry: async () => missing(), publishTarball: failed, readback: { waitMs: 0 },
      })).rejects.toThrow('read-back did not confirm');
      expect(attempts).toBe(1);
      const responses = [missing(), metadata('different')];
      await expect(publishNextPackage(file, {
        readRegistry: async () => responses.shift()!, publishTarball: failed,
      })).rejects.toThrow('different contents');
      expect(attempts).toBe(2);
    });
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
    expect(jobs.publish.if).toContain("needs.check.result == 'success'");
    expect(jobs.publish.if).toContain("needs.api-build.result == 'success' && needs.api-install.result == 'success'");
    expect(jobs.publish.if).toContain("needs.pi-durable-check.result == 'success'");
    expect(workflow.jobs.publish.needs).toEqual(['check', 'api-build', 'api-install', 'pi-durable-check']);
    const steps = jobs.publish.steps.map(step => step.run ?? '');
    const publish = steps.indexOf('bun scripts/module-release/publish-next.ts dist/module-release/*.tgz');
    expect(publish).toBeGreaterThanOrEqual(0);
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

  it('builds one cross-platform API package and installs it on every native runner', () => {
    const build = workflow.jobs['api-build'];
    const install = workflow.jobs['api-install'];
    expect(build['runs-on']).toBe('ubuntu-24.04');
    expect(build.strategy).toBeUndefined();
    expect(workflow.jobs['api-targets'].steps[0].run).toContain('refs/heads/staging');
    const commands = build.steps.map((step: { run?: string }) => step.run ?? '').join('\n');
    expect(commands).toContain('scripts/api-module-producer.py --target linux-x64');
    expect(commands).toContain('--notice-supplement packages/xpod-api/notice-supplements');
    expect(jobs.build.if).toContain("inputs.module == 'api' && inputs.mode == 'check'");
    expect(jobs.check.if).toBe("${{ inputs.module == 'cli' }}");
    expect(build.needs).toEqual(['api-targets', 'build']);
    expect(jobs['api-build'].if).toContain("inputs.mode == 'publish' || needs.build.result == 'success'");
    const convert = build.steps.find((step: { name?: string }) => step.name === 'Stamp, check and convert to the install-time dependency form');
    expect(convert.env.MODULE_RELEASE_MODE).toBe('${{ inputs.mode }}');
    expect(convert.run).toContain('if [[ "$MODULE_RELEASE_MODE" == publish ]]; then\n  stamp_args+=(--publishable)\nfi');
    expect(convert.run).toContain('stamp_args=(--directory packages/xpod-api)');
    // The package check reads the complete staged closure before it is replaced by declarations.
    const check = convert.run.indexOf('check-package.ts "$staged" --module api --target linux-x64');
    const form = convert.run.indexOf('dependency-form.ts "$staged" dist/module-release/api.tgz --directory packages/xpod-api');
    expect(check >= 0 && form > check).toBe(true);
    expect(install.needs).toEqual(['api-targets', 'api-build', 'build']);
    expect(install['runs-on']).toBe('${{ matrix.runner }}');
    expect(install.strategy.matrix).toBe('${{ fromJSON(needs.api-targets.outputs.matrix) }}');
    const download = install.steps.find((step: { name?: string }) => step.name === 'Download the same-source CLI and client for check mode');
    expect(download.if).toBe("${{ inputs.mode == 'check' }}");
    expect(download.with).toEqual({ name: 'module-release-cli-packages-${{ github.sha }}-${{ github.run_id }}', path: 'dist/cli' });
    const installCommands = install.steps.map((step: { run?: string }) => step.run ?? '').join('\n');
    expect(installCommands).toContain('install-check.ts --cli dist/cli/cli.tgz --client dist/cli/client.tgz --module api --package dist/module-release/api.tgz');
    expect(commands + installCommands).not.toContain('payload-pack.ts');
  });
  it('builds the cross-platform Pi Durable archive once and installs it on every native target', () => {
    expect(workflow.on.workflow_dispatch.inputs.module.options).toContain('pi-durable');
    const targets = workflow.jobs['pi-durable-targets'];
    const build = workflow.jobs['pi-durable-build'];
    const check = workflow.jobs['pi-durable-check'];
    // The matrix is staging-only and native; publish mode is admitted, not rejected here.
    expect(targets.steps[0].run).toContain('refs/heads/staging');
    expect(targets.steps[0].run).not.toContain('test "$RELEASE_MODE" = check');
    expect(targets.steps.at(-1).run).toContain('scripts/pi-durable/product-targets.ts');
    expect(targets.outputs.matrix).toBe('${{ steps.targets.outputs.matrix }}');
    // One build: the archive carries no native code, so no target produces its own.
    expect(build['runs-on']).toBe('ubuntu-24.04');
    expect(build.strategy).toBeUndefined();
    const buildRun = build.steps.find((step: { name?: string }) => step.name === 'Build and check the Pi Durable archive').run;
    expect(buildRun).toContain('--source-commit "$GITHUB_SHA"');
    expect(buildRun).toContain('prepare-pi-durable.ts "$root/candidate/pi-durable.tgz" dist/module-release/pi-durable.tgz');
    expect(buildRun).toContain('check-package.ts dist/module-release/pi-durable.tgz');
    const archiveUpload = build.steps.find(
      (step: { uses?: string; with?: { name?: string } }) => step.uses?.startsWith('actions/upload-artifact')
        && step.with?.name?.startsWith('module-release-pi-durable-packages-'),
    );
    expect(archiveUpload.with.name).toBe('module-release-pi-durable-packages-${{ github.sha }}-${{ github.run_id }}');
    // Every native target installs that same archive under Bun and Node.
    expect(check.needs).toEqual(['pi-durable-targets', 'pi-durable-build']);
    expect(check['runs-on']).toBe('${{ matrix.runner }}');
    expect(check.strategy.matrix).toBe('${{ fromJSON(needs.pi-durable-targets.outputs.matrix) }}');
    const download = check.steps.find((step: { uses?: string }) => step.uses?.startsWith('actions/download-artifact'));
    expect(download.with.name).toBe(archiveUpload.with.name);
    const run = check.steps.find((step: { name?: string }) => step.name === 'Install the Pi Durable archive under Bun and Node').run;
    expect(run).toContain('archive=dist/module-release/pi-durable.tgz');
    expect(run).toContain('verify-preview.ts "$archive"');
    expect(run).toContain('node reports/pi-durable/verify-node.mjs "$archive"');
  });

  it('re-installs the exact registry copies of API and Pi Durable on their native runners before promotion', () => {
    const verify = workflow.jobs.verify;
    const registryCopies = verify.steps.find(
      (step: { uses?: string; with?: { name?: string } }) => step.uses?.startsWith('actions/upload-artifact')
        && step.with?.name?.startsWith('module-release-registry-copies-'),
    );
    expect(registryCopies.if).toContain("inputs.module == 'api'");
    expect(registryCopies.if).toContain("inputs.module == 'pi-durable'");
    expect(registryCopies.with.name).toBe('module-release-registry-copies-${{ github.sha }}-${{ github.run_id }}');
    expect(registryCopies.with.path).toBe('dist/registry/');

    const install = workflow.jobs['pi-durable-registry-install'];
    expect(install.needs).toContain('pi-durable-targets');
    expect(install.needs).toContain('verify');
    expect(install.if).toContain("inputs.module == 'pi-durable'");
    expect(install.if).toContain("needs.pi-durable-targets.result == 'success'");
    expect(install.if).toContain("needs.verify.result == 'success'");
    expect(install.name).toBe('pi-durable-registry-install (${{ matrix.target }})');
    expect(install['runs-on']).toBe('${{ matrix.runner }}');
    expect(install.strategy.matrix).toBe('${{ fromJSON(needs.pi-durable-targets.outputs.matrix) }}');
    expect(install.env.PRODUCT_TARGET).toBe('${{ matrix.target }}');
    const run = install.steps.find((step: { name?: string }) => step.name === 'Install the exact registry release under Bun and Node').run;
    // Matching native runner: the host must equal the target before either consumer runs.
    expect(run).toContain('scripts/pi-durable/product-targets.ts "$PRODUCT_TARGET" --require-host');
    expect(run).toContain('archive=dist/registry/pi-durable.tgz');
    expect(run).toContain('bun --no-env-file scripts/pi-durable/verify-preview.ts "$archive" --version "$PRODUCT_VERSION" --registry');
    expect(run).toContain('node reports/pi-durable-registry/verify-node.mjs "$archive" --version "$PRODUCT_VERSION" --registry');
    expect(run.match(/--registry/gu)).toHaveLength(2);

    const promote = workflow.jobs.promote;
    expect(promote.needs).toContain('verify');
    expect(promote.needs).toContain('pi-durable-registry-install');
    expect(promote.if).toContain("inputs.module == 'pi-durable' && needs.pi-durable-registry-install.result == 'success'");
  });

});
