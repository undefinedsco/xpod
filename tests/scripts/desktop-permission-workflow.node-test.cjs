const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');
const read = name => yaml.load(fs.readFileSync(path.resolve(__dirname, '../../.github/workflows', name), 'utf8'));

test('RC requires real permission producer and source-bound artifact in the combined mandatory desktop gate', () => {
  const { jobs } = read('candidate.yml');
  // Building never waits for the RC deployment; only the permission acceptance does.
  assert.ok(!jobs.build_desktop_rc.needs.includes('deploy_and_accept'));
  const accept = jobs.accept_desktop_rc;
  for (const name of ['build_desktop_rc', 'deploy_and_accept']) assert.ok(accept.needs.includes(name));
  assert.ok(!jobs.build_desktop_rc.steps.some(step => step.run?.includes('accept-packaged-desktop-permissions.ts')));
  const archive = accept.steps.find(step => step.uses === 'actions/download-artifact@v4');
  assert.equal(archive.with.name, 'xpod-desktop-macos-${{ needs.metadata.outputs.candidate }}');
  assert.equal(archive.with.path, 'desktop/release');
  const producer = accept.steps.find(step => step.run?.includes('bun scripts/accept-packaged-desktop-permissions.ts'));
  assert.ok(producer);
  assert.ok(accept.steps.indexOf(archive) < accept.steps.indexOf(producer));
  assert.doesNotMatch(producer.run, /--key-file|XPOD_LIVE_PROVIDER_API_KEY_CONFIG/);
  assert.match(producer.run, /--source-sha "\$\{\{ github\.sha \}\}"/);
  assert.match(producer.run, /--archive "\$new_zip"/);
  assert.equal(producer['continue-on-error'], undefined);
  const upload = accept.steps.find(step => step.with?.name === 'desktop-permission-acceptance-${{ github.sha }}');
  assert.equal(upload.with['if-no-files-found'], 'error');
  assert.equal(upload.with.path, '${{ runner.temp }}/desktop-permission-evidence.json');
  // A failed producer must still leave a redacted stage/error summary in the log
  // and as an artifact; the private directory itself is never uploaded in clear.
  const failureSummary = accept.steps.find(step => step.with?.name === 'desktop-permission-failure-${{ github.sha }}');
  assert.ok(failureSummary);
  assert.equal(failureSummary.if, 'failure()');
  assert.equal(failureSummary.with['if-no-files-found'], 'ignore');
  assert.equal(failureSummary.with.path, '${{ runner.temp }}/desktop-permission-private/failure-safe.json');
  assert.ok(!failureSummary.with.path.endsWith('failure-private.json'));
  // The real errors leave the runner only sealed to the maintainers' key.
  const seal = accept.steps.find(step => step.run?.includes('scripts/sealed-diagnostics.cjs seal'));
  assert.equal(seal.if, 'failure()');
  assert.match(seal.run, /--in "\$\{RUNNER_TEMP\}\/desktop-permission-private"/);
  assert.equal(accept.env.XPOD_DIAGNOSTICS_PUBLIC_KEY, '${{ vars.XPOD_DIAGNOSTICS_PUBLIC_KEY }}');
  const sealed = accept.steps.find(step => String(step.with?.name).startsWith('desktop-permission-sealed-'));
  assert.equal(sealed.if, 'failure()');
  assert.match(sealed.with.path, /diagnostics\.sealed$/);
  for (const step of accept.steps.filter(item => item.uses === 'actions/upload-artifact@v4')) {
    assert.ok(!String(step.with.path).includes('desktop-permission-private/failure-private'));
    assert.ok(String(step.with.path) !== '${{ runner.temp }}/desktop-permission-private');
  }
  // The desktop's own promotion evidence is produced by its acceptance job;
  // the service acceptance never reads it.
  const combined = accept.steps.find(step => step.run?.includes('node scripts/desktop-acceptance.cjs'));
  assert.ok(combined);
  for (const flag of ['--self-update-evidence', '--permission-evidence', '--expected-archive', '--checks-out']) assert.ok(combined.run.includes(flag));
  const evidence = accept.steps.find(step => step.with?.name === 'desktop-acceptance-${{ github.sha }}');
  assert.ok(accept.steps.indexOf(combined) < accept.steps.indexOf(evidence));
  const final = jobs.finalize_acceptance.steps;
  assert.ok(!final.some(step => String(step.with?.name ?? '').startsWith('desktop-')));
  assert.ok(!final.some(step => step.run?.includes('scripts/desktop-acceptance.cjs')));
});

test('stable repeats both actual operations and self-update for its newly built exact archive', () => {
  const job = read('release-desktop.yml').jobs.build_desktop_macos;
  assert.ok(job.steps.some(step => step.run?.includes('bun scripts/accept-packaged-desktop-permissions.ts')));
  // The stable path runs the UNCHANGED helper through the runner-ref diagnostic
  // wrapper, so the assertion must describe that real shape instead of a bare
  // direct invocation. Both paths still pass the same canonical helper file.
  const selfUpdate = job.steps.find(step => step.run?.includes('capture-self-update-diagnostics.mjs'));
  assert.ok(selfUpdate, 'the stable self-update step must use the diagnostic wrapper');
  assert.match(selfUpdate.run, /^\s*node "\$GITHUB_WORKSPACE\/\.test-data\/ci-diagnostics\/scripts\/diagnostics\/capture-self-update-diagnostics\.mjs" \\/mu);
  assert.match(selfUpdate.run, /--snapshot-dir "\$\{RUNNER_TEMP\}\/desktop-selfupdate-diagnostics"/);
  assert.match(selfUpdate.run, /-- desktop\/scripts\/packaged-update-acceptance\.mjs/u,
    'the REAL unchanged helper must still be the program the wrapper runs');
  // Required helper arguments survive the wrapping.
  assert.match(selfUpdate.run, /--old "\$old_app"/);
  assert.match(selfUpdate.run, /--old-zip "\$old_zip"/);
  assert.match(selfUpdate.run, /--old-release-tag "\$old_tag"/);
  assert.match(selfUpdate.run, /--new-zip "\$new_zip"/);
  assert.match(selfUpdate.run, /--version "\$RELEASE_VERSION"/);
  assert.match(selfUpdate.run, /--source-sha "\$XPOD_ACCEPTED_SHA"/);
  assert.match(selfUpdate.run, /--timeout 180000/);
  assert.match(selfUpdate.run, /--evidence-out "\$\{RUNNER_TEMP\}\/desktop-self-update-evidence\.json"/);
  const combined = job.steps.find(step => step.run?.includes('node scripts/desktop-acceptance.cjs'));
  assert.ok(combined);
  assert.match(combined.run, /--version "\$RELEASE_VERSION"/);
  assert.match(combined.run, /--source-sha "\$XPOD_ACCEPTED_SHA"/);
  assert.match(combined.run, /--expected-archive "\$new_zip"/);
  const evidence = job.steps.find(step => step.with?.name === 'desktop-stable-acceptance-${{ needs.desktop_guard.outputs.source_sha }}');
  assert.equal(evidence.with['if-no-files-found'], 'error');
  assert.ok(!evidence.with.path.includes('private'));
  const stableFailure = job.steps.find(step => step.with?.name === 'desktop-permission-failure-${{ needs.desktop_guard.outputs.source_sha }}');
  assert.ok(stableFailure);
  assert.equal(stableFailure.if, 'failure()');
  assert.equal(stableFailure.with.path, '${{ runner.temp }}/desktop-permission-private/failure-safe.json');
});

test('each path retains verified packages exactly once before mandatory acceptance, then publishes', () => {
  const workflow = read('release-desktop.yml');
  const steps = workflow.jobs.build_desktop_macos.steps;
  const name = 'xpod-desktop-macos-${{ needs.desktop_guard.outputs.version }}';
  const MEDIA = ['desktop/release/*.dmg', 'desktop/release/*.zip',
    'desktop/release/*.blockmap', 'desktop/release/latest-mac.yml'];

  // Two mutually exclusive producers of the SAME artifact: a full build and a
  // reuse of already-built media. This is one upload per path, not two.
  const mediaUploads = steps.filter(step => step.uses === 'actions/upload-artifact@v4' && step.with?.name === name);
  assert.equal(mediaUploads.length, 2, 'one full-build upload and one reuse upload');
  assert.deepEqual(mediaUploads.map(step => step.if).sort(),
    ['env.REUSE_MEDIA != \'true\'', 'env.REUSE_MEDIA == \'true\''], 'the two uploads must be mutually exclusive');

  const executes = (step, reuseMedia) => {
    if (step.if === undefined) return true;
    if (step.if === "env.REUSE_MEDIA == 'true'") return reuseMedia;
    if (step.if === "env.REUSE_MEDIA != 'true'") return !reuseMedia;
    throw new Error('unexpected condition: ' + step.if);
  };

  const permissionAt = steps.findIndex(step => step.run?.includes('bun scripts/accept-packaged-desktop-permissions.ts'));
  // The step is found by the wrapper it runs; the helper path alone is nested
  // inside the wrapper's argv and must not be used as the step identity.
  const selfUpdateAt = steps.findIndex(step =>
    step.run?.includes('capture-self-update-diagnostics.mjs')
    && step.run?.includes('-- desktop/scripts/packaged-update-acceptance.mjs'));
  assert.ok(permissionAt >= 0 && selfUpdateAt > permissionAt, 'self-update acceptance must follow permissions');
  assert.ok(steps[selfUpdateAt].run.includes('node scripts/desktop-acceptance.cjs'));
  assert.ok(steps[selfUpdateAt].run.indexOf('-- desktop/scripts/packaged-update-acceptance.mjs')
    < steps[selfUpdateAt].run.indexOf('node scripts/desktop-acceptance.cjs'),
  'the real self-update helper must finish before the combined gate');
  const verifyAt = steps.findIndex(step => step.name === 'Verify packaged version and native runtime payload');
  const retentionAt = steps.findIndex(step => step.run?.includes('retain-desktop-release-media.py'));

  for (const reuseMedia of [false, true]) {
    const path = reuseMedia ? 'reuse' : 'build';
    const uploads = steps.filter(step =>
      step.uses === 'actions/upload-artifact@v4' && step.with?.name === name && executes(step, reuseMedia));
    assert.equal(uploads.length, 1, path + ' path must upload the artifact exactly once');
    const upload = uploads[0];
    assert.equal(upload['continue-on-error'], undefined, path + ' upload must not tolerate failure');
    assert.equal(upload.with['if-no-files-found'], 'error');
    assert.deepEqual(String(upload.with.path).trim().split('\n').map(line => line.trim()), MEDIA,
      path + ' path must ship the same four media patterns');
    const uploadAt = steps.indexOf(upload);
    assert.ok(uploadAt < permissionAt, path + ' custody must precede permission acceptance');
    // Each path is guarded by its OWN verified input immediately before custody.
    if (reuseMedia) {
      assert.ok(retentionAt >= 0 && retentionAt < uploadAt, 'reuse custody must follow its own retention step');
    } else {
      assert.ok(verifyAt >= 0 && verifyAt < uploadAt, 'only verified packages may be retained');
    }
    // Acceptance is mandatory on BOTH paths.
    assert.ok(executes(steps[permissionAt], reuseMedia), path + ' path must run permission acceptance');
    assert.ok(executes(steps[selfUpdateAt], reuseMedia), path + ' path must run self-update acceptance');
  }

  assert.equal(steps[permissionAt]['continue-on-error'], undefined);
  assert.equal(steps[selfUpdateAt]['continue-on-error'], undefined);

  const evidence = steps.find(step => step.with?.name === 'desktop-stable-acceptance-${{ needs.desktop_guard.outputs.source_sha }}');
  assert.equal(evidence.with['if-no-files-found'], 'error');
  assert.ok(!evidence.with.path.includes('private'));
  const stableFailure = steps.find(step => step.with?.name === 'desktop-permission-failure-${{ needs.desktop_guard.outputs.source_sha }}');
  assert.ok(stableFailure);
  assert.equal(stableFailure.if, 'failure()');
  assert.equal(stableFailure.with.path, '${{ runner.temp }}/desktop-permission-private/failure-safe.json');

  const publish = workflow.jobs.create_github_release;
  assert.ok(publish.needs.includes('build_desktop_macos'), 'publication must depend on the build job succeeding');
  assert.equal(publish.if, undefined, 'publication must not bypass a failed desktop job');
  assert.equal(publish['continue-on-error'], undefined);
  const download = publish.steps.find(step => step.uses === 'actions/download-artifact@v4');
  assert.equal(download.with?.name, name, 'publication must download the exact retained artifact');
  // Same-run consumption: no cross-run selection that could pick another attempt.
  assert.equal(download.with?.['run-id'], undefined, 'publication must consume this run\'s artifact');
  assert.ok(!publish.steps.some(step => String(step.if ?? '').includes('always()')));
});

test('RC scale-down waits for desktop and final acceptance even when upstream jobs fail', () => {
  const { jobs } = read('candidate.yml');
  assert.ok(!jobs.deploy_and_accept.steps.some(step => step.name === 'Scale RC deployments to zero'));
  const cleanup = jobs.cleanup_rc;
  assert.equal(cleanup.if, '${{ always() }}');
  for (const name of ['deploy_and_accept', 'build_desktop_rc', 'accept_desktop_rc', 'finalize_acceptance']) assert.ok(cleanup.needs.includes(name));
  assert.equal(cleanup.concurrency.group, jobs.deploy_and_accept.concurrency.group);
  const scale = cleanup.steps.find(step => step.name === 'Scale RC deployments to zero');
  assert.ok(scale);
  assert.equal(scale.if, undefined);
  assert.match(scale.run, /rc-cleanup-ownership\.cjs/);
  assert.doesNotMatch(scale.run, /statefulset\//);
  assert.match(scale.run, /scale deployment\/xpod-rc-inngest --replicas=0/);
  assert.match(scale.run, /delete secret "\$XPOD_RC_SEED_SECRET_NAME" --ignore-not-found/);
  assert.match(scale.run, /scale deployment\/xpod-rc --replicas=0/);
  assert.match(scale.run, /node scripts\/check-rc-deployment-boundary\.cjs/);
  assert.match(scale.run, /if \[ "\$ownership_status" -eq 0 \]; then/);
  assert.ok(scale.run.indexOf('if [ "$ownership_status" -eq 0 ]; then')
    < scale.run.indexOf('scale deployment/xpod-rc --replicas=0'));
  assert.doesNotMatch(scale.run, /deployment\/xpod-cloud|namespace\/|delete deployment|delete statefulset|rollout/);
});

test('a failed acceptance retains its own RC for diagnosis and the next deployment releases it', () => {
  const { jobs } = read('candidate.yml');
  const cleanup = jobs.cleanup_rc;
  assert.equal(cleanup.env.RETAIN_FOR_DIAGNOSIS,
    "${{ needs.finalize_acceptance.result != 'success' || needs.accept_desktop_rc.result != 'success' }}");
  const scale = cleanup.steps.find(step => step.name === 'Scale RC deployments to zero').run;
  // Retaining is still gated by ownership, and re-run attempts resolve their run's seed.
  assert.match(scale, /rc-cleanup-ownership\.cjs run-seed "\$observation" "\$SEALOS_NAMESPACE" "\$GITHUB_RUN_ID"/);
  const retain = scale.indexOf('if [ "$ownership_status" -eq 0 ] && [ "$RETAIN_FOR_DIAGNOSIS" = true ]; then');
  const teardown = scale.indexOf('scale deployment/xpod-rc --replicas=0');
  assert.ok(retain >= 0 && retain < teardown);
  assert.match(scale.slice(retain, teardown), /retained-for-diagnosis=\$XPOD_RC_SEED_SECRET_NAME/);
  assert.doesNotMatch(scale.slice(retain, teardown), /delete secret|--replicas=0/);
  // The next candidate releases only a retained RC, before proving quiescence.
  // It is its own step: the quiescence gate itself never scales the app.
  const steps = jobs.deploy_and_accept.steps;
  const release = steps.findIndex(step => step.name === 'Release an RC retained by a failed candidate');
  const gate = steps.findIndex(step => step.run?.includes('rc-bootstrap-ownership.cjs quiescent'));
  assert.ok(release >= 0 && release < gate);
  assert.doesNotMatch(steps[gate].run, /rc-cleanup-ownership\.cjs retained/);
  assert.match(steps[release].run, /rc-cleanup-ownership\.cjs retained "\$retained_json"/);
  assert.match(steps[release].run, /delete secret "\$retained_seed"/);
  assert.match(steps[release].run, /wait --for=delete pod -l app=xpod-rc/);
});

test('staging candidates retain a fixed workflow RC lock through desktop and cleanup', () => {
  const workflow = read('candidate.yml');
  assert.deepEqual(workflow.on.push.branches, ['staging']);
  assert.equal(workflow.concurrency['cancel-in-progress'], false);
  assert.notEqual(workflow.concurrency.group, workflow.jobs.deploy_and_accept.concurrency.group);
  assert.notEqual(workflow.concurrency.group, workflow.jobs.cleanup_rc.concurrency.group);
  assert.equal(workflow.concurrency.group, 'xpod-rc-candidate');
});

test('PR CI runs all Node release and tooling suites and every unit shard under the required test check', () => {
  const { jobs } = read('ci.yml');
  assert.ok(jobs.checks.steps.some(step => step.run === 'node --test tests/scripts/*.node-test.cjs tests/scripts/*.node-test.mjs'));
  assert.ok(jobs.unit.steps.some(step => step.run === 'bash scripts/ci-unit-tests.sh main ${{ matrix.shard }}/3'));
  assert.deepEqual(jobs.unit.strategy.matrix.shard, [1, 2, 3]);
  assert.deepEqual(jobs.test.needs, ['checks', 'unit']);
});

// ---- S5: the RC desktop installs this source's own API from a loopback registry ----
const stepIndex = (steps, predicate) => steps.findIndex(predicate);

test('candidate builds its API with the module-release steps and serves it to both desktop launches', () => {
  const { jobs } = read('candidate.yml');
  const api = jobs.build_api_rc;
  const commands = api.steps.map(step => step.run ?? '').join('\n');
  assert.ok(commands.includes('scripts/api-module-producer.py --target linux-x64'));
  const check = commands.indexOf('check-package.ts "$staged" --module api --target linux-x64');
  const form = commands.indexOf('dependency-form.ts "$staged" dist/rc-modules/api.tgz --directory packages/xpod-api');
  assert.ok(check >= 0 && form > check, 'the package check reads the full product before the dependency form');
  assert.doesNotMatch(commands, /--publishable/);
  const upload = api.steps.find(step => step.uses === 'actions/upload-artifact@v4' && step.with?.path === 'dist/rc-modules/');
  assert.equal(upload.with.name, 'rc-modules-${{ github.sha }}-${{ github.run_id }}');
  for (const [job, launch] of [['build_desktop_rc', s => s.run?.includes('packaged-update-acceptance.mjs')],
    ['accept_desktop_rc', s => s.run?.includes('accept-packaged-desktop-permissions.ts')]]) {
    assert.ok(jobs[job].needs.includes('build_api_rc'), `${job} needs the RC API`);
    const steps = jobs[job].steps;
    const registry = stepIndex(steps, s => s.uses === './.github/actions/rc-module-registry');
    assert.ok(registry >= 0 && registry < stepIndex(steps, launch), `${job} serves the API before launching the desktop`);
    assert.equal(steps[registry].with.artifact, upload.with.name);
  }
  for (const file of ['candidate.yml', 'release-desktop.yml', 'ci.yml']) {
    assert.doesNotMatch(JSON.stringify(read(file)), /prepareApiCapability|XPOD_API_CAPABILITY_ROOT/);
  }
});

test('stable desktop ships only once its pinned API version is on npm', () => {
  const steps = read('release-desktop.yml').jobs.build_desktop_macos.steps;
  const guard = steps.find(s => s.name === 'Require the pinned API version on npm');
  assert.match(guard.run, /npm view "@undefineds\.co\/xpod-api@\$version" version/);
  assert.ok(steps.indexOf(guard) < stepIndex(steps, s => s.run?.includes('accept-packaged-desktop-permissions.ts')));
});

test('diagnostic cold-builds a fresh app using the current runtime', () => {
  const { jobs } = read('ci.yml');
  const job = jobs['desktop-launch-diagnostic'];
  const steps = job.steps;
  // Manual-only, single operation, macOS 15, original 120-minute OUTER budget.
  assert.equal(job.if, "${{ github.event_name == 'workflow_dispatch' && inputs.operation == 'desktop-launch-diagnostic' }}");
  assert.equal(job['runs-on'], 'macos-15');
  assert.equal(job['timeout-minutes'], 120);
  assert.equal(job.environment, undefined);
  assert.equal(job.permissions.contents, 'read');
  assert.equal(job.permissions.actions, 'read');
  // Fresh diagnostic bits are built from the diagnostic branch source.
  assert.equal(job.env.DIAGNOSTIC_CANDIDATE, '0.4.31-rc.415');
  assert.equal(job.env.XPOD_QLEVER_LOCAL_RUNTIME_ARTIFACT, undefined);
  assert.ok(!steps.some(step => step.run?.includes('extract-qlever-artifact.py')));
  // The rejected original App identity is PROVENANCE ONLY, never accepted.
  assert.match(String(job.env.ORIGINAL_RC415_APP_SHA_PROVENANCE), /^sha256:af38dab0/);
  // Same canonical cold-build order as the release path.
  const packages = stepIndex(steps, s => s.run?.includes('bun run build:packages'));
  const restore = stepIndex(steps, s => s.run?.includes('restore-root-dependencies.ts'));
  const stamp = stepIndex(steps, s => s.run?.includes('applyRootVersion'));
  const compile = stepIndex(steps, s => s.name === 'Compile root package outputs consumed by the packed tarball');
  const desktop = stepIndex(steps, s => s.name === 'Build desktop with the current runtime');
  const launch = stepIndex(steps, s => s.run?.includes('desktop-launch-diagnostic.ts'));
  for (const [name, at] of [['packages', packages], ['restore', restore],
    ['stamp', stamp], ['compile', compile], ['desktop', desktop], ['launch', launch]]) {
    assert.ok(at >= 0, `${name} step must exist`);
  }
  assert.ok(packages < restore && restore < stamp && stamp < compile && compile < desktop && desktop < launch,
    'cold build order must be packages -> restore -> stamp -> compile -> desktop -> launch');
  // Launch is bounded by the helper's unchanged 60s deadline, not this budget.
  assert.ok(!String(steps[launch].run).includes('60000') && !String(steps[launch].run).includes('--timeout'));
  // Fresh archives AND the safe enum record are retained; still unqualified.
  const upload = steps.find(s => s.uses === 'actions/upload-artifact@v4' && /desktop-launch-diagnostic/.test(String(s.with?.name)));
  assert.ok(upload);
  const uploaded = String(upload.with.path);
  assert.ok(uploaded.includes('*-mac.zip'));
  assert.ok(uploaded.includes('diagnostic-safe.json'));
  assert.ok(uploaded.includes('diagnostic-not-qualification.txt'));
  // No publish, no release uploader, no deployment of the diagnostic bytes.
  assert.ok(!steps.some(s => /upload-release-asset|gh release|npm publish|candidate-service.*publish/i.test(String(s.run ?? ''))));
});

test('desktop builds require bundled Bun and CLI and reject a QLever payload', () => {
  const rc = read('candidate.yml').jobs.build_desktop_rc;
  const stable = read('release-desktop.yml').jobs.build_desktop_macos;
  assert.equal(rc.environment, 'rc');
  assert.ok(!rc.needs.includes('build_qlever_macos_runtime'));
  for (const job of [rc, stable]) {
    assert.equal(job.permissions.actions, 'read');
    assert.equal(job.permissions.contents, 'read');
    assert.equal(job.env.XPOD_QLEVER_LOCAL_RUNTIME_ARTIFACT, undefined);
    assert.ok(!job.steps.some(step => step.run?.includes('retain-qlever-materials.py')));
    const verification = job.steps.find(step => /Verify .*version and native runtime payload/.test(step.name ?? ''));
    assert.match(verification.run, /test -x "\$runtime\/bin\/bun"/);
    assert.match(verification.run, /test -s "\$runtime\/node_modules\/@undefineds\.co\/xpod-cli\/dist\/xpod\.mjs"/);
    assert.match(verification.run, /test ! -e "\$runtime\/qlever"/);
  }
});

test('stable builds workspace dependencies before packaging', () => {
  const job = read('release-desktop.yml').jobs.build_desktop_macos;
  // Same workspace-package prerequisite as the RC desktop job, before the build.
  const packages = stepIndex(job.steps, s => s.run?.includes('bun run build:packages'));
  const build = stepIndex(job.steps, s => s.run?.includes('bun run dist'));
  assert.ok(packages >= 0 && build >= 0);
  assert.ok(packages < build, 'workspace packages must be built before the desktop build');
});
