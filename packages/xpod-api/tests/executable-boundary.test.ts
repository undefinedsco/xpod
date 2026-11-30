import {test} from 'node:test';
import assert from 'node:assert/strict';
import {cpSync,existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {stagePhysicalService} from '../../../scripts/lib/physical-module-stage';
import {materializePhysicalBins} from '../../../scripts/lib/physical-module-bins';
const {analyzeExecutableBoundary,assertNoExecutableInputs,assertNoExecutableMaterial,POLICY}=createRequire(import.meta.url)('../../../scripts/lib/executable-boundary.cjs');
const esbuild=createRequire(import.meta.url)('esbuild') as {build(options:Record<string,unknown>):Promise<{metafile:{inputs:Record<string,unknown>}}>;transform(source:string,options:Record<string,unknown>):Promise<{code:string}>};

import {apiTestRepoRoot} from './repo-root';
const repo=apiTestRepoRoot;
const base=path.join(repo,'.test-data/api-executable-boundary');
mkdirSync(base,{recursive:true});
function fixture(name:string){
 const root=mkdtempSync(path.join(base,name+'-'));
 const put=(file:string,text:string)=>{const target=path.join(root,file);mkdirSync(path.dirname(target),{recursive:true});writeFileSync(target,text);};
 return {root,put,close(){rmSync(root,{recursive:true,force:true});}};
}

test('a declared library keeps its API and loses only the executables no library path reaches',()=>{
 const f=fixture('library');
 try{
  // Formatting is deliberately not canonical: unrelated manifest bytes must survive.
  f.put('package.json','{\n\t"name": "toolset",\n\t"version": "1.2.3",\n\t"main": "./lib.js",\n\t"bin": {\n\t\t"toolset": "./cli.js",\n\t\t"toolset-config": "./bin/config.js"\n\t},\n\t"dependencies": {"kept": "1.0.0"}\n}\n');
  f.put('lib.js',"module.exports=require('./shared');\n");
  f.put('shared.js','module.exports=1;\n');
  f.put('cli.js',"#!/usr/bin/env node\nrequire('./cli-only');\n");
  f.put('cli-only.js',"require('./cli-only-map');\n");
  f.put('cli-only-map.js','module.exports=2;\n');
  f.put('cli-only.d.ts','declare const value: number;\nexport default value;\n');
  f.put('bin/config.js',"#!/usr/bin/env node\nrequire('./config-runtime');\n");
  f.put('bin/config-runtime.js','module.exports=3;\n');
  f.put('LICENSE','original terms\n');
  const analysis=analyzeExecutableBoundary(f.root);
  assert.equal(analysis.policy,POLICY);
  assert.deepEqual(analysis.libraryEntries,['lib.js']);
  assert.deepEqual(analysis.excluded.map((row:{path:string})=>row.path),['bin/config-runtime.js','bin/config.js','cli-only-map.js','cli-only.d.ts','cli-only.js','cli.js'].sort());
  assert.deepEqual(analysis.removedBins,{toolset:'cli.js','toolset-config':'bin/config.js'});
  assert.deepEqual(analysis.retainedBins,{});
  // The rewrite removes exactly the two declarations and leaves every other byte.
  assert.equal(analysis.manifest.transformation,'bin-declarations-for-removed-executables');
  const staged=analysis.manifestBytes.toString('utf8');
  assert.equal(staged,readFileSync(path.join(f.root,'package.json'),'utf8')
   .replace('\t"bin": {\n\t\t"toolset": "./cli.js",\n\t\t"toolset-config": "./bin/config.js"\n\t},\n',''));
  assert.deepEqual(JSON.parse(staged).dependencies,{kept:'1.0.0'});
  assert.equal(analysis.manifest.original.sha256.length,64);
 }finally{f.close();}
});

test('a launch string naming a declared command is evidence, not a module load',()=>{
 const f=fixture('literal');
 try{
  // Public RpcClient-shaped surface: it launches '../../dist/cli.js' when the
  // caller passes no cliPath. That default is a process argument, not an import,
  // so the command and its exclusive setup module must still leave the payload.
  f.put('package.json',JSON.stringify({name:'rpc',version:'1.0.0',main:'dist/index.js',bin:{rpc:'dist/cli.js'}},null,2)+'\n');
  f.put('dist/index.js',"class RpcClient{spawn(){return 'dist/cli.js';}}\nmodule.exports={RpcClient};\n");
  f.put('dist/cli.js',"#!/usr/bin/env node\nrequire('./cli/setup');\n");
  f.put('dist/cli/setup.js','module.exports=4;\n');
  f.put('dist/unused-cli.js',"#!/usr/bin/env node\nmodule.exports=5;\n");
  const analysis=analyzeExecutableBoundary(f.root);
  assert.deepEqual(analysis.excluded.map((row:{path:string})=>row.path),['dist/cli.js','dist/cli/setup.js','dist/unused-cli.js']);
  assert.deepEqual(analysis.removedBins,{rpc:'dist/cli.js'});
  assert.equal(analysis.retained.some((row:{path:string})=>row.path==='dist/cli.js'||row.path==='dist/cli/setup.js'),false);
  assert.deepEqual(analysis.ignoredReferences,[{path:'dist/cli.js',referencedBy:'dist/index.js',kind:'executable-entry'}]);
  // The declaration really went away: an absent launcher must not be advertised.
  assert.equal(JSON.parse(analysis.manifestBytes.toString('utf8')).bin,undefined);
  assert.equal(analysis.manifest.transformation,'bin-declarations-for-removed-executables');
 }finally{f.close();}
});

test('a sibling literal never promotes the package command it happens to share a basename with',()=>{
 const f=fixture('sibling');
 try{
  // Pi's real shape: an MCP lazy loader imports its own sibling `./cli.js`, while
  // the package command is `dist/cli.js` and the SDK default names that command.
  f.put('package.json',JSON.stringify({name:'sibling',version:'1.0.0',main:'dist/index.js',bin:{sibling:'dist/cli.js'}},null,2)+'\n');
  f.put('dist/index.js',"export {loadMcpCommand} from './extensions/mcp/cli.lazy.js';\nexport const defaultCommand='dist/cli.js';\n");
  f.put('dist/extensions/mcp/cli.lazy.js','export const loadMcpCommand=()=>import("./cli.js");\n');
  f.put('dist/extensions/mcp/cli.js','export const runMcp=()=>1;\n');
  f.put('dist/cli.js',"#!/usr/bin/env node\nimport './cli/setup.js';\n");
  f.put('dist/cli/setup.js','export const setupCli=()=>1;\n');
  const analysis=analyzeExecutableBoundary(f.root);
  assert.deepEqual(analysis.excluded.map((row:{path:string})=>row.path),['dist/cli.js','dist/cli/setup.js']);
  // The sibling is real library material, and only the command is recorded.
  assert.ok(analysis.retained.some((row:{path:string;reason:string})=>row.path==='dist/extensions/mcp/cli.js'&&row.reason==='library-entry-closure'));
  assert.deepEqual(analysis.ignoredReferences,[{path:'dist/cli.js',referencedBy:'dist/index.js',kind:'executable-entry'}]);
 }finally{f.close();}
});

test('a retained literal still keeps a non-entry helper the executable closure reaches',()=>{
 const f=fixture('helper');
 try{
  // A literal does protect helper material: `worker.js` is a real module the
  // library names even though only the command imports it statically.
  f.put('package.json',JSON.stringify({name:'helper',version:'1.0.0',main:'index.js',bin:{helper:'cli.js'}},null,2)+'\n');
  f.put('index.js',"exports.workerPath='worker.js';\n");
  f.put('cli.js',"#!/usr/bin/env node\nrequire('./worker');\nrequire('./cli-only');\n");
  f.put('worker.js','module.exports=6;\n');
  f.put('cli-only.js','module.exports=7;\n');
  const analysis=analyzeExecutableBoundary(f.root);
  assert.deepEqual(analysis.excluded.map((row:{path:string})=>row.path),['cli-only.js','cli.js']);
  assert.ok(analysis.retained.some((row:{path:string;reason:string})=>row.path==='worker.js'&&row.reason==='referenced-by:index.js'));
  assert.deepEqual(analysis.removedBins,{helper:'cli.js'});
  assert.deepEqual(analysis.ignoredReferences,[]);
 }finally{f.close();}
});

test('a declaration file is type material even when a build copy kept its shebang',()=>{
 const f=fixture('declaration');
 try{
  f.put('package.json',JSON.stringify({name:'declared',version:'1.0.0',main:'dist/index.js',bin:{declared:'dist/cli.js'}},null,2)+'\n');
  f.put('dist/index.js','export const value=1;\n');
  f.put('dist/cli.js',"#!/usr/bin/env node\nimport './setup.js';\n");
  f.put('dist/setup.js','export const setup=1;\n');
  // The published declaration mirrors the launcher's first bytes.
  f.put('dist/cli.d.ts','#!/usr/bin/env node\nexport {};\n');
  const analysis=analyzeExecutableBoundary(f.root);
  assert.deepEqual(analysis.executableEntries,['dist/cli.js']);
  assert.deepEqual(analysis.excluded.map((row:{path:string})=>row.path),['dist/cli.d.ts','dist/cli.js','dist/setup.js']);
  // The declaration went away as the launcher's companion, not as an entry.
  const declaration=analysis.excluded.find((row:{path:string})=>row.path==='dist/cli.d.ts');
  assert.deepEqual(declaration.entrypoints,[]);
 }finally{f.close();}
});

test('command-only packages and packages without a bin are never touched',()=>{
 const f=fixture('command-only');
 try{
  for(const [name,manifest,files] of [
   ['native-cli',{name:'native-cli',version:'1.0.0',bin:{native:'bin/native'}},{'bin/native':'#!/bin/sh\nexit 0\n'}],
   ['helper',{name:'helper',version:'1.0.0',main:'index.js'},{'index.js':'module.exports=6;\n'}],
  ] as const){
   f.put('node_modules/'+name+'/package.json',JSON.stringify(manifest,null,2)+'\n');
   for(const [file,text] of Object.entries(files))f.put('node_modules/'+name+'/'+file,text);
  }
  const native=analyzeExecutableBoundary(path.join(f.root,'node_modules/native-cli'));
  assert.equal(native.commandOnly,true);
  assert.deepEqual(native.excluded,[]);
  assert.deepEqual(native.removedBins,{});
  assert.equal(native.manifest,undefined);
  const helper=analyzeExecutableBoundary(path.join(f.root,'node_modules/helper'));
  assert.equal(helper.commandBearing,false);
  assert.deepEqual(helper.excluded,[]);
  assert.equal(helper.manifest,undefined);
 }finally{f.close();}
});

test('the physical stage omits command material, keeps exact inventory, and materializes no removed bin',()=>{
 const f=fixture('stage');
 try{
  f.put('package.json',JSON.stringify({name:'fixture',version:'1.0.0',engines:{bun:'>=1.4.2'}},null,2)+'\n');
  f.put('LICENSE','fixture\n');
  f.put('src/api/main.ts',"import toolset from 'toolset';console.log(toolset);\n");
  // Red control: the untouched installed tree really contains command material.
  const installed={
   toolset:{'package.json':JSON.stringify({name:'toolset',version:'1.0.0',main:'index.js',bin:{toolset:'cli.js'},dependencies:{helper:'1.0.0'}},null,2)+'\n','index.js':'module.exports=1;\n','cli.js':"#!/usr/bin/env node\nrequire('./cli-inner');\n",'cli-inner.js':'module.exports=2;\n'},
   helper:{'package.json':JSON.stringify({name:'helper',version:'1.0.0',bin:{helper:'run.js'}},null,2)+'\n','run.js':"#!/usr/bin/env node\nconsole.log('helper');\n"},
  };
  for(const [name,files] of Object.entries(installed))for(const [file,text] of Object.entries(files))f.put('node_modules/'+name+'/'+file,text);
  assert.equal(existsSync(path.join(f.root,'node_modules/toolset/cli.js')),true);
  // Red control: staging without the boundary materializes the upstream command.
  const untouched=mkdtempSync(path.join(base,'untouched-'));
  cpSync(path.join(f.root,'node_modules'),path.join(untouched,'node_modules'),{recursive:true});
  materializePhysicalBins(untouched,['toolset','helper']);
  assert.equal(existsSync(path.join(untouched,'node_modules/.bin/toolset.cjs')),true);
  assert.equal(existsSync(path.join(untouched,'node_modules/.bin/helper.cjs')),true);
  const output=path.join(f.root,'stage');
  stagePhysicalService(f.root,output,['src/api/main.ts','node_modules/toolset/index.js','node_modules/helper/run.js'],{entry:'src/api/main.ts',moduleId:'api',runtimePackages:['toolset'],validateInputs:()=>{}});
  // Green: the product has no upstream command, no command-only closure, and no dangling bin.
  assert.equal(existsSync(path.join(output,'node_modules/toolset/cli.js')),false);
  assert.equal(existsSync(path.join(output,'node_modules/toolset/cli-inner.js')),false);
  assert.equal(existsSync(path.join(output,'node_modules/toolset/index.js')),true);
  assert.equal(existsSync(path.join(output,'node_modules/helper/run.js')),true);
  assert.equal(JSON.parse(readFileSync(path.join(output,'node_modules/toolset/package.json'),'utf8')).bin,undefined);
  const toolset=JSON.parse(readFileSync(path.join(output,'node_modules/helper/package.json'),'utf8'));
  assert.deepEqual(toolset.bin,{helper:'run.js'});
  const boundary=JSON.parse(readFileSync(path.join(output,'provenance/executable-boundary.json'),'utf8'));
  assert.equal(boundary.policy,POLICY);
  assert.deepEqual(boundary.packages.map((row:{name:string})=>row.name),['toolset']);
  assert.deepEqual(boundary.packages[0].removedBins,{toolset:'cli.js'});
  assert.deepEqual(boundary.packages[0].excluded.map((row:{path:string})=>row.path),['cli-inner.js','cli.js']);
  assert.equal(boundary.summary.excludedFiles,2);
  assert.equal(boundary.packages[0].manifest.transformation,'bin-declarations-for-removed-executables');
  // The package provenance inventory is the actual staged tree, never the input tree.
  const provenance=readdirSync(path.join(output,'provenance/packages')).map(name=>JSON.parse(readFileSync(path.join(output,'provenance/packages',name),'utf8'))).find(row=>row.name==='toolset');
  assert.deepEqual(provenance.files.map((row:{path:string})=>row.path).sort(),['LICENSE','index.js','package.json'].sort().filter(name=>existsSync(path.join(output,'node_modules/toolset',name))));
  for(const row of provenance.files)assert.equal(readFileSync(path.join(output,'node_modules/toolset',row.path)).length,row.bytes);
  materializePhysicalBins(output,['toolset','helper']);
  assert.equal(existsSync(path.join(output,'node_modules/.bin/toolset.cjs')),false);
  assert.equal(existsSync(path.join(output,'node_modules/.bin/helper.cjs')),true);
  const bins=JSON.parse(readFileSync(path.join(output,'provenance/bins.json'),'utf8'));
  assert.deepEqual(bins.records.map((row:{name:string})=>row.name),['helper']);
  // The command-only package really still runs.
  for(const runtime of ['node','bun']){
   const result=spawnSync(runtime,[path.join(output,'node_modules/.bin/helper.cjs')],{encoding:'utf8',timeout:10000,env:{PATH:process.env.PATH,NODE_PATH:''}});
   assert.equal(result.status,0,result.stderr);
   assert.equal(result.stdout.trim(),'helper');
  }
 }finally{f.close();}
});

test('the runtime SDK stage refuses executable material and executable bundle inputs',()=>{
 const f=fixture('runtime-stage');
 try{
  f.put('package.json',JSON.stringify({name:'sdk',version:'1.0.0',type:'module',main:'dist/index.js',bin:{sdk:'dist/cli.js'}},null,2)+'\n');
  f.put('dist/index.js','export const VALUE=1;\n');
  f.put('dist/cli.js',"#!/usr/bin/env node\nimport './cli-runtime.js';\n");
  f.put('dist/cli-runtime.js','export const cli=1;\n');
  const analysis=analyzeExecutableBoundary(f.root);
  assert.deepEqual(analysis.excluded.map((row:{path:string})=>row.path),['dist/cli-runtime.js','dist/cli.js']);
  // Simulate an esbuild metafile that pulled the command in: the build must fail.
  assert.throws(()=>assertNoExecutableInputs(analysis,{inputs:{[path.join(f.root,'dist/cli.js')]:{}}},'sdk'),/executable-only input/u);
  assert.doesNotThrow(()=>assertNoExecutableInputs(analysis,{inputs:{[path.join(f.root,'dist/index.js')]:{}}},'sdk'));
  // Real esbuild reports inputs relative to its own cwd, which is usually the
  // workspace and not the package root, so the installed tail must be recognized.
  assert.throws(()=>assertNoExecutableInputs(analysis,{inputs:{['node_modules/sdk/dist/cli.js']:{}}},'sdk'),/bundles executable-only input dist\/cli\.js/u);
  assert.doesNotThrow(()=>assertNoExecutableInputs(analysis,{inputs:{['node_modules/sdk/dist/index.js']:{}}},'sdk'));
  // A staged SDK that still carries the command (or its bin) is refused.
  const staged=mkdtempSync(path.join(base,'staged-'));
  for(const file of ['package.json','dist/index.js','dist/cli.js','dist/cli-runtime.js']){mkdirSync(path.dirname(path.join(staged,file)),{recursive:true});cpSync(path.join(f.root,file),path.join(staged,file));}
  assert.throws(()=>assertNoExecutableMaterial(staged,'sdk'),/Executable/u);
  const clean=mkdtempSync(path.join(base,'clean-'));
  for(const file of ['package.json','dist/index.js','dist/cli.js','dist/cli-runtime.js']){mkdirSync(path.dirname(path.join(clean,file)),{recursive:true});cpSync(path.join(f.root,file),path.join(clean,file));}
  rmSync(path.join(clean,'dist/cli.js'));rmSync(path.join(clean,'dist/cli-runtime.js'));
  writeFileSync(path.join(clean,'dist/index.js'),'export const VALUE=1;\n');
  assert.throws(()=>assertNoExecutableMaterial(clean,'sdk'),/Executable manifest staged/u);
  writeFileSync(path.join(clean,'package.json'),JSON.stringify({name:'sdk',version:'1.0.0',type:'module',main:'dist/index.js'})+'\n');
  mkdirSync(path.join(clean,'node_modules/.bin'),{recursive:true});
  assert.throws(()=>assertNoExecutableMaterial(clean,'sdk'),/Executable material staged for sdk/u);
 }finally{f.close();}
});

test('a real esbuild metafile that reaches a command entrypoint fails the bundle gate',async()=>{
 const f=fixture('esbuild-gate');
 try{
  f.put('package.json',JSON.stringify({name:'sdk',version:'1.0.0',type:'module',main:'dist/index.js',bin:{sdk:'dist/cli.js'}},null,2)+'\n');
  f.put('dist/index.js',"export {run} from './library.js';\n");
  f.put('dist/library.js','export const run=()=>1;\n');
  f.put('dist/cli.js',"#!/usr/bin/env node\nimport {run} from './library.js';\nrun();\n");
  const analysis=analyzeExecutableBoundary(f.root);
  // Green: the declared library graph alone never touches the command.
  const clean=await esbuild.build({stdin:{contents:"export * from './dist/index.js';",resolveDir:f.root,sourcefile:'probe.js'},bundle:true,write:false,metafile:true,format:'esm',platform:'node',logLevel:'silent'});
  assert.doesNotThrow(()=>assertNoExecutableInputs(analysis,clean.metafile,'sdk'));
  // Red: importing the command entrypoint reports the executable-only input.
  const withCli=await esbuild.build({stdin:{contents:"import './dist/cli.js';",resolveDir:f.root,sourcefile:'probe.js'},bundle:true,write:false,metafile:true,format:'esm',platform:'node',logLevel:'silent'});
  assert.throws(()=>assertNoExecutableInputs(analysis,withCli.metafile,'sdk'),/bundles executable-only input dist\/cli\.js/u);
  assert.throws(()=>assertNoExecutableInputs(analysis,undefined as never,'sdk'),/metafile required/u);
 }finally{f.close();}
});

test('real Pi 1.7.0 keeps its library and dedicated RPC surface and loses every interactive command',()=>{
 const sdkRoot=path.join(repo,'node_modules/@earendil-works/pi-coding-agent');
 const aiRoot=path.join(repo,'node_modules/@earendil-works/pi-ai');
 const sdk=JSON.parse(readFileSync(path.join(sdkRoot,'package.json'),'utf8'));
 assert.equal(sdk.version,'1.7.0');
 // The dedicated RPC entry the public export declares, not an interactive path.
 assert.deepEqual(sdk.exports['./rpc-entry'],{import:'./dist/bundle/rpc-entry.js'});
 const coding=analyzeExecutableBoundary(sdkRoot),ai=analyzeExecutableBoundary(aiRoot);
 assert.deepEqual(coding.removedBins,{pi:'dist/bundle/cli.js'});
 assert.deepEqual(ai.removedBins,{'pi-ai':'dist/cli.js'});
 assert.deepEqual(coding.retainedBins,{});
 assert.deepEqual(ai.retainedBins,{});
 // Every interactive launcher and its CLI-exclusive companion is gone, whether
 // the package reaches it from a bin, a shebang, or the bun/bootstrap chain.
 const codingExcluded=new Set(coding.excluded.map((row:{path:string})=>row.path));
 for(const relative of ['dist/cli.js','dist/cli.js.map','dist/cli.d.ts','dist/cli.d.ts.map',
  'dist/cli/setup.js','dist/cli/setup.js.map','dist/cli/setup.d.ts','dist/cli/setup.d.ts.map',
  'dist/bundle/cli.js','dist/bundle/cli-runtime.js',
  'dist/bun/cli.js','dist/bun/runtime-setup.js','dist/bun/sandbox-env-setup.js','dist/bun/restore-sandbox-env.js']){
  assert.equal(codingExcluded.has(relative),true,relative);
 }
 // The non-bundle RPC launcher is not an export target; it is a second copy of
 // the CLI bootstrap, so it leaves with the commands it starts.
 assert.equal(codingExcluded.has('dist/rpc-entry.js'),true);
 const aiExcluded=new Set(ai.excluded.map((row:{path:string})=>row.path));
 for(const relative of ['dist/cli.js','dist/cli.js.map','dist/cli.d.ts','dist/cli.d.ts.map'])assert.equal(aiExcluded.has(relative),true,relative);
 // The declared `./rpc-entry` is the bundle, and it stays with its own closure.
 assert.equal(codingExcluded.has('dist/bundle/rpc-entry.js'),false);
 assert.ok(coding.libraryEntries.includes('dist/bundle/rpc-entry.js'));
 assert.ok(coding.libraryEntries.includes('dist/index.js'));
 for(const relative of ['dist/modes/rpc/rpc-client.js','dist/modes/rpc/jsonl.js','dist/modes/rpc/rpc-mode.js']){
  assert.equal(codingExcluded.has(relative),false,relative);
 }
 // The literal `dist/cli.js` in RpcClient (and the chunk that carries its
 // default) is recorded, never acted on.
 assert.equal(coding.ignoredReferences.length,2);
 for(const row of coding.ignoredReferences as Array<{path:string;referencedBy:string;kind:string}>){
  assert.equal(row.path,'dist/cli.js');
  assert.equal(row.kind,'executable-entry');
 }
 const ignoredBy=new Set((coding.ignoredReferences as Array<{referencedBy:string}>).map(row=>row.referencedBy));
 assert.equal(ignoredBy.has('dist/modes/rpc/rpc-client.js'),true);
 assert.equal([...ignoredBy].some(file=>file.startsWith('dist/bundle/chunks/chunk-')),true);
 assert.equal(coding.excluded.some((row:{path:string})=>row.path.startsWith('dist/bundle/chunks/')),false);
 assert.equal(coding.excluded.some((row:{path:string})=>row.path.includes('oauth')||row.path.includes('provider')),false);
 // Reproduce the product shape: only the excluded bytes are withheld.
 const work=mkdtempSync(path.join(base,'pi-shape-'));
 try{
  for(const [analysis,root] of [[coding,sdkRoot],[ai,aiRoot]] as const){
   const target=path.join(work,'node_modules',analysis.name);
   const excluded=new Set(analysis.excluded.map((row:{path:string})=>row.path));
   const walk=(directory:string,relative='')=>{for(const entry of readdirSync(directory,{withFileTypes:true})){const next=relative?relative+'/'+entry.name:entry.name;if(entry.isDirectory()){if(entry.name==='node_modules')continue;walk(path.join(directory,entry.name),next);}else if(entry.isFile()){if(excluded.has(next))continue;const to=path.join(target,next);mkdirSync(path.dirname(to),{recursive:true});cpSync(path.join(directory,entry.name),to);}}};
   walk(root);
   mkdirSync(target,{recursive:true});writeFileSync(path.join(target,'package.json'),analysis.manifestBytes);
  }
  const sdkStage=path.join(work,'node_modules/@earendil-works/pi-coding-agent');
  for(const relative of ['dist/cli.js','dist/bundle/cli.js','dist/bundle/cli-runtime.js','dist/cli/setup.js','dist/bun/cli.js','dist/rpc-entry.js']){
   assert.equal(existsSync(path.join(sdkStage,relative)),false,relative);
  }
  assert.equal(existsSync(path.join(work,'node_modules/@earendil-works/pi-ai/dist/cli.js')),false);
  writeFileSync(path.join(work,'probe.cjs'),`const path=require('node:path');const fs=require('node:fs');const {pathToFileURL}=require('node:url');
(async()=>{
 const sdkRoot=path.join(__dirname,'node_modules/@earendil-works/pi-coding-agent');
 const sdk=await import(pathToFileURL(path.join(sdkRoot,'dist/index.js')).href);
 const result={version:sdk.VERSION,factories:['createAgentSession','createCodingTools','createReadTool','createBashTool'].filter(name=>typeof sdk[name]==='function')};
 const cwd=path.join(__dirname,'session-work');fs.mkdirSync(cwd,{recursive:true});fs.writeFileSync(path.join(cwd,'fixture.txt'),'hello from staged sdk\\n');
 const read=await sdk.createReadTool(cwd).execute('call-1',{path:'fixture.txt'});
 result.read=JSON.stringify(read).includes('hello from staged sdk');
 const credentials={entries:new Map(),async read(id){return this.entries.get(id)},async list(){return[...this.entries].map(([providerId,credential])=>({providerId,type:credential.type}))},async modify(id,fn){const next=await fn(this.entries.get(id));if(next!==undefined)this.entries.set(id,next);return next},async delete(id){this.entries.delete(id)}};
 await credentials.modify('xpod',async()=>({type:'api_key',key:'fixture-only'}));
 const modelRuntime=await sdk.ModelRuntime.create({credentials,modelsPath:null,refreshOnCreate:false});
 modelRuntime.registerProvider('xpod',{baseUrl:'https://example.invalid/v1',api:'openai-completions',models:[{id:'fixture',name:'fixture',provider:'xpod',api:'openai-completions',baseUrl:'https://example.invalid/v1',input:['text'],reasoning:false,contextWindow:1024,maxTokens:128,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}]});
 const resourceLoader=new sdk.DefaultResourceLoader({cwd,agentDir:path.join(cwd,'agent'),noExtensions:true,noSkills:true,noPromptTemplates:true,noThemes:true});
 await resourceLoader.reload();
 const {session}=await sdk.createAgentSession({cwd,modelRuntime,resourceLoader,settingsManager:sdk.SettingsManager.inMemory(),sessionManager:sdk.SessionManager.inMemory(cwd),tools:[],customTools:[],model:modelRuntime.getModel('xpod','fixture')});
 result.session=Boolean(session.agent);session.dispose();
 const ai=await import(pathToFileURL(path.join(__dirname,'node_modules/@earendil-works/pi-ai/dist/index.js')).href);
 result.aiExports=Object.keys(ai).length>0;
 for(const [key,target] of [['cli','dist/cli.js'],['bundleCli','dist/bundle/cli.js']]){
  try{await import(pathToFileURL(path.join(sdkRoot,target)).href);result[key]='loaded';}catch(error){result[key]=error.code;}
 }
 result.setupPresent=fs.existsSync(path.join(sdkRoot,'dist/cli/setup.js'));
 // Supported boundary: the exported client, launched against the dedicated RPC
 // entry with an explicit path. No interactive launcher and no network.
 const rpcCwd=path.join(__dirname,'rpc-work');fs.mkdirSync(rpcCwd,{recursive:true});
 const client=new sdk.RpcClient({cliPath:path.join(sdkRoot,'dist/bundle/rpc-entry.js'),cwd:rpcCwd,env:{...process.env,HOME:rpcCwd,PI_OFFLINE:'1',PI_SKIP_VERSION_CHECK:'1'}});
 try{
  await client.start();
  const state=await client.getState();
  result.rpc={started:true,state:typeof state.sessionId==='string'&&typeof state.thinkingLevel==='string'};
 }finally{await client.stop();}
 console.log(JSON.stringify(result));
})().catch(error=>{console.error(error);process.exitCode=1;});`);
  const expected={version:'1.7.0',factories:['createAgentSession','createCodingTools','createReadTool','createBashTool'],read:true,session:true,aiExports:true,cli:'ERR_MODULE_NOT_FOUND',bundleCli:'ERR_MODULE_NOT_FOUND',setupPresent:false,rpc:{started:true,state:true}};
  for(const runtime of ['node','bun']){
   const result=spawnSync(runtime,[path.join(work,'probe.cjs')],{encoding:'utf8',timeout:90000,env:{PATH:process.env.PATH,NODE_PATH:''}});
   assert.equal(result.status,0,result.stderr);
   assert.deepEqual(JSON.parse(result.stdout.trim()),expected);
  }
 }finally{rmSync(work,{recursive:true,force:true});}
});
