import { vi, it, expect } from 'vitest';
import { mkdir, mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
const state=vi.hoisted(()=>({target:'',interleaved:false}));
vi.mock('node:fs',async importOriginal=>{
 const actual=await importOriginal<typeof import('node:fs')>();
 return {...actual,writeFileSync(file: any,...args: any[]){
  (actual.writeFileSync as any)(file,...args);
  if(state.target&&String(file).endsWith('/verified-auth.json')){
   const result=spawnSync(process.execPath,['-e','require("node:fs").writeFileSync(process.argv[1],"SYNTHETIC-REFRESH",{mode:0o600})',state.target],{env:{PATH:'/usr/bin:/bin',HOME:path.dirname(state.target),TMPDIR:path.dirname(state.target)},encoding:'utf8'});
   if(result.status!==0)throw new Error(result.stderr);state.interleaved=true;
  }
 }};
});
import { beginCodexLogin } from '../../../src/api/runs/CodexLoginTransaction';
it('preserves a real concurrent writer at atomic publication while the managed lock is held',async()=>{
 const root=path.resolve('.test-data/codex-login-publish-race');await mkdir(root,{recursive:true});const run=await mkdtemp(path.join(root,'r2-real-lock-interleave-'));const shared=path.join(run,'shared');await mkdir(shared,{mode:0o700});state.target=path.join(shared,'auth.json');
 const tx=await beginCodexLogin(run,shared);
 try{
  await expect(beginCodexLogin(run,shared)).rejects.toMatchObject({code:'PI_DURABLE_STORAGE_BUSY'});
  await mkdir(path.join(tx.home,'.codex'),{mode:0o700});await writeFile(path.join(tx.home,'.codex/auth.json'),'SYNTHETIC-CANDIDATE',{mode:0o600});
  expect(() => tx.commitVerified(new AbortController().signal)).toThrow();
  expect(state.interleaved).toBe(true);const final=await readFile(state.target,'utf8');expect(final).toBe('SYNTHETIC-REFRESH');

 }finally{state.target='';await tx.close();await rm(run,{recursive:true,force:true});}
});
