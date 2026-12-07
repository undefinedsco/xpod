const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const normal = require('../../scripts/lib/legacy-afs-supply.cjs');
const helper = require('../../scripts/lib/root-registry-supply.cjs');
const { buildNormalSupplyFixture } = require('./helpers/legacy-afs-supply-fixture.cjs');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const write = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value)); };
test('actual eleven-package source graph selects the standalone AFS emitter without mutating private source', () => {
  const root = path.resolve(__dirname, '../..'), authority = helper.sourceAuthority(root);
  const original = fs.readFileSync(path.join(root, 'packages/xpod-afs/package.json'));
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'tests/fixtures/legacy-root-658.package.json')));
  const supplied = ['xpod-cli', 'xpod-client', 'xpod-afs'].map(id => authority.workspaces.get('@undefineds.co/' + id).manifest);
  const recipes = helper.producerRecipes(manifest, authority, supplied);
  assert.equal(recipes.length, 11);
  assert.equal(recipes.filter(row => row.recipe === 'workspace-normal-pack').length, 7);
  assert.equal(recipes.filter(row => row.recipe === 'cli-normal-publication').length, 2);
  assert.equal(recipes.filter(row => row.recipe === 'afs-standalone-js').length, 1);
  assert.equal(recipes.filter(row => row.recipe === 'external-git-normal').length, 1);
  assert.equal(JSON.parse(original).private, true); assert.deepEqual(fs.readFileSync(path.join(root, 'packages/xpod-afs/package.json')), original);
});
test('real verifyCustody binds the producer coordinate, not the caller context', () => {
  // Drives the REAL verifyCustody against a minimal on-disk request receipt. This
  // is the R3/P1 blocker reproduced end to end: readRootSupply hands over the
  // consumer's own build input (attempt 2) while the retained originals belong to
  // producer attempt 1. A mirror of the clause cannot show that; this does.
  const saved = { ...process.env };
  const root = fs.realpathSync(fs.mkdtempSync(path.join(__dirname, '..', '..', '.test-data', 'legacy-afs-custody-')));
  try {
    process.env.GITHUB_ACTIONS = 'true';
    process.env.GITHUB_RUN_ID = '40637818669';
    process.env.GITHUB_RUN_ATTEMPT = '2';

    const SOURCE = 'a'.repeat(40), HEAD = 'b'.repeat(40), SHA = 'c'.repeat(64);
    const make = (dir, producerAttempt, consumerAttempt) => {
      fs.mkdirSync(dir, { recursive: true });
      const input = { sourceSha: SOURCE, runHeadSha: HEAD, runId: 40637818669, runAttempt: producerAttempt, indexSha256: SHA };
      const request = { kind: 'legacy-root-same-run-supply', input, producerAttempt, consumerAttempt,
        index: { path: 'supply-index.original.json', bytes: 1, sha256: SHA } };
      fs.writeFileSync(path.join(dir, 'request.original.json'), JSON.stringify(request));
      return request;
    };

    // The split pair is consistent: producer 1 recorded, and the caller context is
    // the consumer's own attempt 2 — exactly readRootSupply's situation. Asserting
    // that the coordinate gate no longer fires 1 !== 2 is the regression proof.
    const dir = path.join(root, 'split');
    const request = make(dir, 1, 2);
    const context = { sourceSha: SOURCE, runId: 40637818669, runAttempt: 2 };
    // It still fails later (no originals on disk), but never with the old
    // coordinate mismatch message.
    let error;
    try { normal.verifyCustody(dir, context, root); } catch (caught) { error = caught; }
    assert.ok(error, 'verifyCustody must fail without real originals');
    assert.doesNotMatch(String(error.message), /1 !== 2|expected 1 to equal 2/,
      'R2 defect: consumer context must not be compared to the producer coordinate');

    // One-sided replacement of the producer coordinate is refused.
    const bad = path.join(root, 'onesided');
    const badRequest = make(bad, 1, 2);
    badRequest.producerAttempt = 3;
    fs.writeFileSync(path.join(bad, 'request.original.json'), JSON.stringify(badRequest));
    assert.throws(() => normal.verifyCustody(bad, context, root), /producer coordinate\/selector mismatch/);

    // consumer < producer is refused as an impossible ordering.
    const inverted = path.join(root, 'inverted');
    make(inverted, 2, 1);
    const invertedRequest = JSON.parse(fs.readFileSync(path.join(inverted, 'request.original.json')));
    invertedRequest.input.runAttempt = 2;
    fs.writeFileSync(path.join(inverted, 'request.original.json'), JSON.stringify(invertedRequest));
    assert.throws(() => normal.verifyCustody(inverted, { ...context, runAttempt: 1 }, root),
      /consumer attempt precedes its producer/);
    assert.equal(request.producerAttempt, 1);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function fixture(operation) {
  const parent = path.resolve('.test-data/legacy-afs-supply'); fs.mkdirSync(parent, { recursive: true }); const root = fs.mkdtempSync(path.join(parent, 'case-'));
  try { return operation(root); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
test('portable original verifier preserves native receipt coordinates and rejects wrong-source/missing/hash/unclosed inputs', () => fixture(root => {
  // The complete original fixture (root files, three real tgz members, index,
  // commands, source and tool refs, and the consumer request) is built by the
  // shared helper. Defaults keep producer attempt 3 with the consumer on the same attempt.
  const built = buildNormalSupplyFixture(root);
  const originals = built.originals, context = built.context, index = built.index, indexFile = built.indexFile;
  const request = built.request;
  // The cross-OS source manifest hash the builder bound into the afs publication.
  const sourceHash = helper.reference(path.join(root, 'packages/xpod-afs/package.json')).sha256;
  assert.equal(built.artifacts.length, 3);
  assert.equal(normal.verify(originals, context, root).artifacts.length, 3);
  // All twelve tools remain canonical: only the cross-OS source manifest changes.
  const manifestFile = path.join(root, 'packages/xpod-afs/package.json'), manifestLF = fs.readFileSync(manifestFile);
  fs.writeFileSync(manifestFile, manifestLF.toString('utf8').replace(/\n/g, '\r\n'));
  assert.throws(() => normal.verify(originals, context, root), error => error.code === 'ERR_ASSERTION' && error.actual === sourceHash && error.expected === hash(fs.readFileSync(manifestFile)));
  fs.writeFileSync(manifestFile, Buffer.concat([manifestLF, Buffer.from(' ')]));
  assert.throws(() => normal.verify(originals, context, root), error => error.code === 'ERR_ASSERTION' && error.actual === sourceHash && error.expected === hash(fs.readFileSync(manifestFile)));
  fs.writeFileSync(manifestFile, manifestLF);
  assert.equal(normal.verify(originals, context, root).artifacts.length, 3);
  const toolFile = path.join(root, normal.tools[0]), toolBytes = fs.readFileSync(toolFile);
  fs.appendFileSync(toolFile, '\n// changed producer bytes\n');
  assert.throws(() => normal.verify(originals, context, root), /strictly equal/);
  fs.writeFileSync(toolFile, toolBytes);
  assert.equal(normal.verify(originals, context, root).artifacts.length, 3);
  // The same-run request comes from the builder; the assertions below still
  // exercise the real verifier paths.
  const environmentKeys = ['GITHUB_ACTIONS', 'GITHUB_REPOSITORY', 'GITHUB_RUN_ID', 'GITHUB_RUN_ATTEMPT'];
  const saved = Object.fromEntries(environmentKeys.map(key => [key, process.env[key]]));
  try {
    Object.assign(process.env, { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'undefinedsco/xpod', GITHUB_RUN_ID: '21', GITHUB_RUN_ATTEMPT: '3' });
    assert.equal(normal.verifyCustody(root, context, root).artifacts.length, 3);
    process.env.GITHUB_RUN_ID = '22'; assert.throws(() => normal.verifyCustody(root, context, root));
    process.env.GITHUB_RUN_ID = '21'; process.env.GITHUB_RUN_ATTEMPT = '4'; assert.throws(() => normal.verifyCustody(root, context, root));
    assert.equal(normal.verifyCustody(root, context, root, { retained: true }).artifacts.length, 3);

    // R3 full-chain positive: the SAME real originals are read by a caller
    // whose own context is consumer attempt 2, while the producer coordinate stays
    // 3 (this fixture's producer). This is exactly readRootSupply's situation and it
    // must still return the real three artifacts, not fail 3 !== 2.
    const splitRequest = { ...request, producerAttempt: 3, consumerAttempt: 4 };
    write(path.join(root, 'request.original.json'), splitRequest);
    process.env.GITHUB_RUN_ATTEMPT = '4';
    const splitResult = normal.verifyCustody(root, { ...context, runAttempt: 4 }, root);
    assert.equal(splitResult.artifacts.length, 3);
    assert.equal(splitResult.index.runAttempt, 3, 'retained originals stay bound to the producer');
    // One-sided producer replacement against the real request is still refused.
    write(path.join(root, 'request.original.json'), { ...splitRequest, producerAttempt: 4 });
    assert.throws(() => normal.verifyCustody(root, { ...context, runAttempt: 4 }, root),
      /producer coordinate\/selector mismatch/);
    // A live lane whose attempt is not the recorded consumer is refused.
    write(path.join(root, 'request.original.json'), splitRequest);
    process.env.GITHUB_RUN_ATTEMPT = '5';
    assert.throws(() => normal.verifyCustody(root, { ...context, runAttempt: 4 }, root));
    // A request whose index digest is not the producer's is refused.
    write(path.join(root, 'request.original.json'), { ...splitRequest, input: { ...splitRequest.input, indexSha256: '0'.repeat(64) } });
    process.env.GITHUB_RUN_ATTEMPT = '4';
    assert.throws(() => normal.verifyCustody(root, { ...context, runAttempt: 4 }, root));
    // Restore for the following assertions.
    write(path.join(root, 'request.original.json'), request);
  } finally {
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  assert.deepEqual(Object.fromEntries(environmentKeys.map(key => [key, process.env[key]])), saved);

  for (const mutate of [v => v.sourceSha = 'f'.repeat(40), v => v.runAttempt++, v => v.phases[0].groupAbsent = false, v => v.phases[0].command = '/posix/bun', v => v.nodeRuntime.args = ['-e', 'unqualified'], v => v.members[0].sha256 = '0'.repeat(64), v => v.members.push(v.members[0]), v => v.members[0].member = '../outside']) {
    const changed = structuredClone(index); mutate(changed); write(indexFile, changed); assert.throws(() => normal.verify(originals, context, root));
  }
  write(indexFile, index); fs.unlinkSync(path.join(originals, 'cli/client.tgz')); assert.throws(() => normal.verify(originals, context, root));
}));
test('builder produces an internally consistent producer1/consumer2 fixture that the real verifier accepts', () => fixture(root => {
  // Builder usability check (NOT the final full chain): the same complete fixture,
  // now with producer attempt 1 and an explicit split request recording consumer 2.
  // All producer-side coordinates must come from the same options.
  const built = buildNormalSupplyFixture(root, { runAttempt: 1, consumerAttempt: 2 });
  assert.equal(built.index.runAttempt, 1);
  assert.equal(built.index.runId, String(built.context.runId));
  assert.equal(built.index.sourceSha, built.context.sourceSha);
  assert.equal(built.request.producerAttempt, 1);
  assert.equal(built.request.consumerAttempt, 2);
  assert.equal(built.request.input.runAttempt, 1, 'producer originals are untouched by the split');
  assert.equal(built.artifacts.length, 3);

  const saved = { ...process.env };
  try {
    Object.assign(process.env, { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'undefinedsco/xpod',
      GITHUB_RUN_ID: String(built.context.runId), GITHUB_RUN_ATTEMPT: '2' });
    // Real verifier, consumer context 2 vs producer originals 1.
    const verified = normal.verifyCustody(root, { ...built.context, runAttempt: 2 }, root);
    assert.equal(verified.artifacts.length, 3);
    assert.equal(verified.index.runAttempt, 1, 'retained originals stay on the producer coordinate');
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
}));
test('the produce step shell freezes attempt only after a successful producer', () => {
  // Scope-explicit stub: run the EXACT step body against a temp GITHUB_OUTPUT with a
  // stand-in producer command, proving the ordering and the positive-integer gate.
  const workflow = require('yaml').parse(fs.readFileSync(path.resolve('.github/workflows/legacy-root-compat.yml'), 'utf8'));
  const produce = workflow.jobs.normal_afs.steps.find(row => row.id === 'produce');
  const root = fs.mkdtempSync(path.join('.test-data/legacy-afs-supply', 'shell-'));
  try {
    const runBody = (attempt, producerExit) => {
      const out = path.join(root, 'out-' + attempt + '-' + producerExit);
      fs.writeFileSync(out, '');
      // Replace the real producer invocation with a stub that records it ran.
      const marker = path.join(root, 'producer-ran-' + attempt + '-' + producerExit);
      // A producer stub that records it ran; a non-zero exit simulates failure. It
      // must not `exit` on success, or the following step lines would be skipped.
      const body = produce.run
        .replace('bun scripts/legacy-root-afs-supply.ts produce "$RUNNER_TEMP/legacy-root-normal-afs" "$SOURCE_SHA"',
          `echo ran > ${JSON.stringify(marker)}; ${producerExit === 0 ? 'mkdir -p "$RUNNER_TEMP/legacy-root-normal-afs"; printf "{}" > "$RUNNER_TEMP/legacy-root-normal-afs/supply-index.original.json"' : `exit ${producerExit}`}`);
      const result = spawnSync('bash', ['-euo', 'pipefail', '-c', body],
        {env: {...process.env, GITHUB_RUN_ATTEMPT: attempt, GITHUB_OUTPUT: out, RUNNER_TEMP: root, SOURCE_SHA: 'a'.repeat(40)},
          encoding: 'utf8'});
      return {status: result.status, output: fs.readFileSync(out, 'utf8'), ran: fs.existsSync(marker)};
    };

    // attempt 1: producer runs, and the frozen attempt is written afterwards.
    const ok = runBody('1', 0);
    assert.equal(ok.status, 0, 'valid attempt must succeed');
    assert.equal(ok.ran, true, 'the real producer command must still run');
    assert.equal(ok.output.trim(), 'attempt=1\nindex-sha256=' + hash(Buffer.from('{}')));

    // a non-canonical attempt is refused before the producer runs at all.
    for (const bad of ['0', '01', '2e0', 'abc', '']) {
      const rejected = runBody(bad, 0);
      assert.notEqual(rejected.status, 0, 'invalid attempt ' + JSON.stringify(bad) + ' must fail');
      assert.equal(rejected.ran, false, 'producer must not run for invalid attempt ' + JSON.stringify(bad));
      assert.equal(rejected.output.trim(), '', 'no attempt output may be written');
    }

    // a failing producer must not publish a success attempt.
    const failed = runBody('1', 3);
    assert.notEqual(failed.status, 0);
    assert.equal(failed.output.trim(), '', 'failed producer must not write attempt');
  } finally { fs.rmSync(root, {recursive: true, force: true}); }
});

test('workflow blocks every lane on the same-run successful producer and binds the download to the index digest', () => {
  const workflow = require('yaml').parse(fs.readFileSync(path.resolve('.github/workflows/legacy-root-compat.yml'), 'utf8'));
  assert.deepEqual(workflow.jobs.lanes.needs, ['plan', 'normal_afs']); assert.equal(workflow.jobs.normal_afs.name, 'legacy-root-normal-afs');
  assert.equal(workflow.jobs.normal_afs.if, undefined); assert.equal(workflow.jobs.normal_afs['continue-on-error'], undefined);
  const upload = workflow.jobs.normal_afs.steps.find(row => row.id === 'upload'); assert.equal(upload.if, undefined); assert.equal(upload['continue-on-error'], undefined);
  const diagnostics = workflow.jobs.normal_afs.steps.find(row => row.name === 'Retain original producer diagnostics even when supply fails');
  assert.equal(diagnostics.if, 'always()'); assert.equal(diagnostics['continue-on-error'], undefined); assert.equal(diagnostics.with.path, '${{ runner.temp }}/legacy-root-normal-afs/'); const fullOriginals = workflow.jobs.normal_afs.steps.find(row => row.name === 'Retain full normal CLI sourcekit originals even when supply fails'); assert.equal(fullOriginals.if, 'always()'); assert.equal(fullOriginals.with.path, '.test-data/afs-js-archive-ci-producer/'); assert.match(fullOriginals.with.name, /^legacy-root-normal-cli-originals-/); assert.notEqual(diagnostics.with.name, upload.with.name);
  assert.equal(workflow.jobs.lanes.if, undefined);
  const acquisitionDiagnostics = workflow.jobs.lanes.steps.find(row => row.name === 'Retain exact Bun acquisition diagnostics');
  assert.equal(acquisitionDiagnostics.if, "${{ always() && matrix.runtime == 'bun' }}");
  assert.equal(acquisitionDiagnostics.with.path, '${{ runner.temp }}/legacy-root-afs-input/');
  assert.notEqual(acquisitionDiagnostics.with.name, upload.with.name);
  const produce = workflow.jobs.normal_afs.steps.find(row => row.run?.includes('legacy-root-afs-supply.ts produce'));
  assert.equal(produce.env.EVENT_HEAD_SHA, '${{ github.event.pull_request.head.sha || github.sha }}'); assert.equal(produce.env.GITHUB_EVENT_HEAD_SHA, undefined);
  // The producer attempt is frozen inside the EXISTING produce step (no extra step):
  // the job output must reference that step's output, and the step must both run the
  // real producer command and write the attempt only after it succeeded.
  assert.equal(produce.id, 'produce');
  assert.equal(workflow.jobs.normal_afs.outputs['artifact-attempt'], '${{ steps.produce.outputs.attempt }}');
  assert.equal(workflow.jobs.normal_afs.steps.some(row => row.id === 'producer_identity'), false);
  // Exactly the budget's eight steps: no extra step can exist without breaking the
  // strict NORMAL_SUPPLY_BUDGET assertion in the CLI projection test.
  const { NORMAL_SUPPLY_BUDGET: budget } = require('../../scripts/lib/legacy-afs-publication-budget.cjs');
  assert.equal(workflow.jobs.normal_afs.steps.length, Object.keys(budget.steps).length);
  assert.match(produce.run, /set -euo pipefail/);
  // A bare `[[ ]]` is not fatal under `set -e`, so the step must guard explicitly.
  assert.match(produce.run, /\[\[ "\$GITHUB_RUN_ATTEMPT" =~ \^\[1-9\]\[0-9\]\*\$ \]\] \|\| \{ echo [^}]+; exit 1; \}/);
  assert.ok(produce.run.indexOf('legacy-root-afs-supply.ts produce') < produce.run.indexOf('"$GITHUB_OUTPUT"'),
    'attempt is written only after the producer command');
  // attempt expression must never fall back to a re-evaluated github.run_attempt.
  assert.doesNotMatch(JSON.stringify(workflow.jobs.normal_afs.outputs), /github\.run_attempt/);
  assert.equal(workflow.jobs.normal_afs.outputs['index-sha256'], '${{ steps.produce.outputs.index-sha256 }}');
  const download = workflow.jobs.lanes.steps.find(row => row.uses === 'actions/download-artifact@v4');
  assert.equal(download.if, "matrix.runtime == 'bun'"); assert.equal(download.with['artifact-ids'], '${{ needs.normal_afs.outputs.artifact-id }}');
  const acquire = workflow.jobs.lanes.steps.find(row => row.run?.includes('legacy-root-afs-supply.ts acquire'));
  assert.equal(acquire.if, "matrix.runtime == 'bun'"); assert.equal(acquire.env.SUPPLY_INDEX_SHA256, '${{ needs.normal_afs.outputs.index-sha256 }}');
  assert.ok(acquire.run.includes(download.with.path));
});

test('actual Bun entry qualifies Node 24 but refuses an extended parent budget outside the canonical recipe', () => fixture(root => {
  const control = path.join(root, 'control'); fs.mkdirSync(control);
  const cliDirectory = path.join(root, 'cli-evidence'), executed = path.join(root, 'candidate-executed');
  write(path.join(root, 'scripts/check-cli-publication.cjs'), `require('node:fs').writeFileSync(${JSON.stringify(executed)},'unexpected')`);
  const output = path.join(root, 'actual.original.json');
  const code = `const fs=require('node:fs');const helper=require(${JSON.stringify(path.resolve('scripts/lib/legacy-afs-supply.cjs'))});try{await helper.runNormalCli(${JSON.stringify(root)},${JSON.stringify(control)},${JSON.stringify(cliDirectory)});throw new Error('unexpected success')}catch(error){fs.writeFileSync(${JSON.stringify(output)},JSON.stringify({parentBun:process.versions.bun,error:error.message}));}`;
  const result = spawnSync('bun', ['-e', code], { env: process.env, encoding: 'utf8', timeout: 10000 }); assert.equal(result.status, 0, result.stderr);
  const observed = JSON.parse(fs.readFileSync(output)); assert.ok(observed.parentBun); assert.match(observed.error, /Invalid command evidence budget/);
  const runtime = JSON.parse(fs.readFileSync(path.join(control, 'normal-node.receipt.json')));
  normal.verifyNodeRuntime(runtime, control);
  assert.equal(fs.existsSync(executed), false);
}));

test('portable fixture isolates and restores a different CI run and attempt in a real child', () => {
  const env = { ...process.env, GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'undefinedsco/xpod', GITHUB_RUN_ID: '38850607818', GITHUB_RUN_ATTEMPT: '7' };
  // Start an independent test runner, rather than inheriting node:test child IPC mode.
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ['--test', '--test-reporter=tap', '--test-name-pattern=^portable original verifier', __filename], {
    env,
    encoding: 'utf8', timeout: 10000,
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /# pass 1/); assert.match(result.stdout, /# fail 0/);
});
