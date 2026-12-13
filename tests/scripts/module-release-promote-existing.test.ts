import { describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { promotionPackages, publishedProvenance } from '../../scripts/module-release/promote-existing';

const bytes = Buffer.from('published package');
const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
const digest = createHash('sha512').update(bytes).digest('hex');
const commit = 'c'.repeat(40);

function statement(name: string, overrides: { ref?: string; path?: string; digest?: string } = {}) {
  return { subject: [{ name: `pkg:npm/${name.replace('@', '%40')}@1.0.0`, digest: { sha512: overrides.digest ?? digest } }],
    predicate: {
      buildDefinition: {
        externalParameters: { workflow: { ref: overrides.ref ?? 'refs/heads/staging', repository: 'https://github.com/undefinedsco/xpod',
          path: overrides.path ?? '.github/workflows/module-release.yml' } },
        resolvedDependencies: [{ digest: { gitCommit: commit } }],
      },
      runDetails: { metadata: { invocationId: 'https://github.com/undefinedsco/xpod/actions/runs/99/attempts/1' } },
    } };
}

/** A registry answering the version metadata and attestations of one or two packages. */
function registry(rows: Record<string, { dependencies?: Record<string, string>; statement?: unknown }>) {
  return async (url: string) => {
    for (const [coordinate, row] of Object.entries(rows)) {
      const [name, version] = [coordinate.slice(0, coordinate.lastIndexOf('@')), coordinate.slice(coordinate.lastIndexOf('@') + 1)];
      const encoded = name.replace('/', '%2f');
      if (url.endsWith(`/${encoded}/${version}`)) return Response.json({ name, version, dependencies: row.dependencies ?? {}, dist: { integrity } });
      if (url.endsWith(`/attestations/${encoded}@${version}`)) {
        const payload = Buffer.from(JSON.stringify(row.statement ?? statement(name))).toString('base64');
        return Response.json({ attestations: [{ predicateType: 'https://slsa.dev/provenance/v1', bundle: { dsseEnvelope: { payload } } }] });
      }
    }
    if (url.includes('-materials/')) return new Response('{}', { status: 404 });
    return new Response('{}', { status: 403 });
  };
}

describe('promoting a version module-release already published', () => {
  it('moves the module package, and the CLI together with its exact client', async () => {
    expect(await promotionPackages('css', '0.1.0-preview.2', registry({}))).toEqual([{ name: '@undefineds.co/xpod-css', version: '0.1.0-preview.2' }]);
    const cli = registry({ '@undefineds.co/xpod-cli@0.1.0-preview.7': { dependencies: { '@undefineds.co/xpod-client': '0.1.0-preview.6' } } });
    expect(await promotionPackages('cli', '0.1.0-preview.7', cli)).toEqual([
      { name: '@undefineds.co/xpod-cli', version: '0.1.0-preview.7' }, { name: '@undefineds.co/xpod-client', version: '0.1.0-preview.6' }]);
  });

  it('moves a module\'s same-version materials companion when it was published', async () => {
    const css = registry({ '@undefineds.co/xpod-css-materials@0.1.0-preview.3': {} });
    expect(await promotionPackages('css', '0.1.0-preview.3', css)).toEqual([
      { name: '@undefineds.co/xpod-css', version: '0.1.0-preview.3' }, { name: '@undefineds.co/xpod-css-materials', version: '0.1.0-preview.3' }]);
  });

  it('refuses ranges and modules that are not single packages', async () => {
    await expect(promotionPackages('css', 'latest', registry({}))).rejects.toThrow('exact version');
    await expect(promotionPackages('claude-acp', '1.0.0', registry({}))).rejects.toThrow('single-package');
  });

  it('accepts staging module-release provenance for the published digest and returns the building commit', async () => {
    const pkg = { name: '@undefineds.co/xpod-css', version: '0.1.0-preview.2' };
    expect(await publishedProvenance(pkg, 'undefinedsco/xpod', registry({ [`${pkg.name}@${pkg.version}`]: {} }))).toEqual({ problems: [], commit });
    for (const bad of [{ ref: 'refs/heads/feature' }, { path: '.github/workflows/other.yml' }, { digest: 'd'.repeat(128) }]) {
      const result = await publishedProvenance(pkg, 'undefinedsco/xpod', registry({ [`${pkg.name}@${pkg.version}`]: { statement: statement(pkg.name, bad) } }));
      expect(result.problems.length).toBeGreaterThan(0);
    }
  });

  it('promotes from staging only, without building, and never moves an existing tag', () => {
    const workflow = parse(readFileSync(path.resolve(import.meta.dir, '../../.github/workflows/module-release.yml'), 'utf8'));
    expect(workflow.on.workflow_dispatch.inputs.mode.options).toContain('promote');
    expect(workflow.on.workflow_dispatch.inputs.version.type).toBe('string');
    const job = workflow.jobs['promote-existing'];
    expect(job.if).toBe("${{ inputs.mode == 'promote' }}");
    expect(job.permissions).toEqual({ contents: 'write' });
    const runs = job.steps.map((step: { run?: string }) => step.run ?? '').join('\n');
    expect(runs).toContain('refs/heads/staging');
    expect(runs).toContain('promote-existing.ts');
    expect(runs).toContain('already points at');
    // A missing tag answers 404 with a body on stdout; only the exit status says it is absent.
    expect(runs).toContain('if existing="$(gh api');
    expect(runs).not.toContain('|| true)"');
    expect(/bun install|module-producer|build-package|npm publish/u.test(runs)).toBe(false);
    // No build or publish job starts in promote mode.
    for (const name of ['build', 'api-targets', 'css-targets', 'afs-native']) expect(workflow.jobs[name].if).toContain("inputs.mode != 'promote'");
  });
});
