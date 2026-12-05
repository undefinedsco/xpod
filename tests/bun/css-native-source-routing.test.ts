import {expect, test} from 'bun:test';
import {readFileSync} from 'node:fs';
import {execFileSync, spawnSync} from 'node:child_process';
import {cssNativeProducer, productTargets} from '../../scripts/module-product-targets';
import {MODULE_TARGETS} from '../../packages/xpod-cli/src/module-catalog';
const workflow = (name: string): any => JSON.parse(execFileSync('bun', ['-e',
  'console.log(JSON.stringify(Bun.YAML.parse(await Bun.stdin.text())))'], {
  input: readFileSync(new URL(`../../.github/workflows/${name}`, import.meta.url),'utf8'), encoding: 'utf8',
}));

test('all CSS source routes project canonical target and real host without upgrading availability', () => {
  const rows = MODULE_TARGETS.map(row => cssNativeProducer(`${row.platform}-${row.arch}`));
  expect(rows.map(row=>row.target)).toEqual(productTargets('css').map(row=>row.target));
  for (const row of rows) {
    expect(row.workflow).toBe('.github/workflows/css-native-source.yml');
    expect(row.runner).toBe(productTargets('css').find(target=>target.target===row.target)!.runner);
    expect(row.producerWorkflow).toBe(row.platform==='darwin'
      ? '.github/workflows/build-qlever-macos-runtime.yml' : '.github/workflows/publish-qlever-runtime-sdk.yml');
  }
  expect(productTargets('css').filter(row=>!row.nativeSourceAvailable)).toHaveLength(3);
  expect(()=>cssNativeProducer('darwin-../../x64')).toThrow();
});

test('same-source workflow dispatches one native family and preserves exact immutable artifact outputs', () => {
  const source=workflow('css-native-source.yml');
  expect(source.jobs.macos.uses).toBe('./.github/workflows/build-qlever-macos-runtime.yml');
  expect(source.jobs.macos.with.target).toBe('${{ needs.resolve.outputs.target }}');
  expect(source.jobs.linux.uses).toBe('./.github/workflows/publish-qlever-runtime-sdk.yml');
  expect(source.jobs.linux.with.sdk_profile).toBe('module-bookworm-gcc12');
  expect(source.jobs.linux.with.source_commit).toBe('${{ github.sha }}');
  expect(source.concurrency['cancel-in-progress']).toBe(false);
  const sdk=workflow('publish-qlever-runtime-sdk.yml');
  for(const field of ['name','id','digest']) {
    expect(sdk.on.workflow_call.outputs[`native_artifact_${field}`].value)
      .toBe(`\${{ jobs.module_runtime_materials.outputs.artifact_${field} }}`);
  }
  expect(sdk.jobs.module_runtime_materials.uses).toBe('./.github/workflows/build-qlever-linux-runtime.yml');
  expect(sdk.jobs.module_runtime_materials.with.module_sdk_image).toBe('${{ needs.readonly_publish.outputs.image || needs.publish.outputs.image }}');
  const linux=workflow('build-qlever-linux-runtime.yml');
  expect(linux.jobs.runtime.with.prior_sdk_image).toBe('${{ inputs.module_sdk_image }}');
  expect(linux.jobs.archive.needs).toEqual(['resolve','runtime']);
  expect(linux.jobs.archive.steps.find((step:any)=>step.name==='Produce native source and ABI original materials').env.RUNTIME_IMAGE)
    .toBe('${{ needs.runtime.outputs.image }}');
});

test('the archive producer checks exact SDK originals before any native job', () => {
  const linux=workflow('build-qlever-linux-runtime.yml');
  expect(linux.on.workflow_dispatch).toBeUndefined();
  expect(linux.jobs.runtime.needs).toEqual(['resolve', 'sdk_inputs']);
  const checked=linux.jobs.sdk_inputs.steps.find((step:any)=>step.name==='Validate SDK archive coordinates');
  expect(checked.run).toContain('--check-sdk-inputs-only');
  for(const input of ['sdk_artifact_id', 'sdk_artifact_digest', 'sdk_master_sha256', 'sdk_master_bytes']) {
    expect(linux.on.workflow_call.inputs[input].required).toBe(true);
  }

  const producer=new URL('../../qlever/scripts/produce-linux-runtime-archive.py',import.meta.url);
  const valid={GITHUB_RUN_ID:'123',GITHUB_RUN_ATTEMPT:'1',
    SDK_ORIGINAL_ARTIFACT_ID:'456',SDK_ORIGINAL_ARTIFACT_DIGEST:'b'.repeat(64),
    SDK_ORIGINAL_MASTER_SHA256:'c'.repeat(64),SDK_ORIGINAL_MASTER_BYTES:'1024'};
  const run=(overrides:Record<string,string>={}, image='ghcr.io/undefinedsco/xpod-qlever-runtime-sdk@sha256:'+'d'.repeat(64))=>
    spawnSync('python3',[decodeURIComponent(producer.pathname),'--check-sdk-inputs-only','--target','linux-arm64',
      '--sdk-image',image,'--source-sha','a'.repeat(40)],{encoding:'utf8',env:{PATH:process.env.PATH,...valid,...overrides}});
  expect(run().status).toBe(0);
  expect(run({SDK_ORIGINAL_ARTIFACT_ID:''}).stderr).toContain('Incomplete SDK original artifact tuple');
  expect(run({SDK_ORIGINAL_MASTER_BYTES:'0'}).stderr).toContain('Invalid SDK original artifact tuple');
  expect(run({GITHUB_RUN_ATTEMPT:'0'}).stderr).toContain('Official run coordinates required');
  expect(run({},'ghcr.io/undefinedsco/xpod-qlever-runtime-sdk:latest').stderr).toContain('Exact immutable GHCR image required');
});
