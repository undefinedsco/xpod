import { API_BUILD_INTEGRATION_TIMEOUT_MS, apiTestRepoRoot } from './repo-root';
import { writeApiPackFixture } from './pack-tool-fixture';
import { test } from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { buildApiBundleProducts, bundleFile } from '../scripts/bundle-products';
import { prepareApiBundleStage, attachApiSourcekit, verifyApiStageMaterials, apiSourceMaterialsRoot } from '../scripts/bundle-stage';
import { staticSourcePaths, apiStaticProductRoots, materializeApiStaticProducts, retainStaticBuildLogs } from '../scripts/static-material';
import { stagePhysicalService } from '../../../scripts/lib/physical-module-stage';
import { packPhysicalModule } from '../../../scripts/lib/physical-module-archive';
import { EMBEDDED_NOTICE_TEMPLATES } from '../../../scripts/lib/physical-module-notices';

test('normal API bundle stage and archive callbacks require strict receipts, static products and streamed originals', async () => {
  const parent=path.resolve('.test-data/api-normal-bundle-flow');fs.mkdirSync(parent,{recursive:true});
  const base=fs.realpathSync(fs.mkdtempSync(path.join(parent,'case-'))),root=base+'/input',build=root+'/packages/xpod-api/dist',stage=base+'/stage';
  const put=(file:string,body:string)=>{fs.mkdirSync(path.dirname(root+'/'+file),{recursive:true});fs.writeFileSync(root+'/'+file,body);};
  const sha=(value:Buffer|string)=>createHash('sha256').update(value).digest('hex');
  try{
    put('package.json',JSON.stringify({name:'fixture',version:'1.0.0',engines:{node:'>=22 <27'}}));put('bun.lock','fixture');put('LICENSE','fixture');put('.gitignore','packages/xpod-api/dist/\nnode_modules/\n');
    put('packages/xpod-api/package.json',JSON.stringify({name:'fixture-api',version:'1.0.0',dependencies:{},devDependencies:{}}));
    const granted = 'fixture-embedded-grant';
    const unresolved = 'fixture-license-pointer';
    put('ui/package.json',JSON.stringify({devDependencies:{[granted]:'1.0.0',[unresolved]:'1.0.0'}}));
    for (const name of [granted,unresolved]) {
      put('node_modules/'+name+'/package.json',JSON.stringify({name,version:'1.0.0',main:'index.js',license:'MIT'}));
      put('node_modules/'+name+'/index.js','module.exports = {};');
    }
    for (const template of Object.values(EMBEDDED_NOTICE_TEMPLATES)) {
      put(template, fs.readFileSync(path.join(apiTestRepoRoot,template),'utf8'));
    }
    const originalGrant=fs.readFileSync(path.join(root,EMBEDDED_NOTICE_TEMPLATES.MIT),'utf8').replace('Copyright (c) <year> <copyright holders>','Copyright (c) 2024 Fixture Authors');
    put('node_modules/'+granted+'/README.md','## License\n'+originalGrant);
    put('node_modules/'+unresolved+'/README.md','## License\nSee https://example.org/LICENSE');
    put('src/runtime/package-root.ts',"export function findPackageRoot(dir:string){return dir;}export const PACKAGE_ROOT=findPackageRoot(__dirname);");
    put('src/api/main.ts',"import '../runtime/package-root';import './runs/PiAgentRuntimeDriver';import {acquireModuleLibrary} from '../runtime/capability-library';console.log(acquireModuleLibrary);");
    put('src/runtime/capability-library.ts', "export {acquireModuleLibrary} from '@undefineds.co/xpod-cli/client';");
    put('packages/xpod-cli/src/module-library.ts', `
      import { createRequire } from 'node:module';
      export async function acquireModuleLibrary(id, store) {
        return store.withAdmittedModules([id], async ([module]) => {
          const exports = createRequire(module.entry)(module.entry);
          return exports;
        });
      }
    `);
    put('src/api/runs/PiAgentRuntimeDriver.ts',"import path from 'node:path';import {PACKAGE_ROOT} from '../../runtime/package-root';export class PiAgentRuntimeDriver {constructor(private options={workerPath:undefined}){}private resolveWorkerPath(){if(this.options.workerPath){return this.options.workerPath;}return path.join(__dirname,`PiAgentRuntimeWorker${path.extname(__filename)}`);}}");
    put('src/api/runs/PiAgentRuntimeWorker.ts',"import './PiAgentRuntimeDriver';import '../../runtime/package-root';async function main(){}if(require.main===module){main().catch(error=>{process.exitCode=1;});}");
    put('src/storage/ObservableResourceStore.ts',"import {PassthroughStore} from '@solid/community-server';export class ObservableResourceStore extends PassthroughStore{}");
    for(const file of ['packages/xpod-cli/src/module-catalog.ts','packages/xpod-cli/src/manifest.ts','packages/xpod-cli/src/source-materials.ts','scripts/lib/helper.ts','scripts/agentfs-native-ci/supervise.py','docs/testing/api-bundle-materials.md','docs/testing/physical-module-native-materials.md'])put(file,'fixture');
    for(const target of ['dashboard','settings'])put('static/'+target+'/index.html',target);
    const packTool = await writeApiPackFixture(root);
    for(const args of [['init','-q'],['add','.'],['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','fixture']])assert.equal(spawnSync('git',args,{cwd:root}).status,0);
    fs.mkdirSync(build,{recursive:true});
    await buildApiBundleProducts(root,build,[]);
    const rows=(files:string[])=>files.map(file=>{const bytes=fs.readFileSync(root+'/'+file);return {path:file,bytes:bytes.length,sha256:sha(bytes)};});
    const roots=apiStaticProductRoots(root,build);
    const builds=roots.map(binding=>{const bytes=Buffer.from('controlled static fixture '+binding.target);fs.writeFileSync(build+'/static-'+binding.target+'.raw.log',bytes);put(binding.sourceRoot+'/index.html','built '+binding.target);return {command:['bun','run','build:'+binding.target,'--outDir',path.join(root,binding.sourceRoot)],exitCode:0,rawSHA256:sha(bytes)};});
    const assets=roots.map(binding=>{const row=rows([binding.sourceRoot+'/index.html'])[0];return {path:binding.destinationRoot+'/index.html',sourcePath:row.path,bytes:row.bytes,sha256:row.sha256};});
    fs.writeFileSync(build+'/static-products.json',JSON.stringify({schemaVersion:2,sourceCommit:spawnSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).stdout.trim(),roots,builds,sources:rows(staticSourcePaths(root)),assets}));
    put('packages/xpod-api/.test-data/ignored-fixture','not source material');put('packages/xpod-api/.env.local','not a real secret');
    const plan=prepareApiBundleStage(root,build);
    stagePhysicalService(root,stage,plan.inputs,{entry:'src/api/main.ts',moduleId:'api',runtimePackages:plan.runtimePackages,runtimePackageImports:plan.runtimeImports,
      bundle:{files:plan.files,verify:()=>{prepareApiBundleStage(root,build);}},materializeResources:output=>materializeApiStaticProducts(root,build,output),validateInputs:()=>{}});
    assert(fs.existsSync(stage+'/dist/PiAgentRuntimeWorker.mjs'));
    assert(fs.existsSync(stage+'/provenance/main.dynamic-loads.map'));
    assert(plan.inputs.includes('packages/xpod-cli/src/module-library.ts'));
    assert(!plan.inputs.some(input => input.endsWith('/dist/client.cjs')));
    const staticRecord = stage + '/provenance/static-products.json';
    const staticBytes = JSON.stringify(plan.staticProducts, null, 2) + '\n';
    fs.writeFileSync(staticRecord, staticBytes);
    assert.throws(()=>verifyApiStageMaterials(root,build,stage),/ENOENT/);
    attachApiSourcekit(root,stage,plan);verifyApiStageMaterials(root,build,stage);
    const originalLog = build + '/static-dashboard.raw.log';
    const originalLogBytes = fs.readFileSync(originalLog);
    fs.appendFileSync(originalLog, 'drift');
    assert.throws(() => retainStaticBuildLogs(build, apiSourceMaterialsRoot(stage), plan.staticProducts), /log changed/);
    fs.writeFileSync(originalLog, originalLogBytes);
    retainStaticBuildLogs(build, apiSourceMaterialsRoot(stage), plan.staticProducts);
    assert.deepEqual(fs.readFileSync(apiSourceMaterialsRoot(stage)+'/static-builds/static-dashboard.raw.log'), originalLogBytes);
    fs.writeFileSync(staticRecord, JSON.stringify({...plan.staticProducts, builds: []}, null, 2) + '\n');
    assert.throws(() => verifyApiStageMaterials(root,build,stage), /static build receipt drift/);
    fs.writeFileSync(staticRecord, staticBytes);
    // The source kit sits beside the package; the runtime package keeps only its record.
    assert(!fs.existsSync(stage+'/provenance/sourcekits'));
    assert.equal(JSON.parse(fs.readFileSync(stage+'/provenance/api-source-materials.json','utf8')).kit.location,'source-materials');
    const materialsPath=stage+'/provenance/api-source-materials.json';
    const materialsBytes=fs.readFileSync(materialsPath,'utf8');
    const materials=JSON.parse(materialsBytes);
    const grantRow=materials.originalPackages.find((row:{name:string})=>row.name===granted);
    assert.equal(grantRow.namedTerms.length,0);
    assert.deepEqual(grantRow.embeddedTerms.map((row:{path:string;sha256:string})=>[row.path.split('/').at(-1),row.sha256]),
      [['README.md',sha('## License\n'+originalGrant)]]);
    assert.deepEqual(materials.missingOriginalTerms,[{name:unresolved,version:'1.0.0'}]);
    assert.throws(()=>verifyApiStageMaterials(root,build,stage,true),new RegExp('API original terms missing: '+unresolved+'@1\\.0\\.0$'));
    fs.writeFileSync(materialsPath,JSON.stringify({...materials,missingOriginalTerms:[]}));
    assert.throws(()=>verifyApiStageMaterials(root,build,stage,true),/API original terms inventory drift/);
    fs.writeFileSync(materialsPath,materialsBytes);
    const sourceIndex=JSON.parse(fs.readFileSync(apiSourceMaterialsRoot(stage)+'/sourcekits/source-kit.json','utf8'));assert(!sourceIndex.files.some((row:any)=>row.path.includes('/.test-data/')||row.path.endsWith('/.env.local')));
    for (const template of Object.values(EMBEDDED_NOTICE_TEMPLATES)) {
      assert(sourceIndex.files.some((row:{path:string;sha256:string})=>row.path==='canonical/'+template &&
        row.sha256===sha(fs.readFileSync(path.join(root,template)))));
    }
    fs.writeFileSync(stage+'/source/unapproved.tmp','not approved');assert.throws(()=>verifyApiStageMaterials(root,build,stage),/Unapproved/);fs.unlinkSync(stage+'/source/unapproved.tmp');
    const canonicalSource=stage+'/source/src/api/main.ts',canonicalSourceBytes=fs.readFileSync(canonicalSource);fs.appendFileSync(canonicalSource,'drift');assert.throws(()=>verifyApiStageMaterials(root,build,stage),/drifted staged API source/);fs.writeFileSync(canonicalSource,canonicalSourceBytes);
    fs.writeFileSync(stage+'/NOTICE','controlled original fixture');fs.mkdirSync(stage+'/provenance/terms');fs.writeFileSync(stage+'/provenance/terms/index.json',JSON.stringify({schemaVersion:1,status:'original-material-collection',legalClearance:false,entries:[]}));
    const publicationPath=stage+'/provenance/publication.json',publicationBytes=fs.readFileSync(publicationPath),publication=JSON.parse(publicationBytes.toString());publication.mode='release';fs.writeFileSync(publicationPath,JSON.stringify(publication));
    // A valid strict bundle must still stop at the independent native-material argument gate.
    verifyApiStageMaterials(root,build,stage);
    const nativeDenied=spawnSync('bun',[packTool,stage,base+'/native-denied.tgz'],{cwd:root,encoding:'utf8'});
    assert.equal(nativeDenied.status,1,nativeDenied.stderr);assert.match(nativeDenied.stderr,/requires explicit external native materials root/);assert.equal(fs.existsSync(base+'/native-denied.tgz'),false);assert.equal(fs.existsSync(stage+'/provenance/source-inventory.json'),false);
    fs.writeFileSync(publicationPath,publicationBytes);
    let finalCallback=0;
    packPhysicalModule(stage,base+'/fixture.tgz',{moduleId:'api',entry:'entry.mjs',verifyArchiveMaterials:()=>{finalCallback++;assert(JSON.parse(fs.readFileSync(stage+'/package.json','utf8')).xpodModule);verifyApiStageMaterials(root,build,stage);}});
    assert.equal(finalCallback,1);
    const receiptFile=build+'/bundle-products.json',receipt=JSON.parse(fs.readFileSync(receiptFile,'utf8')),originalReceipt=fs.readFileSync(receiptFile);
    const main = receipt.products[0];
    const runtime=build+'/'+main.implementation.path,original=fs.readFileSync(runtime);
    fs.appendFileSync(runtime,'\nawait import(process.argv[2]);\n');
    main.implementation=bundleFile(build,main.implementation.path);
    fs.writeFileSync(receiptFile,JSON.stringify(receipt));
    assert.throws(()=>prepareApiBundleStage(root,build),/Unqualified API dynamic/);
    fs.writeFileSync(runtime,original);
    fs.writeFileSync(receiptFile,originalReceipt);

    const mapPath = build + '/main.dynamic-loads.map';
    const originalMap = fs.readFileSync(mapPath);
    const map = JSON.parse(originalMap.toString());
    map.sources = map.sources.map((source: string) => source.replace(/module-library\.ts$/u, 'unverified.ts'));
    fs.writeFileSync(mapPath, JSON.stringify(map));
    assert.throws(() => prepareApiBundleStage(root, build), /API bundle material drift/);
    const remapped = JSON.parse(originalReceipt.toString());
    remapped.products[0].dynamicLoadMap = bundleFile(build, 'main.dynamic-loads.map');
    fs.writeFileSync(receiptFile, JSON.stringify(remapped));
    assert.throws(() => prepareApiBundleStage(root, build), /source map must bind exactly one call/);
    fs.writeFileSync(mapPath, originalMap);
    fs.writeFileSync(receiptFile, originalReceipt);
    fs.appendFileSync(stage+'/static/dashboard/index.html','drift');
    assert.throws(()=>packPhysicalModule(stage,base+'/rejected.tgz',{moduleId:'api',entry:'entry.mjs',verifyArchiveMaterials:()=>verifyApiStageMaterials(root,build,stage)}),/static asset drift/);assert.equal(fs.existsSync(base+'/rejected.tgz'),false);
  }finally{fs.rmSync(base,{recursive:true,force:true});}
}, API_BUILD_INTEGRATION_TIMEOUT_MS);
