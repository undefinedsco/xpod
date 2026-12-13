/** AgentFS native producer hosted-runner refresh (macos-14 -> macos-15, Bun installed).
 *
 * The CURRENT workflow bytes are the primary registered digest; the previously
 * reviewed bytes (run 42630283454 and earlier) stay admitted so historical
 * native artifacts keep verifying. Any other bytes remain unreviewed.
 */
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {parse} from 'yaml';
import {describe,expect,it} from 'vitest';

const ROOT=path.resolve(import.meta.dirname,'../..');
const WORKFLOW='.github/workflows/agentfs-native-acceptance.yml';
const bytes=readFileSync(path.join(ROOT,WORKFLOW));

describe('AgentFS native producer workflow identity',()=>{
  it('runs macOS natives on supported images with Bun and the built client before the supervisor regression',()=>{
    const job=parse(bytes.toString('utf8')).jobs['native-macos'];
    expect(job.strategy.matrix.include.map((row:any)=>[row.target,row.runner]))
      .toEqual([['darwin-arm64','macos-15'],['darwin-x64','macos-15-intel']]);
    const names=job.steps.map((step:any)=>step.uses ?? step.name);
    const bun=names.findIndex((name:string)=>name.startsWith('oven-sh/setup-bun@'));
    expect(bun).toBeGreaterThan(-1);
    expect(bun).toBeLessThan(names.indexOf('Lightweight supervisor regression'));
    expect(job.steps[bun].with['bun-version']).toBe('1.4.2');
    const build=names.indexOf('Build the workspace client the regression imports');
    expect(build).toBeGreaterThan(bun);
    expect(build).toBeLessThan(names.indexOf('Lightweight supervisor regression'));
    expect(job.steps[build].run).toContain('bun run --filter @undefineds.co/xpod-client build');
  });

  it('keeps a failed attempt\'s evidence out of the artifact name module-release consumes', () => {
    const jobs=parse(bytes.toString('utf8')).jobs;
    for (const job of ['native-macos','native-linux']) {
      const upload=jobs[job].steps.find((step:any)=>step.uses?.startsWith('actions/upload-artifact@'));
      expect(upload.if).toBe('always()');
      expect(upload.with.name).toBe("agentfs-native-${{ env.NATIVE_TARGET }}-${{ github.sha }}${{ job.status != 'success' && format('-failed-{0}', github.run_attempt) || '' }}");
    }
  });
});
