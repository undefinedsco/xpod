import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { githubOriginFacts, observeModuleProductGitHubOrigin } from '../../scripts/lib/independent-admission/github-origin';

const repo = path.resolve(import.meta.dir, '../..');
const workflowPath = '.github/workflows/api-module-product.yml';
const target = 'darwin-arm64';
let sequence = 0;

async function observePreview(options: {
  changedWorkflow?: boolean;
  branch?: string;
  event?: string;
  omitUpload?: boolean;
  jobName?: string;
  wrongDigest?: boolean;
} = {}) {
  const source = createHash('sha1').update('API preview origin ' + (++sequence)).digest('hex');
  const digest = 'a'.repeat(64);
  const input = {
    schemaVersion: 1 as const,
    runId: 5,
    runAttempt: 1,
    runHeadSha: source,
    sourceSha: source,
    artifactId: 8,
    artifactSha256: digest,
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async value => {
    const url = new URL(String(value));
    const endpoint = url.pathname.replace('/repos/undefinedsco/xpod/', '');
    let result: unknown;
    if (endpoint === 'actions/runs/5/attempts/1') {
      result = {
        id: 5, run_attempt: 1, head_sha: source, repository: { full_name: 'undefinedsco/xpod' },
        head_repository: { full_name: 'undefinedsco/xpod' }, status: 'completed', conclusion: 'success',
        event: options.event ?? 'workflow_dispatch', head_branch: options.branch ?? 'staging', workflow_id: 7,
        path: workflowPath, run_started_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:03:00Z',
      };
    } else if (endpoint === 'actions/workflows/7') {
      result = { id: 7, path: workflowPath };
    } else if (endpoint.startsWith('contents/')) {
      expect(url.searchParams.get('ref')).toBe(source);
      const name = endpoint.slice('contents/'.length);
      const original = readFileSync(path.join(repo, name));
      const bytes = options.changedWorkflow && name === workflowPath
        ? Buffer.concat([original, Buffer.from('\n# CI fixture, same command contract\n')]) : original;
      result = { type: 'file', path: name, encoding: 'base64', content: bytes.toString('base64') };
    } else if (endpoint === 'actions/artifacts/8') {
      result = {
        id: 8, expired: false, workflow_run: { id: 5, head_sha: source }, size_in_bytes: 100,
        digest: 'sha256:' + (options.wrongDigest ? 'b'.repeat(64) : digest),
        name: `api-module-products-${target}-${source}-5-1`, created_at: '2026-12-01T00:01:00Z',
      };
    } else if (endpoint === 'actions/runs/5/attempts/1/jobs') {
      const steps = ['Produce the actual API preview once'];
      if (!options.omitUpload) steps.push('Upload preview product and its original evidence');
      result = { total_count: 1, jobs: [{
        id: 10, run_id: 5, run_attempt: 1, head_sha: source,
        name: options.jobName ?? `products (${target})`, status: 'completed', conclusion: 'success',
        started_at: '2026-12-01T00:00:20Z', completed_at: '2026-12-01T00:02:00Z',
        steps: steps.map(name => ({ name, status: 'completed', conclusion: 'success' })),
      }] };
    } else {
      throw Error('Unexpected GitHub fixture endpoint ' + endpoint);
    }
    return new Response(JSON.stringify(result));
  }) as typeof fetch;
  try {
    return githubOriginFacts(await observeModuleProductGitHubOrigin(input, 'api', target));
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test('current API preview uses the staging job contract across workflow byte changes', async () => {
  const actual = await observePreview();
  const changed = await observePreview({ changedWorkflow: true });
  expect(actual?.target).toBe(target);
  expect(actual?.producerJobId).toBe(10);
  expect(changed?.producerJobId).toBe(10);
  expect(changed?.workflowSourceSha256).not.toBe(actual?.workflowSourceSha256);
});

test('current API preview still requires the exact staging job, evidence upload and artifact', async () => {
  await expect(observePreview({ branch: 'feature' })).rejects.toThrow('staging');
  await expect(observePreview({ event: 'push' })).rejects.toThrow('workflow_dispatch');
  await expect(observePreview({ omitUpload: true })).rejects.toThrow('producer job/attempt');
  await expect(observePreview({ jobName: `products (${target}, production-declared-unverified)` })).rejects.toThrow();
  await expect(observePreview({ wrongDigest: true })).rejects.toThrow('artifact binding');
});
