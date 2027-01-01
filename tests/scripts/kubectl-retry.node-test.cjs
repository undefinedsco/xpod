'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const root = path.resolve(__dirname, '../..');
const TLS = 'Unable to connect to the server: net/http: TLS handshake timeout';

/** A kubectl that fails the given number of times with one message, then echoes its input. */
function run(failures, message, args, input = '') {
  const dir = mkdtempSync(path.join(tmpdir(), 'kubectl-retry-'));
  try {
    const real = path.join(dir, 'kubectl');
    writeFileSync(path.join(dir, 'calls'), '');
    writeFileSync(real, `#!/usr/bin/env bash
echo call >> "${dir}/calls"
if [ "$(wc -l < "${dir}/calls")" -le ${failures} ]; then echo '${message}' >&2; exit 1; fi
echo "ran $*"; cat
`);
    chmodSync(real, 0o755);
    const result = spawnSync(path.join(root, 'scripts/kubectl-retry.sh'), args, {
      input, encoding: 'utf8', env: { ...process.env, KUBECTL_REAL: real, KUBECTL_RETRY_PAUSES: '0 0' },
    });
    return { ...result, calls: readFileSync(path.join(dir, 'calls'), 'utf8').trim().split('\n').length };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('repeats a command that never reached the cluster, with the same input', () => {
  for (const args of [ [ 'apply', '-f', '-' ], [ 'exec', '-i', 'pod', '--', 'sh', '-s' ] ]) {
    const result = run(2, TLS, args, 'kind: Secret\n');
    assert.equal(result.status, 0);
    assert.equal(result.calls, 3);
    assert.equal(result.stdout, `ran ${args.join(' ')}\nkind: Secret\n`);
  }
});

test('repeats an apply whose validation could not reach the cluster', () => {
  const message = 'error: error validating "x.yaml": error validating data: Get "https://cluster:6443/openapi/v3?timeout=32s": net/http: TLS handshake timeout';
  assert.equal(run(1, message, [ 'apply', '-f', 'x.yaml' ]).status, 0);
});

test('gives up with the original failure', () => {
  const result = run(9, TLS, [ 'get', 'pods' ]);
  assert.equal(result.status, 1);
  assert.equal(result.calls, 3);
  assert.match(result.stderr, /TLS handshake timeout/);
});

test('never repeats a command the cluster may have seen', () => {
  for (const message of [ 'Error from server (Conflict): changed', 'Unable to connect to the server: EOF', 'error: timed out waiting for the condition' ]) {
    assert.equal(run(1, message, [ 'apply', '-f', 'x.yaml' ]).calls, 1, message);
  }
});

test('every job that sets up the cluster uses it', () => {
  for (const name of [ 'candidate', 'deploy' ]) {
    const workflow = readFileSync(path.join(root, `.github/workflows/${name}.yml`), 'utf8');
    const jobs = workflow.match(/- name: Set up kubeconfig/gu).length;
    assert.equal(workflow.match(/install -m 755 scripts\/kubectl-retry\.sh "\$RUNNER_TEMP\/bin\/kubectl"/gu)?.length, jobs, name);
  }
});
