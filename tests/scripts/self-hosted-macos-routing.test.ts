import { describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';

const dir = path.resolve(import.meta.dir, '../../.github/workflows');
const workflows = readdirSync(dir).filter(file => file.endsWith('.yml'))
  .map(file => ({ file, text: readFileSync(path.join(dir, file), 'utf8') }))
  .map(row => ({ ...row, yaml: parse(row.text) }));
const FORK_GUARD = 'github.event.pull_request.head.repo.full_name == github.repository';

describe('optional self-hosted arm64 Mac', () => {
  const routed = workflows.flatMap(({ file, yaml }) => Object.entries(yaml.jobs ?? {})
    .filter(([, job]: [string, any]) => String(job['runs-on'] ?? '').includes('vars.MACOS_ARM64_RUNNER'))
    .map(([name, job]: [string, any]) => ({ file, name, runsOn: String(job['runs-on']), triggers: Object.keys(yaml.on ?? {}), push: yaml.on?.push })));

  it('is used by the release and package jobs that wait on hosted macOS capacity', () => {
    expect(new Set(routed.map(row => row.file))).toEqual(new Set(['cli-package.yml', 'afs-js-archive-consumer.yml', 'module-release.yml', 'legacy-root-compat.yml', 'candidate.yml', 'release.yml', 'release-desktop.yml']));
  });

  it('never runs a fork pull request on the self-hosted Mac', () => {
    for (const row of routed) {
      if (row.triggers.includes('pull_request') || row.triggers.includes('pull_request_target')) {
        expect(`${row.file}:${row.name} ${row.runsOn.includes(FORK_GUARD)}`).toBe(`${row.file}:${row.name} true`);
      } else {
        // Without pull requests, only maintainers start these: by hand, by merging to staging or by a release tag.
        expect(row.triggers.filter(trigger => !['push', 'workflow_dispatch', 'workflow_call'].includes(trigger))).toEqual([]);
        if (row.triggers.includes('push')) expect(row.push).toEqual(row.push.tags ? { tags: ['v*'] } : { branches: ['staging'] });
      }
    }
  });

  it('keeps macOS off pull requests and runs it after merge, while releases still install on macOS', () => {
    for (const file of ['cli-package.yml', 'afs-js-archive-consumer.yml']) {
      const row = workflows.find(item => item.file === file)!;
      expect(Object.keys(row.yaml.on)).toContain('push');
      expect(row.yaml.on.push.branches).toEqual(['staging']);
      for (const job of Object.values(row.yaml.jobs) as any[]) {
        const os = String(job.strategy?.matrix?.os ?? '');
        if (!os.includes('macos')) continue;
        expect(os).toContain(`github.event_name == 'pull_request' && fromJSON('["ubuntu-latest"]')`);
        expect(os).toContain(`fromJSON('["ubuntu-latest","macos-latest"]')`);
      }
    }
    const release = workflows.find(item => item.file === 'module-release.yml')!.text;
    expect(release).toContain('runner: macos-15');
  });

  it('builds, accepts and releases the desktop there', () => {
    const jobs = workflows.find(item => item.file === 'candidate.yml')!.yaml.jobs;
    const release = workflows.find(item => item.file === 'release-desktop.yml')!.yaml.jobs;
    for (const job of [jobs.build_desktop_rc, jobs.accept_desktop_rc, release.build_desktop_macos]) {
      expect(job['runs-on']).toBe("${{ vars.MACOS_ARM64_RUNNER || 'macos-15' }}");
      expect(JSON.stringify(job)).not.toContain('secrets.');
    }
  });

  it('falls back to the hosted runner when the variable is unset', () => {
    for (const row of routed) expect(/\|\| (matrix\.(os|runner)|'macos-15') \}\}$/u.test(row.runsOn)).toBe(true);
  });
});
