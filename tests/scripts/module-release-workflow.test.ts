import { describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { embedsWorkspacePackages, provenanceCommit, provenanceProblems, registryTarball, waitForRegistry } from '../../scripts/module-release/verify-published';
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

  it('leaves a module carrying its own workspace tarballs to the CLI registry install', () => {
    expect(embedsWorkspacePackages({ dependencies: { '@undefineds.co/xpod-afs': 'file:./vendor/xpod-afs.tgz', '@undefineds.co/drizzle-solid': '0.3.26' } })).toBe(true);
    expect(embedsWorkspacePackages({ dependencies: { '@undefineds.co/xpod-client': '0.1.0-preview.6' } })).toBe(false);
    expect(embedsWorkspacePackages({})).toBe(false);
    expect(workflow.jobs['css-registry-install'].needs).toContain('verify');
  });

  it('keeps the original commit and run of a version this run found already published', () => {
    const existing = { ...expected, existing: ['@undefineds.co/xpod-cli'] };
    const earlier = statement({ commit: 'c'.repeat(40), run: '999' });
    expect(provenanceProblems(earlier, '@undefineds.co/xpod-cli', digest, existing)).toEqual([]);
    expect(provenanceCommit(earlier)).toBe('c'.repeat(40));
    // Repository, branch, workflow and digest stay strict; another package is not exempt.
    expect(provenanceProblems(statement({ commit: 'c'.repeat(40), ref: 'refs/heads/feature' }), '@undefineds.co/xpod-cli', digest, existing))
      .toEqual(['provenance ref is refs/heads/feature']);
    expect(provenanceProblems(earlier, '@undefineds.co/xpod-client', digest, existing)).toContain(`provenance commit is ${'c'.repeat(40)}`);
  });

  it('tags the commit verify read from the provenance, not the promoting run', () => {
    expect(workflow.jobs.publish.outputs.existing).toBe('${{ steps.publish.outputs.existing }}');
    const readback = workflow.jobs.verify.steps.find((step: { id?: string }) => step.id === 'readback');
    expect(readback.env.EXISTING_PACKAGES).toBe('${{ needs.publish.outputs.existing }}');
    expect(workflow.jobs.verify.outputs['tag-sha']).toBe('${{ steps.readback.outputs.tag-sha }}');
    expect(workflow.jobs.promote.env.TAG_SHA).toBe('${{ needs.verify.outputs.tag-sha }}');
    const promote = workflow.jobs.promote.steps.map((step: { run?: string }) => step.run ?? '').join('\n');
    expect(promote).toContain('-f sha="$TAG_SHA"');
    expect(promote).not.toContain('$GITHUB_SHA');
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

  it('waits out a tarball the CDN still 404s instead of comparing the error body', async () => {
    let reads = 0;
    const tarball = await registryTarball('https://registry.example/pkg.tgz', fast, async () => {
      reads += 1;
      return reads < 3 ? new Response('{"error":"Not found"}', { status: 404 }) : new Response(new Uint8Array([1, 2, 3]));
    });
    expect([...tarball]).toEqual([1, 2, 3]);
    expect(reads).toBe(3);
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

  it('gives OIDC only to the jobs that publish or move dist-tags, and stores no npm token', () => {
    for (const [name, job] of Object.entries(jobs)) {
      expect(job.permissions?.['id-token'] === 'write').toBe(['publish', 'promote', 'promote-existing'].includes(name));
      expect(job.env?.NODE_AUTH_TOKEN).toBeUndefined();
      if (['publish', 'promote', 'promote-existing'].includes(name)) {
        expect(job.steps.some(step => step.run?.includes('npm --version') && step.run.includes('11.21.0'))).toBe(true);
      }
      expect(job.permissions?.contents === 'write').toBe(name === 'promote' || name === 'promote-existing');
    }
    expect(workflow.permissions).toEqual({ contents: 'read' });
  });

  it('publishes with provenance to next only in publish mode and promotes only on request', () => {
    expect(jobs.publish.if).toContain("inputs.mode == 'publish'");
    expect(jobs.publish.if).toContain("needs.check.result == 'success'");
    expect(jobs.publish.if).toContain("needs.api-build.result == 'success' && needs.api-install.result == 'success'");
    expect(jobs.publish.if).not.toContain('pi-durable');
    expect(jobs.publish.if).toContain("needs.css-build.result == 'success'");
    expect(jobs.publish.if).toContain("needs.afs-install.result == 'success'");
    expect(workflow.jobs.publish.needs).toEqual(['check', 'api-build', 'api-install', 'css-build', 'css-install', 'afs-install']);
    const steps = jobs.publish.steps.map(step => step.run ?? '');
    const publish = steps.indexOf('bun scripts/module-release/publish-next.ts dist/module-release/*.tgz');
    expect(publish).toBeGreaterThanOrEqual(0);
    expect(jobs.promote.if).toContain('inputs.promote');
  });

  it('names package artifacts once per run so a rerun job finds what the build produced', () => {
    type Step = { uses?: string; with?: { name?: string; pattern?: string } };
    // A reusable-workflow call (css-native) has no steps of its own.
    const steps = Object.values(workflow.jobs as Record<string, { steps?: Step[] }>).flatMap(job => job.steps ?? [])
      .filter(step => /actions\/(upload|download)-artifact/u.test(step.uses ?? ''))
      .map(step => step.with?.name ?? step.with?.pattern ?? '')
      .filter(name => !name.includes('-reports-'));
    expect(steps.length).toBeGreaterThan(4);
    for (const name of steps) {
      expect(name.includes('run_attempt')).toBe(false);
      // Publishing a check run reads that run's artifacts for this same commit.
      expect(name.endsWith('-${{ github.sha }}-${{ github.run_id }}') || name.endsWith('-${{ github.sha }}-${{ inputs.from_check_run }}')).toBe(true);
    }
    // The module-independent jobs read every package artifact of the module by one pattern.
    for (const job of ['publish', 'verify', 'promote']) {
      // publish also has a from_check_run download; this run's own artifacts are read by pattern.
      const downloads = (workflow.jobs[job].steps as Step[]).filter(step => step.uses?.startsWith('actions/download-artifact'));
      expect(downloads.map(step => step.with?.pattern)).toContain('module-release-${{ inputs.module }}-*-${{ github.sha }}-${{ github.run_id }}');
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
    // Every module's check mode installs with the CLI and client built from the same source.
    expect(jobs.build.if).toBe("${{ inputs.mode != 'promote' && inputs.from_check_run == '' && (inputs.module == 'cli' || inputs.mode == 'check') }}");
    expect(jobs.check.if).toBe("${{ inputs.module == 'cli' }}");
    // Publishing a reused check run builds nothing, yet its registry installs still need their matrices.
    for (const module of ['api', 'css']) {
      expect(jobs[`${module}-targets`].if).toBe(`\${{ inputs.mode != 'promote' && inputs.module == '${module}' }}`);
      expect(jobs[`${module}-build`].if).toContain("inputs.from_check_run == ''");
      expect((workflow.jobs[`${module}-registry-install`] as { needs: string[] }).needs).toContain(`${module}-targets`);
    }
    expect(build.needs).toEqual(['api-targets', 'build']);
    expect(jobs['api-build'].if).toContain("inputs.mode == 'publish' || needs.build.result == 'success'");
    const convert = build.steps.find((step: { name?: string }) => step.name === 'Stamp, check and convert to the install-time dependency form');
    expect(convert.env.MODULE_RELEASE_MODE).toBe('${{ inputs.mode }}');
    expect(convert.run).toContain('if [[ "$MODULE_RELEASE_MODE" == publish ]]; then\n  stamp_args+=(--publishable)\nfi');
    expect(convert.run).toContain('stamp_args=(--directory packages/xpod-api)');
    // Reused check packages are private; publish makes them public as a publish-mode build would.
    const steps = jobs.publish.steps as { name?: string; uses?: string; if?: string; run?: string }[];
    const publishable = steps.findIndex(step => step.name === 'Make the reused module packages publishable');
    expect(steps[publishable].if).toBe("${{ inputs.from_check_run != '' && inputs.module != 'cli' }}");
    expect(steps[publishable].run).toContain('stamp-repository.ts "$tarball" "$tarball.public" --directory "packages/xpod-$MODULE" --publishable');
    const reupload = steps.findIndex(step => step.uses?.startsWith('actions/upload-artifact') && step.if === "${{ inputs.from_check_run != '' }}");
    expect(publishable > -1 && publishable < reupload).toBe(true);
    // The package check reads the complete staged closure before it is replaced by declarations.
    const check = convert.run.indexOf('check-package.ts "$staged" --module api --target linux-x64');
    const form = convert.run.indexOf('dependency-form.ts "$staged" dist/module-release/api.tgz --directory packages/xpod-api');
    expect(check >= 0 && form > check).toBe(true);
    expect(install.needs).toEqual(['api-targets', 'api-build', 'build']);
    expect(install['runs-on']).toBe("${{ matrix.runner == 'macos-15' && vars.MACOS_ARM64_RUNNER || matrix.runner }}");
    expect(install.strategy.matrix).toBe('${{ fromJSON(needs.api-targets.outputs.matrix) }}');
    const download = install.steps.find((step: { name?: string }) => step.name === 'Download the same-source CLI and client for check mode');
    expect(download.if).toBe("${{ inputs.mode == 'check' }}");
    expect(download.with).toEqual({ name: 'module-release-cli-packages-${{ github.sha }}-${{ github.run_id }}', path: 'dist/cli' });
    const installCommands = install.steps.map((step: { run?: string }) => step.run ?? '').join('\n');
    expect(installCommands).toContain('install-check.ts --cli dist/cli/cli.tgz --client dist/cli/client.tgz --module api --package dist/module-release/api.tgz');
    expect(commands + installCommands).not.toContain('payload-pack.ts');
  });
  it('releases the CLI, the API, CSS and AFS; the Pi durable library ships inside the API', () => {
    expect(workflow.on.workflow_dispatch.inputs.module.options).toEqual(['cli', 'api', 'css', 'afs']);
    // Publish versions come from package.json; only promote mode reads an input version.
    expect(workflow.on.workflow_dispatch.inputs.version.description).toContain('promote mode only');
    expect(JSON.stringify(Object.entries(workflow.jobs).filter(([name]) => name !== 'promote-existing'))).not.toContain('inputs.version');
    expect(Object.keys(workflow.jobs).filter(name => name.includes('pi-durable'))).toEqual([]);
  });

  it('re-installs the exact registry copy of the API on its native runners before promotion', () => {
    const verify = workflow.jobs.verify;
    const registryCopies = verify.steps.find(
      (step: { uses?: string; with?: { name?: string } }) => step.uses?.startsWith('actions/upload-artifact')
        && step.with?.name?.startsWith('module-release-registry-copies-'),
    );
    expect(registryCopies.if).toBe("${{ inputs.module != 'cli' }}");
    expect(registryCopies.with.name).toBe('module-release-registry-copies-${{ github.sha }}-${{ github.run_id }}');
    expect(registryCopies.with.path).toBe('dist/registry/');

    const promote = workflow.jobs.promote;
    expect(promote.needs).toEqual(['verify', 'api-registry-install', 'css-registry-install', 'afs-registry-install']);
    expect(promote.if).toContain("inputs.module == 'afs' && needs.afs-registry-install.result == 'success'");
    expect(promote.if).toContain("inputs.module == 'api' && needs.api-registry-install.result == 'success'");
    expect(promote.if).toContain("inputs.module == 'css' && needs.css-registry-install.result == 'success'");
  });

  it('builds one AFS package from four platform products, each with a native helper built in the same run', () => {
    expect(workflow.jobs['afs-native'].uses).toBe('./.github/workflows/agentfs-native-acceptance.yml');
    const build = workflow.jobs['afs-build'];
    expect(build.needs).toEqual(['afs-native', 'build']);
    const targets = build.strategy.matrix.include.map((row: { target: string }) => row.target);
    expect(targets).toEqual(['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64']);
    expect(workflow.jobs['afs-registry-install'].strategy.matrix).toEqual(build.strategy.matrix);
    expect(build.steps[0].run).toContain('refs/heads/staging');
    const native = build.steps.find((step: { name?: string }) => step.name === 'Take the native helper built in this run');
    // The artifact must come from this run; its pins are derived from the downloaded ZIP itself.
    expect(native.run).toContain('actions/runs/$GITHUB_RUN_ID/artifacts?name=$name');
    expect(native.run).toContain("row['workflow_run']['id'] == run");
    expect(native.run).toContain("hashlib.sha256(open(path, 'rb').read()).hexdigest() == digest");
    const commands = build.steps.map((step: { run?: string }) => step.run ?? '').join('\n');
    expect(commands).toContain('scripts/afs-module-producer.py --target "$TARGET"');
    expect(commands).not.toContain('native-authority.json');
    // A platform product only feeds the merge; it is never published on its own.
    const product = build.steps.find((step: { with?: { name?: string } }) => step.with?.name?.startsWith('afs-platform-product-'));
    expect(product.with.name).toBe('afs-platform-product-${{ matrix.target }}-${{ github.sha }}-${{ github.run_id }}');
    expect(commands).not.toContain('dependency-form.ts');
    const merge = workflow.jobs['afs-merge'];
    expect(merge.needs).toEqual(['afs-build']);
    const mergeRun = merge.steps.map((step: { run?: string }) => step.run ?? '').join('\n');
    const steps = ['merge-platform-packages.ts --module afs', 'stamp-repository.ts', 'check-package.ts "$staged" --module afs --target linux-x64',
      'dependency-form.ts "$staged" dist/module-release/afs.tgz --directory packages/xpod-afs'].map(text => mergeRun.indexOf(text));
    expect(steps.every((at, index) => at >= 0 && (index === 0 || at > steps[index - 1]!))).toBe(true);
    const upload = merge.steps.find((step: { with?: { name?: string } }) => step.with?.name === 'module-release-afs-package-${{ github.sha }}-${{ github.run_id }}');
    expect(upload.with.path).toBe('dist/module-release/');
    const install = workflow.jobs['afs-install'];
    expect(install.needs).toEqual(['afs-merge', 'build']);
    expect(install.strategy.matrix).toEqual(build.strategy.matrix);
    expect(install.steps.map((step: { run?: string }) => step.run ?? '').join('\n')).toContain('--module afs --package dist/module-release/afs.tgz');
    expect(workflow.jobs['afs-registry-install'].steps.map((step: { run?: string }) => step.run ?? '').join('\n')).toContain('--module afs --package dist/registry/afs.tgz');
  });

  it('builds one CSS package and gates release and readback on every installation target', () => {
    expect(workflow.jobs['css-native']).toBeUndefined();
    const build = workflow.jobs['css-build'];
    expect(build.needs).toEqual(['css-targets', 'build']);
    expect(build['runs-on']).toBe('ubuntu-24.04');
    const produce = build.steps.find((step: { name?: string }) => step.name === 'Produce the CSS package');
    expect(produce.run).toContain('scripts/css-module-producer.py --target linux-x64');
    const convert = build.steps.find((step: { name?: string }) => step.name === 'Stamp, check and convert to the install-time dependency form');
    const check = convert.run.indexOf('check-package.ts "$staged" --module css --target linux-x64');
    const form = convert.run.indexOf('dependency-form.ts "$staged" dist/module-release/css.tgz --directory packages/xpod-css');
    expect(check >= 0 && form > check).toBe(true);
    for (const job of ['css-install', 'css-registry-install']) {
      expect(workflow.jobs[job].strategy.matrix).toBe('${{ fromJSON(needs.css-targets.outputs.matrix) }}');
      expect(workflow.jobs[job]['runs-on']).toBe("${{ matrix.runner == 'macos-15' && vars.MACOS_ARM64_RUNNER || matrix.runner }}");
    }
    expect(workflow.jobs.publish.if).toContain("needs.css-install.result == 'success'");
    expect(workflow.jobs.promote.if).toContain("needs.css-registry-install.result == 'success'");
  });

});
