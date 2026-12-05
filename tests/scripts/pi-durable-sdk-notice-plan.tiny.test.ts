import {test,expect} from 'bun:test';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {registryLegalLockEntries} from '../../scripts/lib/independent-admission/legal-registry-originals';
import {planPiDurableSdkNotice} from '../../scripts/lib/independent-admission/pi-durable-sdk-notice-plan';

const root=path.resolve(import.meta.dir,'../..');
const CATALOG='packages/xpod-cli/licenses/javascript/index.json';
const LOCK='bun.lock';
const LICENSE='packages/xpod-cli/licenses/javascript/objects/0457f5bcec3b3b211605dfb5d1a49042fd638f3686a410fe099c24a25af13c48.txt';
const LICENSE_17='packages/xpod-cli/licenses/javascript/objects/4780a6e9d4b2213784027092b8f305d49059728495fab1ddb93f3c6fb8b283c7.txt';
// Retain the unchanged package rows from the Pi 1.6 checkout's bun.lock
// (7961e0d71c2bfb84215c91362bea1844fab0c22f) for its historical notice tests.
const locked16='tests/fixtures/independent-admission/pi-durable-sdk-1-6-lock.original.json';
const readActual=(name:string)=>readFileSync(path.join(root,name===LOCK?locked16:name));
const actual=(counts:string[]=[])=>({trackedPaths:[CATALOG,LOCK,LICENSE],readTracked(name:string){counts.push(name);return readActual(name);}});
const tampered=(mutate:(catalog:any)=>void,extra:string[]=[])=>{
  const catalog=JSON.parse(readActual(CATALOG).toString('utf8'));
  mutate(catalog);
  const bytes=Buffer.from(JSON.stringify(catalog));
  return {trackedPaths:[CATALOG,LOCK,LICENSE,...extra],readTracked:(name:string)=>name===CATALOG?bytes:readActual(name)};
};
const durable={name:'@earendil-works/pi-durable',version:'1.6.0',integrity:'sha512-nyPjInj/7ZjLEUCDMS7oNGRj1ynftOCVqXilWRBhIuT/xoRHrPy5yFNle/64hvs3F1rukMZ7Ar/4reA7auvUWQ=='};
const commit='faac585884ae2c013a6b1400f3e9e77f10b34bac';
const sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');

test('actual immutable catalog and source yield one exact fixed Earendil plan with no capability or authority',()=>{
  const reads:string[]=[],plan=planPiDurableSdkNotice(actual(reads),durable);
  expect(plan).toEqual({
    policy:{repository:'earendil-works/pi',commit,workflow:'.github/workflows/build-binaries.yml',
      ref:'refs/tags/v1.6.0',packageName:'@earendil-works/pi-durable',packageVersion:'1.6.0'},
    attestationUrl:'https://registry.npmjs.org/-/npm/v1/attestations/@earendil-works%2fpi-durable@1.6.0',
    licenseUrl:`https://raw.githubusercontent.com/earendil-works/pi/${commit}/LICENSE`,
    sourceArchiveUrl:`https://codeload.github.com/earendil-works/pi/tar.gz/${commit}`,
    packageDirectory:'packages/durable',
    manifestUrl:'https://registry.npmjs.org/@earendil-works/pi-durable/1.6.0',
    noticeSha256:sha(readActual(LICENSE)),noticeBytes:readActual(LICENSE).length,
  });
  expect(Object.keys(plan!).sort()).toEqual(['attestationUrl','licenseUrl','manifestUrl','noticeBytes','noticeSha256','packageDirectory','policy','sourceArchiveUrl']);
  expect(Object.isFrozen(plan)).toBe(true);expect(Object.isFrozen(plan!.policy)).toBe(true);
  // Only the immutable catalog, lock and the one retained LICENSE original are read.
  expect(reads.sort()).toEqual([CATALOG,LOCK,LICENSE].sort());
  // The catalog's exact lowercase %2f spelling is preserved, never re-encoded.
  expect(plan!.attestationUrl).not.toContain('%2F');
  // Every cataloged Earendil coordinate plans from the same real catalog.
  for(const [name,directory] of [['@earendil-works/chord','packages/chord'],['@earendil-works/pi-ai','packages/ai'],
    ['@earendil-works/pi-schema','packages/schema'],['@earendil-works/pi-telemetry','packages/telemetry']]as const){
    const row=JSON.parse(readActual(CATALOG).toString('utf8')).entries.find((entry:any)=>entry.name===name&&entry.version==='1.6.0');
    expect(planPiDurableSdkNotice(actual(),{name,version:row.version,integrity:row.provenance.archiveIntegrity})!.packageDirectory).toBe(directory);
  }
});

test('unrelated and genuinely absent entries return undefined while keeping no second package list',()=>{
  const reads:string[]=[];
  expect(planPiDurableSdkNotice(actual(reads),{name:'@inrupt/solid-client-authn-node',version:'3.1.1',integrity:'sha512-Xv+xFA2SG/wx2Yok4wmnwq2aIXjdE1pPc6Vx5JtucIm4sbqoxeXAf6xHW0vrxvILBETLMQzxNP+sLZtL/gfjQw=='})).toBeUndefined();
  expect(reads).toEqual([]);
  // pi-codemode is locked but has no immutable catalog entry.
  expect(planPiDurableSdkNotice(actual(),{name:'@earendil-works/pi-codemode',version:'1.6.0',integrity:'sha512-GAgAy7iJCVbeiuqq2dTIuNj3aXTMUeTF8Nu8LZs72e8ueGGDU5L3/D8VxzTHALIpQ1/q8u1tfmB3iYS2Nopchw=='})).toBeUndefined();
  expect(planPiDurableSdkNotice(actual(),{name:'@earendil-works/pi-durable',version:'1.5.0',integrity:durable.integrity})).toBeUndefined();
});

test('conflicting matched entries, lock SRI drift and unsafe coordinates fail closed',()=>{
  expect(()=>planPiDurableSdkNotice(tampered(catalog=>{
    const row=catalog.entries.find((entry:any)=>entry.name===durable.name);
    catalog.entries.push({...row,provenance:{...row.provenance,sourceCommit:'0'.repeat(40)}});
  }),durable)).toThrow('Conflicting matched catalog entries');
  expect(()=>planPiDurableSdkNotice(actual(),{...durable,integrity:'sha512-'+'A'.repeat(86)+'=='})).toThrow('lock SRI differs');
  expect(()=>planPiDurableSdkNotice(tampered(catalog=>{
    catalog.entries.find((entry:any)=>entry.name===durable.name).provenance.archiveIntegrity='sha512-'+'A'.repeat(86)+'==';
  }),durable)).toThrow('archive SRI differs');
  for(const [mutate,message]of [
    [(catalog:any)=>catalog.entries.find((entry:any)=>entry.name===durable.name).provenance.sourceCommit=commit.toUpperCase(),'source commit differs'],
    [(catalog:any)=>catalog.entries.find((entry:any)=>entry.name===durable.name).provenance.packageDirectory='packages/../durable','package directory'],
    [(catalog:any)=>catalog.entries.find((entry:any)=>entry.name===durable.name).provenance.packageDirectory='packages','package directory'],
    [(catalog:any)=>catalog.entries.find((entry:any)=>entry.name===durable.name).provenance.packageDirectory='packages/durable/..','package directory'],
    [(catalog:any)=>catalog.entries.find((entry:any)=>entry.name===durable.name).provenance.packageDirectory='packages//durable','package directory'],
  ]as const)expect(()=>planPiDurableSdkNotice(tampered(mutate),durable)).toThrow(message);
  // A malformed Earendil SRI cannot silently read as a genuinely absent package.
  expect(()=>planPiDurableSdkNotice(actual(),{...durable,integrity:'sha512-short'})).toThrow('Unsafe catalog coordinate');
});

test('host or license URL tampering, ref mismatch and duplicate LICENSE objects are refused',()=>{
  for(const key of ['registryUrl','archiveUrl','sourceAttestationUrl','noticeUrl'] as const)expect(()=>planPiDurableSdkNotice(tampered(catalog=>{
    const provenance=catalog.entries.find((entry:any)=>entry.name===durable.name).provenance;
    provenance[key]=new URL(provenance[key]).href.replace('registry.npmjs.org','evil.example').replace('raw.githubusercontent.com','evil.example');
  }),durable)).toThrow();
  expect(()=>planPiDurableSdkNotice(tampered(catalog=>{
    const provenance=catalog.entries.find((entry:any)=>entry.name===durable.name).provenance;
    provenance.sourceCommit='0'.repeat(40);
  }),durable)).toThrow('license URL differs');
  expect(()=>planPiDurableSdkNotice(tampered(catalog=>{
    const entry=catalog.entries.find((row:any)=>row.name===durable.name);
    entry.files.push({...entry.files[0]});
  }),durable)).toThrow('Exactly one retained repository LICENSE');
  // A relabelled hash that no longer names its own retained object is refused.
  expect(()=>planPiDurableSdkNotice(tampered(catalog=>{
    const entry=catalog.entries.find((row:any)=>row.name===durable.name);
    entry.files[0].sha256='0'.repeat(64);
  }),durable)).toThrow('LICENSE object binding differs');
});

test('retained license bytes, object binding and lock presence are rechecked from tracked paths',()=>{
  const drifted={trackedPaths:[CATALOG,LOCK,LICENSE],readTracked:(name:string)=>name===LICENSE?Buffer.from('drift'):readActual(name)};
  expect(()=>planPiDurableSdkNotice(drifted,durable)).toThrow('LICENSE bytes differ');
  // The version tag is never trusted alone: a matching catalog coordinate whose
  // exact version/tag has no immutable lock row is refused.
  expect(()=>planPiDurableSdkNotice(tampered(catalog=>{
    catalog.entries=catalog.entries.filter((row:{name:string,version:string})=>row.name!==durable.name||row.version!=='1.7.0');
    const entry=catalog.entries.find((row:any)=>row.name===durable.name);
    entry.version='1.7.0';entry.provenance.registryUrl=entry.provenance.registryUrl.replace('1.6.0','1.7.0');
    entry.provenance.archiveUrl=entry.provenance.archiveUrl.replace('1.6.0','1.7.0');
    entry.provenance.sourceAttestationUrl=entry.provenance.sourceAttestationUrl.replace('1.6.0','1.7.0');
  }),{...durable,version:'1.7.0'})).toThrow('lock entry missing');
  expect(()=>planPiDurableSdkNotice({trackedPaths:[CATALOG],readTracked:(name:string)=>readActual(name)},durable)).toThrow('not retained');
  expect(()=>planPiDurableSdkNotice({trackedPaths:[CATALOG,LOCK],readTracked:(name:string)=>readActual(name)},durable)).toThrow('not retained');
  expect(()=>planPiDurableSdkNotice({trackedPaths:[CATALOG,LOCK,LICENSE],readTracked:(name:string)=>name===CATALOG?Buffer.from('{'):readActual(name)},durable)).toThrow('catalog JSON invalid');
  expect(()=>planPiDurableSdkNotice({trackedPaths:[CATALOG,LOCK,LICENSE],readTracked:(name:string)=>name===LOCK?Buffer.from('{}'):readActual(name)},durable)).toThrow();
});

test('the live Pi 1.7 lock alone does not qualify an SDK notice',()=>{
  const liveSource={trackedPaths:[CATALOG,LOCK],readTracked(name:string) {
    const bytes=readFileSync(path.join(root,name));
    if(name!==CATALOG)return bytes;
    const catalog=JSON.parse(bytes.toString('utf8'));
    return Buffer.from(JSON.stringify({...catalog,entries:catalog.entries.filter((row:{version:string})=>row.version!=='1.7.0')}));
  }};
  const integrity=registryLegalLockEntries(liveSource.readTracked(LOCK)).get(durable.name+'@1.7.0');
  expect(integrity).toBeDefined();
  expect(planPiDurableSdkNotice(liveSource,{name:durable.name,version:'1.7.0',integrity:integrity!})).toBeUndefined();
});

test('the actual Pi 1.7 catalog and lock plan all five source originals',()=>{
  const source={trackedPaths:[CATALOG,LOCK,LICENSE_17],readTracked:(name:string)=>readFileSync(path.join(root,name))};
  const lock=registryLegalLockEntries(source.readTracked(LOCK));
  const sdkPackages=['chord','pi-ai','pi-durable','pi-schema','pi-telemetry'];
  for(const sdkPackage of sdkPackages){
    const name='@earendil-works/'+sdkPackage;
    const integrity=lock.get(name+'@1.7.0');
    expect(integrity).toBeDefined();
    const plan=planPiDurableSdkNotice(source,{name,version:'1.7.0',integrity:integrity!});
    expect(plan?.policy.commit).toBe('fb0fe823539f6d04850f6e34748c01f01f212e1f');
    expect(plan?.policy.ref).toBe('refs/tags/v1.7.0');
    expect(plan?.noticeSha256).toBe(sha(source.readTracked(LICENSE_17)));
    expect(plan?.noticeBytes).toBe(source.readTracked(LICENSE_17).length);
  }
});
