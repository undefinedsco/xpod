const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '../..');
const script = path.join(root, 'scripts/ci-unit-tests.sh');
const approval = 'tests/integration/PodRunApprovalDelivery.integration.test.ts';
const slowSuites = 'tests/storage/rdf/PostgresRdf tests/runtime/XpodRuntime.integration.test.ts';
const slow = `tests/storage/rdf/PostgresRdf*,tests/runtime/XpodRuntime.integration.test.ts,${approval}`;

/** Run the scope script in a scratch repo whose PR changed `changed`; return each `bun` invocation. */
function scope(mode, { event = 'push', changed = 'src/a.ts', shard, failOn } = {}) {
  fs.mkdirSync(path.join(root, '.test-data'), { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, '.test-data', 'ci-unit-scope-'));
  try {
    const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
    git('init', '-q'); git('config', 'user.email', 't@example.com'); git('config', 'user.name', 't');
    fs.writeFileSync(path.join(dir, 'README'), 'base'); git('add', '.'); git('commit', '-qm', 'base');
    const base = git('rev-parse', 'HEAD');
    fs.mkdirSync(path.dirname(path.join(dir, changed)), { recursive: true });
    fs.writeFileSync(path.join(dir, changed), 'change'); git('add', '.'); git('commit', '-qm', 'change');
    const bin = path.join(dir, 'bin'); fs.mkdirSync(bin);
    const log = path.join(dir, 'calls');
    fs.writeFileSync(path.join(bin, 'bun'), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${log}"
if [ -n "\${STUB_FAIL_ON:-}" ] && [[ "$*" == *"\$STUB_FAIL_ON"* ]]; then exit 1; fi
`, { mode: 0o755 });
    let failure;
    try {
      execFileSync('bash', [script, mode, ...(shard ? [shard] : [])], { cwd: dir, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`,
        EVENT_NAME: event, BASE_SHA: event === 'pull_request' ? base : '', GITHUB_STEP_SUMMARY: '', STUB_FAIL_ON: failOn ?? '' } });
    } catch (error) {
      failure = error;
    }
    if (failure && !failOn) {
      throw failure;
    }
    const calls = fs.readFileSync(log, 'utf8').trim().split('\n');
    if (failOn) {
      assert.ok(failure, `expected failure for ${failOn}`);
      assert.equal(failure.status, 1);
    }
    return calls;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('slow mode runs the runtime-lock suite alone before the slow group', () => {
  assert.deepEqual(scope('slow'), [`run test:run ${approval}`, `run test:run ${slowSuites}`]);
});

test('slow mode fails when either the isolated suite or the slow group fails', () => {
  for (const failOn of [approval, 'tests/storage/rdf/PostgresRdf']) {
    assert.deepEqual(scope('slow', { failOn }), [`run test:run ${approval}`, `run test:run ${slowSuites}`], failOn);
  }
});

test('pushes run the whole unit suite except the slow group', () => {
  assert.deepEqual(scope('main'), [`run test:run --exclude {${slow}}`]);
});

test('a pull request that changes pipeline files runs every contract test', () => {
  for (const changed of ['.github/workflows/ci.yml', 'scripts/x.ts', 'tests/scripts/y.test.ts', 'package.json', 'bun.lock']) {
    assert.deepEqual(scope('main', { event: 'pull_request', changed }), [`run test:run --exclude {${slow}}`], changed);
  }
});

test('a product-only pull request runs tests/scripts only where imports reach', () => {
  const calls = scope('main', { event: 'pull_request', changed: 'src/api/x.ts' });
  assert.equal(calls.length, 2);
  assert.equal(calls[0], `run test:run --exclude {${slow},tests/scripts/**}`);
  assert.match(calls[1], /^run test:run --changed [0-9a-f]{40} --passWithNoTests tests\/scripts$/);
});

test('a shard selects its vitest slice of every invocation and tolerates an empty slice', () => {
  assert.deepEqual(scope('main', { shard: '2/3' }), [`run test:run --shard=2/3 --passWithNoTests --exclude {${slow}}`]);
  const calls = scope('main', { event: 'pull_request', changed: 'src/api/x.ts', shard: '1/3' });
  assert.equal(calls[0], `run test:run --shard=1/3 --passWithNoTests --exclude {${slow},tests/scripts/**}`);
  assert.match(calls[1], /^run test:run --shard=1\/3 --changed [0-9a-f]{40} --passWithNoTests tests\/scripts$/);
  assert.throws(() => scope('main', { shard: '0/3' }), { status: 64 });
});
