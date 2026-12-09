import {verifyNoticeSourceAttestation,reviewedNoticeVerifierPlan,noticeVerifierReceiptOriginals,verifyNoticeVerifierHttpOriginals} from './notice-source-attestation';
import type { NoticeSourceAttestationPolicy } from './notice-source-attestation';
import { PI_TUI_HISTORY_PACKED_BYTES, verifyPiTuiNativeNoticeHistory } from './pi-tui-native-notice-history';
import type {BigIntStats} from 'node:fs';
import {openSync,closeSync,readSync,fstatSync,constants,existsSync,lstatSync,mkdirSync,readFileSync,readdirSync,writeFileSync,realpathSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {verifyMitGrantText,verifyIscGrantText,explicitLicenseConflicts} from './legal-grant-text';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {gunzipSync} from 'node:zlib';
import {inspectNoticeSourceArchive,inspectNoticeGitObjectPaths,inspectPiDurableNoticeSourceArchive,NOTICE_SOURCE_ARCHIVE_PACKED_BYTES,PI_DURABLE_NOTICE_SOURCE_ARCHIVE_PACKED_BYTES} from './notice-source-archive';
import {inspectRegistryLegalArchive,registryLegalLockEntries,REGISTRY_LEGAL_ORIGINAL_LIMITS} from './registry-legal-archive';
import { isNativeBinary } from './physical-module-native';
const hash=(b:Buffer)=>createHash('sha256').update(b).digest('hex');

export function noticeFileSetSHA256(files: readonly {path:string;bytes:number;sha256:string}[]):string {
 const sorted=[...files].sort((left,right)=>left.path<right.path?-1:left.path>right.path?1:0);
 return hash(Buffer.from(JSON.stringify(sorted.map(file=>[file.path,file.bytes,file.sha256]))));
}
function safeFile(root:string,relative:string):string {
 if(!relative||path.isAbsolute(relative)||relative.split('/').some(p=>!p||p==='.'||p==='..'))throw new Error('Unsafe notice material path');
 let current=root;for(const part of relative.split('/')){current=path.join(current,part);if(lstatSync(current).isSymbolicLink())throw new Error('Notice material symlink rejected');}
 if(!lstatSync(current).isFile())throw new Error('Notice material is not regular');return current;
}
function boundedOriginal(root:string,name:string,maximum:number,check:()=>void=()=>{}):Buffer {
 check();
 const filename=safeFile(root,name),fd=openSync(filename,constants.O_RDONLY|constants.O_NOFOLLOW);
 const identity=(st:BigIntStats)=>[st.dev,st.ino,st.mode,st.size,st.mtimeNs,st.ctimeNs,st.nlink].join(':');
 try{const before=fstatSync(fd,{bigint:true});if(!before.isFile()||before.size>BigInt(maximum))throw new Error('Notice original byte budget');const parts:Buffer[]=[];let size=0;
  for(;;){check();const block=Buffer.alloc(Math.min(65536,maximum-size+1));const count=readSync(fd,block,0,block.length,null);if(!count)break;size+=count;if(size>maximum)throw new Error('Notice original grew');parts.push(block.subarray(0,count));}
  if(BigInt(size)!==before.size||identity(before)!==identity(fstatSync(fd,{bigint:true}))||identity(before)!==identity(lstatSync(safeFile(root,name),{bigint:true})))throw new Error('Notice original identity drift');return Buffer.concat(parts,size);
 }finally{closeSync(fd);}
}
function registryMembers(name:string,version:string,provenance:Record<string,string>,metadata:Buffer,archive:Buffer,integrity:string,maximum:number){
 if(provenance.archiveIntegrity!==integrity)throw new Error('Notice archive immutable lock identity missing');
 const inspected=inspectRegistryLegalArchive({name,version,integrity},metadata,archive,maximum),original=JSON.parse(metadata.toString());
 if(original.gitHead!==(provenance.gitHead??provenance.sourceCommit)||original.dist?.tarball!==provenance.archiveUrl)throw new Error('Notice archive immutable source differs');
 // Count the complete decoded tar, including headers/padding, not just files.
 return {...inspected,expandedBytes:gunzipSync(archive,{maxOutputLength:maximum}).length};
}
function sourceIdentity(input:any,metadata:Buffer){
 const original=JSON.parse(metadata.toString()),declared=original.repository;
 const url=(typeof declared==='string'?declared:declared?.url)?.replace(/^git\+/u,'').replace(/^git@github.com:/u,'https://github.com/').replace(/^git:\/\/github.com\//u,'https://github.com/');
 const match=typeof url==='string'?/^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/u.exec(url):undefined;
 if(!match||!/^[a-f0-9]{40}$/u.test(original.gitHead)||input?.repository!=='https://github.com/'+match[1]||input.commit!==original.gitHead||input.url!=='https://codeload.github.com/'+match[1]+'/tar.gz/'+original.gitHead)throw new Error('Notice exact source archive identity differs');
 const scope=typeof declared==='object'&&declared?.directory!==undefined?declared.directory:'';
 if(typeof scope!=='string'||scope&&(!scope.split('/').every((part:string)=>part&&part!=='.'&&part!=='..')||scope.includes('\\'))||input.packageDirectory!==scope)throw new Error('Notice source package scope differs');
 const prefix=input.archivePrefix??match[1]!.slice(match[1]!.indexOf('/')+1)+'-'+original.gitHead+'/';
 if(typeof prefix!=='string'||!new RegExp('^[A-Za-z0-9_.-]+-'+original.gitHead+'/$','u').test(prefix))throw new Error('Notice source archive prefix differs');
 return {scope,prefix,standardWebhooks:original.name==='standardwebhooks'&&original.version==='1.3.0'};
}
// A release can retain originals from several separately bounded registry acquisitions.
const MAX_RETAINED_NOTICE_ARCHIVES = 128;
const MAX_RETAINED_NOTICE_EXPANDED_BYTES = 160 * 1024 ** 2;

function remainingSourceArchiveBytes(budget: NoticeBudget): number {
 return Math.min(REGISTRY_LEGAL_ORIGINAL_LIMITS.groupExpandedBytes, MAX_RETAINED_NOTICE_EXPANDED_BYTES - budget.expanded);
}

type NoticeBudget={packed:number;expanded:number;archives:number;end:number;verifier?:{path:string;root:Buffer;assertCurrent:()=>void};sources:Map<string,{members:Map<string,Buffer>;expandedBytes:number}>};
function countRetainedNoticeArchive(budget: NoticeBudget): void {
 if (Date.now() >= budget.end) throw new Error('Retained notice verification deadline');
 if (++budget.archives > MAX_RETAINED_NOTICE_ARCHIVES) throw new Error('Retained notice archive count limit');
}

function normalNoticeVerifier(stage:string,budget:NoticeBudget){
 if(budget.verifier){budget.verifier.assertCurrent();return budget.verifier;}
 const root=path.resolve(stage,'..','notice-tools'),plan=reviewedNoticeVerifierPlan();
 const rootStat=lstatSync(root,{bigint:true});if(!rootStat.isDirectory()||rootStat.isSymbolicLink()||realpathSync(root)!==root)throw new Error('Notice verifier canonical owned directory required');
 const rootIdentity=[rootStat.dev,rootStat.ino,rootStat.mode].join(':');
 const check=()=>{if(Date.now()>=budget.end)throw new Error('Notice verifier shared deadline');};
 const receiptRaw=boundedOriginal(root,'acquisition.original.json',4*1024**2,check),receipt=JSON.parse(receiptRaw.toString('utf8'));
 const {originals}=noticeVerifierReceiptOriginals(receipt),checked=['acquisition.original.json'];
 const read=(name:string,maximum:number)=>boundedOriginal(root,name,maximum,check);
 for(const ref of originals){const raw=read(ref.path,ref.bytes);if(raw.length!==ref.bytes||hash(raw)!==ref.sha256)throw new Error('Notice verifier original bytes differ');checked.push(ref.path);}
 verifyNoticeVerifierHttpOriginals(receipt,read);
 const trust=read(plan.trustedRoot.path,plan.trustedRoot.bytes);
 const identity=(name:string)=>{const st=lstatSync(safeFile(root,name),{bigint:true});return [st.dev,st.ino,st.mode,st.size,st.mtimeNs,st.ctimeNs,st.nlink].join(':');};
 const retainedIdentities=checked.map(name=>[name,identity(name)] as const);
 const assertCurrent=()=>{const current=lstatSync(root,{bigint:true});if(!current.isDirectory()||current.isSymbolicLink()||realpathSync(root)!==root||[current.dev,current.ino,current.mode].join(':')!==rootIdentity)throw new Error('Notice verifier owned directory changed');if(Date.now()>=budget.end)throw new Error('Notice verifier shared deadline');for(const [name,before]of retainedIdentities)if(identity(name)!==before)throw new Error('Notice verifier retained original changed');};
 budget.verifier={path:path.join(root,plan.executable.path),root:trust,assertCurrent};assertCurrent();return budget.verifier;
}
function signedSourceMetadata(input:any,metadata:Buffer,archive:Buffer,integrity:string,read:(ref:any,max:number)=>Buffer,budget:NoticeBudget,workRoot:string){
 if(!input?.attestation)return {metadata};
 const original=JSON.parse(metadata.toString()),policy=input.attestation.policy;
 // The signed repository must also be the registry artifact's declared repo.
 // Source archive selection remains the same exact sourceIdentity projection.
 const projected=Buffer.from(JSON.stringify({...original,gitHead:input.commit}));sourceIdentity(input,projected);
 if(original.gitHead!==undefined&&original.gitHead!==input.commit)throw new Error('Attested metadata source conflict');
 if(policy?.packageName!==original.name||policy?.packageVersion!==original.version)throw new Error('Attestation package declaration differs');
 if(policy?.repository!==(input.repository??'').replace(/^https:\/\/github\.com\//u,'')||policy?.commit!==input.commit)throw new Error('Attestation policy source differs');
 const response=read(input.attestation.response,512*1024),trustedRoot=read(input.attestation.trustedRoot,512*1024);
 const tools=normalNoticeVerifier(workRoot,budget);if(!tools.root.equals(trustedRoot))throw new Error('Notice verifier trusted root original differs');
 if(input.attestation.verificationOriginal)read(input.attestation.verificationOriginal,1024*1024);
 const verified=verifyNoticeSourceAttestation({policy,artifact:archive,integrity,response,trustedRoot,verifierPath:tools.path,workRoot,remainingMilliseconds:()=>budget.end-Date.now()});
 tools.assertCurrent();
 if(verified.commit!==input.commit)throw new Error('Verified source commit differs');
 return {metadata:projected,attestation:{policy,response,trustedRoot,verificationOriginal:verified.verificationOriginal}};
}
const PI_DURABLE_SOURCE_REPOSITORY='earendil-works/pi';
const PI_DURABLE_SOURCE_COMMIT='fb0fe823539f6d04850f6e34748c01f01f212e1f';
const PI_DURABLE_SOURCE_REF='refs/tags/v1.7.0';
const PI_DURABLE_SOURCE_WORKFLOW='.github/workflows/build-binaries.yml';
const PI_DURABLE_SOURCE_PACKAGE=/^@earendil-works\/pi-[a-z0-9][a-z0-9._-]*$/u;
/** The larger reviewed Pi 1.7 source cap/parser is reachable only from the
 * policy of an already-successful signed attestation verification, never from
 * caller input or catalog rows. The canonical root and exact release are
 * mandatory; every other identity keeps the general parser and cap. */
export function noticeSourceArchiveRouteForVerifiedPolicy(policy:unknown,commit:string,prefix:string){
 const value=policy&&typeof policy==='object'?policy as Record<string,unknown>:undefined;
 const piDurable=!!value&&value.repository===PI_DURABLE_SOURCE_REPOSITORY&&value.commit===PI_DURABLE_SOURCE_COMMIT
  &&commit===PI_DURABLE_SOURCE_COMMIT&&value.ref===PI_DURABLE_SOURCE_REF
  &&value.workflow===PI_DURABLE_SOURCE_WORKFLOW&&value.packageVersion==='1.7.0'
  &&(value.signingWorkflow===undefined||value.signingWorkflow===PI_DURABLE_SOURCE_WORKFLOW)
  &&typeof value.packageName==='string'&&PI_DURABLE_SOURCE_PACKAGE.test(value.packageName)&&prefix==='pi-'+commit+'/';
 return piDurable?{
  maximumPackedBytes:PI_DURABLE_NOTICE_SOURCE_ARCHIVE_PACKED_BYTES,
  inspect:(archive:Buffer,maximumExpanded:number)=>inspectPiDurableNoticeSourceArchive(archive,commit,maximumExpanded),
 }:{
  maximumPackedBytes:NOTICE_SOURCE_ARCHIVE_PACKED_BYTES,
  inspect:(archive:Buffer,maximumExpanded:number)=>inspectNoticeSourceArchive(archive,commit,prefix,maximumExpanded),
 };
}
/** This publication runs from libraries/javascript, with the shared MIT grant
 * at libraries/LICENSE. The root Apache grant belongs to other source. */
export function standardWebhooksNoticeMembers(
 format: string | undefined,
 policy: NoticeSourceAttestationPolicy | undefined,
 members: ReadonlyMap<string,Buffer>,
): Map<string,Buffer> {
 if (format!=='git-object-paths-v1' || !policy ||
   policy.repository!=='standard-webhooks/standard-webhooks' ||
   policy.commit!=='daee8284cfe9d4e435ec16e3e68a8f30084d6aaf' ||
   policy.workflow!=='.github/workflows/javascript-release.yml' ||
   policy.signingWorkflow!==undefined || policy.ref!=='refs/tags/v1.3.0' ||
   policy.packageName!=='standardwebhooks' || policy.packageVersion!=='1.3.0') {
  throw new Error('Standard Webhooks notice requires its reviewed signed JavaScript release');
 }
 const originals = {
  '.github/workflows/javascript-release.yml': 'acc7292c308b6eec141a3b02cd9e7307da16845a9c4a2fa8204055e79fa24000',
  'libraries/javascript/package.json': 'e4ad9ddbe70ae4f97ac950eff3d40f7b5a030bc7edd10049b04fc5f916d83b32',
  'libraries/LICENSE': '5ec8c7b26b64d881a6706617bed25c049f97f2f35de034c756de8546fd6dbe27',
 };
 for (const [name,sha256] of Object.entries(originals)) {
  const bytes=members.get(name);
  if (!bytes || hash(bytes)!==sha256) throw new Error('Standard Webhooks publication source original differs');
 }
 return new Map([['libraries/LICENSE',members.get('libraries/LICENSE')!]]);
}
function sourceProof(input:any,metadata:Buffer,read:(ref:any,max:number)=>Buffer,budget:NoticeBudget,verifiedPolicy?:NoticeSourceAttestationPolicy){
 const identity=sourceIdentity(input,metadata);
 const format=input.archiveFormat;
 if (format!==undefined&&(format!=='git-object-paths-v1'||!verifiedPolicy||input.archivePrefix!==undefined)) {
  throw new Error('Notice Git object proof requires verified publisher source');
 }
 const route=format==='git-object-paths-v1'?{
  maximumPackedBytes:NOTICE_SOURCE_ARCHIVE_PACKED_BYTES,
  inspect:(archive:Buffer,maximumExpanded:number)=>inspectNoticeGitObjectPaths(archive,input.commit,maximumExpanded),
 }:noticeSourceArchiveRouteForVerifiedPolicy(verifiedPolicy,input.commit,identity.prefix);
 const archive=read(input.archive,route.maximumPackedBytes),key=input.repository+'@'+input.commit+':'+identity.prefix+':'+(format??'git-archive')+':'+hash(archive);
 let proof=budget.sources.get(key);
 if(!proof){
  budget.packed+=archive.length;if(budget.packed>REGISTRY_LEGAL_ORIGINAL_LIMITS.groupPackedBytes)throw new Error('Notice aggregate archive byte budget');
  proof=route.inspect(archive,remainingSourceArchiveBytes(budget));
  budget.expanded+=proof.expandedBytes;budget.sources.set(key,proof);
 }
 if(identity.standardWebhooks){
  const members=standardWebhooksNoticeMembers(format,verifiedPolicy,proof.members);
  return {...proof,members,scope:'libraries',archive,format};
 }
 return {...proof,scope:identity.scope,archive,format};
}
type NoticeOriginalReference = { object: string; bytes: number; sha256: string };
type RetainedNativeHistory = {
 archive: NoticeOriginalReference;
 license: NoticeOriginalReference;
 commits: string[];
};

function verifyHistoricalNativeTerms(
 reference: unknown,
 read: (reference: unknown, maximum: number) => Buffer,
 budget: NoticeBudget,
 policy: NoticeSourceAttestationPolicy | undefined,
 publisher: ReadonlyMap<string, Buffer>,
 source: ReturnType<typeof sourceProof> | undefined,
) {
 if (!source || !policy) throw new Error('Native notice history requires signed source originals');
 // The history verifier checks every required release-time member against
 // this signed source map, including for compact Git object proofs.
 const archive = read(reference, PI_TUI_HISTORY_PACKED_BYTES);
 budget.packed += archive.length;
 if (budget.packed > REGISTRY_LEGAL_ORIGINAL_LIMITS.groupPackedBytes) {
  throw new Error('Notice aggregate archive byte budget');
 }
 const verified = verifyPiTuiNativeNoticeHistory(archive, policy, publisher, source.members,
  remainingSourceArchiveBytes(budget));
 budget.expanded += verified.expandedBytes;
 return { ...verified, archive };
}

export const EMBEDDED_NOTICE_TEMPLATES = Object.freeze({
 MIT: 'packages/xpod-cli/licenses/native/declarations/objects/b05785f9f18e6716bab63424b11454513b9943a222595b70411009202fc592b5.txt',
 ISC: 'packages/xpod-cli/licenses/native/collection/objects/b29f8b01452350c20dd1af16ef83b598fea3053578ccc1c7a0ef40e57be2620f.txt',
});

/** Collect a complete final README license section, never an SPDX/link-only hint.
 * The original whole README remains the byte-bound inventory object. This text
 * predicate confers neither package ownership nor legal clearance. */
export function completeEmbeddedNotice(bytes:Buffer,declared:unknown):boolean {
 if(bytes.length>4*1024*1024||!Buffer.from(bytes.toString('utf8')).equals(bytes))return false;
 const text=bytes.toString('utf8').replace(/\r\n/gu,'\n');
 const sections=[...text.matchAll(/^(?:#{1,6}[ \t]+(?:Licen[cs]e|Licen[cs]e \(MIT\)|MIT License|ISC License)[ \t]*#*[ \t]*|(?:Licen[cs]e|Licen[cs]e \(MIT\)|MIT License|ISC License)[ \t]*\n[-=]{3,}[ \t]*)$/gimu)];
 if(sections.length!==1)return false;
 let section=text.slice(sections[0]!.index!+sections[0]![0].length).trim();
 if(declared==='MIT')section=section.replace(/^This software is licensed under the MIT License\.[ \t]*\n+/u,'');
 // Markdown reference definitions are non-rendered scaffolding, not grant
 // prose. Strip only an entire final block of canonical HTTP(S) definitions.
 const references=section.match(/\n\n((?:\[[A-Za-z0-9_-]+\]: https?:\/\/[^\s]+\n?)+)$/u);
 if(references&&references[1]!.trim().split('\n').every(line=>{try{const url=new URL(line.slice(line.indexOf(']: ')+3));return !url.username&&!url.password;}catch{return false;}}))section=section.slice(0,references.index).trim();
 // Additional sections, restrictions, badges, or prose remain unresolved.
 if(/^#{1,6}\s/mu.test(section))return false;
 if((declared!=='MIT'&&declared!=='ISC')||explicitLicenseConflicts(bytes,declared).length)return false;
 const original=Buffer.from(section);
 const template=EMBEDDED_NOTICE_TEMPLATES[declared];
 const standard=readFileSync(path.join(fileURLToPath(new URL('../../',import.meta.url)),template));
 if(hash(standard)!==path.basename(template,'.txt'))throw new Error('Embedded notice template byte drift');
 // Both producing and replaying the material use the audited grant parsers.
 return declared==='MIT' ? verifyMitGrantText(original,standard) : verifyIscGrantText(original,standard,declared);
}
function actualOriginalTerm(name:string,bytes:Buffer,license:unknown):boolean {
 return /(?:^|\/)(?:licen[cs]e|copying|notice|copyright)(?:[._-]|$)/iu.test(name)||(/(?:^|\/)(?:readme)(?:[._-]|$)/iu.test(name)&&completeEmbeddedNotice(bytes,license));
}
type NoticePackageManifest = {license?: unknown; licenses?: unknown; main?: unknown};

/** Only complete two-clause grants in the leading comments of a bound JS entry
 * can satisfy this legacy declaration. Keep the original file intact. */
export function completeLegacyBsdEntryNotice(name:string,bytes:Buffer,manifest:NoticePackageManifest):boolean {
 const {license,licenses,main}=manifest;
 if(license!==undefined||!Array.isArray(licenses)||licenses.length!==1||licenses[0]?.type!=='FreeBSD')return false;
 if(bytes.length>4*1024*1024)return false;
 if(typeof main!=='string'||name!==main.replace(/^\.\//u,'')||!/^[a-z0-9_-]+\.js$/iu.test(name))return false;
 const text=bytes.toString('utf8');
 if(!Buffer.from(text).equals(bytes)||explicitLicenseConflicts(bytes,'BSD-2-Clause').length)return false;
 const header=/^(?:\s*\/\*[\s\S]*?\*\/)+/u.exec(text.slice(0,8192))?.[0]??'';
 const grants=[...header.matchAll(/\/\*([\s\S]*?)\*\//gu)].map(([,comment])=>
  comment.replace(/^\s*\* ?/gmu,'').replace(/\s+/gu,' ').trim(),
 ).filter(comment=>/^Copyright /u.test(comment));
 if(grants.length!==1)return false;
 const grant=/^Copyright (?:\(c\) )?\d{4} ([^.]{1,100})\.(?: All rights reserved\.)? (Redistribution .+)$/u.exec(grants[0]!);
 if(!grant)return false;
 const holder=grant[1]!.toUpperCase();
 const terms=grant[2]!.toUpperCase()
  .replace(/``AS IS''/u,'"AS IS"')
  .replace(`PROVIDED BY ${holder} "AS IS"`,'PROVIDED BY <OWNER> "AS IS"')
  .replace(`IN NO EVENT SHALL ${holder} OR CONTRIBUTORS`,'IN NO EVENT SHALL <OWNER> OR CONTRIBUTORS');
 // Digest of the complete BSD-2-Clause wording after normalizing whitespace,
 // case, historical quote syntax and both references to the declared owner.
 return hash(Buffer.from(terms))==='2d2a294b52f8f2d327bcc4894581f9d6a3c577e4913f7451125d0cf8c39efc71';
}

function hasArchiveTerms(files:readonly {sourcePath:string}[],members:ReadonlyMap<string,Buffer>,manifest:NoticePackageManifest):boolean {
 return files.some(({sourcePath})=>{
  const bytes=members.get(sourcePath);
  return bytes!==undefined&&bytes.length>0&&(
   actualOriginalTerm(sourcePath,bytes,manifest.license)||completeLegacyBsdEntryNotice(sourcePath,bytes,manifest)
  );
 });
}
function originalMember(file:any,registry:ReadonlyMap<string,Buffer>,source?:ReturnType<typeof sourceProof>):Buffer|undefined {
 if(file.sourceOrigin===undefined||file.sourceOrigin==='registry')return registry.get(file.sourcePath);
 if(file.sourceOrigin!=='source-archive'||!source)throw new Error('Notice original origin missing');
 const directory=path.posix.dirname(file.sourcePath);if(directory!=='.'&&directory!==source.scope)throw new Error('Notice original outside declared package/root scope');
 return source.members.get(file.sourcePath);
}
function nativePayload(inspected:ReturnType<typeof inspectRegistryLegalArchive>):boolean {
 return Array.isArray(inspected.manifest.os) || Array.isArray(inspected.manifest.cpu) ||
  inspected.entries.some(row => row.type === 'file' && (row.path.endsWith('.node') || isNativeBinary(row.content)));
}
function supplementTerms(files:any[],registry:ReadonlyMap<string,Buffer>,manifest:NoticePackageManifest,source:ReturnType<typeof sourceProof>|undefined,native:boolean){
 const registryTerms=hasArchiveTerms(files.filter(row=>row.sourceOrigin!=='source-archive'),registry,manifest),sourceTerms=source&&hasArchiveTerms(files.filter(row=>row.sourceOrigin==='source-archive'),source.members,manifest);
 if(!registryTerms&&!sourceTerms)throw new Error('Registry notice original terms member missing');
 return registryTerms||!!sourceTerms&&!native;
}
const locatedTerms=(record:{originals:readonly unknown[];supplements:readonly any[]})=>record.originals.length>0||record.supplements.some(row=>row.originalTermsLocated!==false);
/** Adds originals to one material index; it does not confer publication or legal clearance. */
function collectOriginalPackages(stage:string) {
 const records=new Map<string,{name:string;version:string;placements:string[];originals:{path:string;sha256:string;bytes:number}[];supplements:unknown[]}>();
 const packages=path.join(stage,'provenance/packages');
 for(const filename of readdirSync(packages).sort()){
  const inventory=JSON.parse(readFileSync(safeFile(packages,filename),'utf8'));const manifest=JSON.parse(readFileSync(safeFile(stage,inventory.path+'/package.json'),'utf8'));
  if(manifest.name!==inventory.name||manifest.version!==inventory.version)throw new Error('Notice package identity drift');
  if(!Array.isArray(inventory.files))throw new Error('Invalid original package inventory');
  const actualFiles:string[]=[];const visit=(relative:string)=>{const directory=path.join(stage,inventory.path,relative);for(const name of readdirSync(directory)){if(name==='node_modules')continue;const next=relative?relative+'/'+name:name;const stat=lstatSync(path.join(directory,name));if(stat.isSymbolicLink())throw new Error('Original package symlink rejected');if(stat.isDirectory())visit(next);else if(stat.isFile())actualFiles.push(next);else throw new Error('Original package nonregular member');}};visit('');
  const declared=inventory.files.map((row:{path:string})=>row.path);if(new Set(declared).size!==declared.length||actualFiles.sort().join('\n')!==declared.sort().join('\n'))throw new Error('Original package inventory is incomplete');
  const key=manifest.name+'@'+manifest.version;
  if(!records.has(key))records.set(key,{name:manifest.name,version:manifest.version,placements:[],originals:[],supplements:[]});const record=records.get(key)!;record.placements.push(inventory.path);
  for(const row of inventory.files){const bytes=readFileSync(safeFile(stage,inventory.path+'/'+row.path));if(bytes.length!==row.bytes||hash(bytes)!==row.sha256)throw new Error('Original package inventory drift');if(actualOriginalTerm(row.path,bytes,manifest.license))record.originals.push({path:inventory.path+'/'+row.path,sha256:row.sha256,bytes:row.bytes});}
 }
 return records;
}
function sourcekitFileSets(stage: string): ReadonlyMap<string, ReadonlySet<string>> {
 const filename = 'provenance/api-source-materials.json';
 if (!existsSync(path.join(stage, filename))) return new Map();
 const material = JSON.parse(readFileSync(safeFile(stage, filename), 'utf8'));
 if (material.schemaVersion !== 1 || material.role !== 'source-only' || !Array.isArray(material.originalPackages)) {
  throw new Error('Invalid sourcekit notice inventory');
 }
 const packages = new Map<string, Set<string>>();
 for (const row of material.originalPackages) {
  if (typeof row.name !== 'string' || typeof row.version !== 'string' || !/^[a-f0-9]{64}$/u.test(row.fileSetSHA256)) {
   throw new Error('Invalid sourcekit notice package');
  }
  const coordinate = row.name + '@' + row.version;
  const sets = packages.get(coordinate) ?? new Set<string>();
  sets.add(row.fileSetSHA256);
  packages.set(coordinate, sets);
 }
 return packages;
}

function publisherFileSet(members: ReadonlyMap<string, Buffer>): string {
 return noticeFileSetSHA256([...members].map(([path, bytes]) => ({path, bytes: bytes.length, sha256: hash(bytes)})));
}

function verifiedPublisherFileSets(key: string, members: ReadonlyMap<string, Buffer>): string[] {
 const fingerprints = [publisherFileSet(members)];
 if (key !== '@inrupt/solid-client-authn-core@3.1.1') return fingerprints;

 // Replay the repository's postinstall transforms in order on the verified
 // registry members. Neither artifacts nor supplements supply patch code.
 const require = createRequire(import.meta.url);
 const {patchSource, patchBundle} = require('../patch-inrupt-authn-refresh.js') as {
  patchSource: (source: string) => string;
  patchBundle: (source: string) => string;
 };
 const {patchResourceDpop} = require('../patch-inrupt-authn-transport.js') as {
  patchResourceDpop: (source: string, kind: 'source' | 'factory' | 'dts' | 'cjs' | 'esm') => string;
 };
 const patched = new Map(members);
 const targets = [
  ['src/authenticatedFetch/dpopUtils.ts', 'source', undefined],
  ['src/authenticatedFetch/fetchFactory.ts', 'factory', patchSource],
  ['dist/authenticatedFetch/dpopUtils.d.ts', 'dts', undefined],
  ['dist/index.js', 'cjs', patchBundle],
  ['dist/index.mjs', 'esm', patchBundle],
 ] as const;
 for (const [filename, kind, refresh] of targets) {
  const original = members.get(filename);
  if (!original) throw new Error(`Publisher authn-core patch target missing: ${filename}`);
  const source = original.toString('utf8');
  patched.set(filename, Buffer.from(patchResourceDpop(refresh ? refresh(source) : source, kind)));
 }
 fingerprints.push(publisherFileSet(patched));
 return fingerprints;
}

export function attachPhysicalNotices(stage:string,supplementDirectories:string[],registryLock?:Buffer):void {
 const output=path.join(stage,'provenance/terms');if(existsSync(output))throw new Error('Notice material output exists');
 const records=collectOriginalPackages(stage);
 const sourcekits = sourcekitFileSets(stage);
 const lock=registryLock?registryLegalLockEntries(registryLock):undefined;const budget:NoticeBudget={packed:0,expanded:0,archives:0,end:Date.now()+120000,sources:new Map()};
 const objects=new Map<string,Buffer>();
 const retain=(bytes:Buffer)=>{const sha256=hash(bytes);objects.set(sha256,bytes);return {object:'objects/'+sha256+'.txt',bytes:bytes.length,sha256};};
 const registryLockOriginal=registryLock?retain(registryLock):undefined;const inputs:{indexSHA256:string;entries:number}[]=[];
 for(const directory of supplementDirectories){
  const indexBytes=lock?boundedOriginal(directory,'index.json',4*1024**2):readFileSync(safeFile(directory,'index.json'));const index=JSON.parse(indexBytes.toString());if(index.schemaVersion!==1||!Array.isArray(index.entries))throw new Error('Invalid notice supplement index');inputs.push({indexSHA256:hash(indexBytes),entries:index.entries.length});
  for(const entry of index.entries){
   const key = entry.name + '@' + entry.version;
   const existing = records.get(key);
   const sourceSets = existing?.placements.length ? undefined : sourcekits.get(key);
   if (!existing && !sourceSets) continue;
   if (sourceSets && !lock) throw new Error('Sourcekit notice requires retained registry originals');
   if (entry.sourceOriginals?.archiveFormat !== undefined && !lock) throw new Error('Notice Git object proof requires retained registry originals');
   if (entry.nativeHistory !== undefined && !lock) throw new Error('Native notice history requires retained registry originals');
   const record = existing ?? {name: entry.name, version: entry.version, placements: [], originals: [], supplements: [] as unknown[]};
   if(typeof entry.name!=='string'||typeof entry.version!=='string'||!Array.isArray(entry.files)||!entry.files.length)throw new Error('Invalid notice supplement identity');
   const provenance:Record<string,string>={};
   for(const key of ['registryUrl','archiveUrl','archiveIntegrity','gitHead','noticeUrl','repositoryUrl','sourceCommit','sourceUrl','tag'] as const){const value=entry.provenance?.[key];if(value===undefined||value===null)continue;if(typeof value!=='string')throw new Error('Invalid notice provenance field');if(key.endsWith('Url')){const url=new URL(value);if(url.protocol!=='https:'||url.username||url.password)throw new Error('Unsafe original notice URL');}if(['gitHead','sourceCommit'].includes(key)&&!/^[a-f0-9]{40}$/u.test(value))throw new Error('Invalid notice commit');if(key==='archiveIntegrity'&&!/^sha512-[A-Za-z0-9+/]+={0,2}$/u.test(value))throw new Error('Invalid original registry integrity');provenance[key]=value;}
   if(!provenance.noticeUrl||(!provenance.gitHead&&!provenance.sourceCommit))throw new Error('Immutable original notice authority missing');
   let archiveMembers:Map<string,Buffer>|undefined;let registryOriginals:unknown;let archiveManifest:NoticePackageManifest={};let source:ReturnType<typeof sourceProof>|undefined;let sourceOriginals:unknown;let native=false;
   let nativeHistory:RetainedNativeHistory|undefined;
   if(lock){
    countRetainedNoticeArchive(budget);
    const integrity=lock.get(entry.name+'@'+entry.version);
    if(!integrity||provenance.archiveIntegrity!==integrity)throw new Error('Notice archive immutable lock identity missing');
    const readRef=(ref:any,maximum:number)=>{if(!ref||!Number.isSafeInteger(ref.bytes)||ref.bytes<1||ref.bytes>maximum||!/^[a-f0-9]{64}$/u.test(ref.sha256))throw new Error('Notice archive reference invalid');const bytes=boundedOriginal(directory,ref.path,maximum);if(bytes.length!==ref.bytes||hash(bytes)!==ref.sha256)throw new Error('Notice archive reference drift');return bytes;};
    const archive=readRef(entry.registryOriginals?.archive,REGISTRY_LEGAL_ORIGINAL_LIMITS.packagePackedBytes),metadata=readRef(entry.registryOriginals?.metadata,REGISTRY_LEGAL_ORIGINAL_LIMITS.metadataBytes);
    budget.packed+=archive.length;if(budget.packed>REGISTRY_LEGAL_ORIGINAL_LIMITS.groupPackedBytes)throw new Error('Notice aggregate archive byte budget');
    const signed=signedSourceMetadata(entry.sourceOriginals,metadata,archive,integrity,readRef,budget,stage);
    const inspected=registryMembers(entry.name,entry.version,provenance,signed.metadata,archive,integrity,Math.min(REGISTRY_LEGAL_ORIGINAL_LIMITS.packageExpandedBytes,MAX_RETAINED_NOTICE_EXPANDED_BYTES-budget.expanded));
    if(signed.attestation)sourceIdentity(entry.sourceOriginals,Buffer.from(JSON.stringify({...inspected.manifest,gitHead:entry.sourceOriginals.commit})));
    budget.expanded+=inspected.expandedBytes;registryOriginals={archive:retain(archive),metadata:retain(metadata)};archiveManifest=inspected.manifest;native=nativePayload(inspected);
    if (entry.sourceOriginals) {
     const original = entry.sourceOriginals;
     const attestation = signed.attestation;
     source = sourceProof(original, signed.metadata, readRef, budget, attestation?.policy);
     sourceOriginals = {
      repository: original.repository,
      commit: original.commit,
      url: original.url,
      packageDirectory: original.packageDirectory,
      ...(original.archivePrefix ? { archivePrefix: original.archivePrefix } : {}),
      ...(source.format ? { archiveFormat: source.format } : {}),
      archive: retain(source.archive),
      ...(attestation ? { attestation: {
       policy: attestation.policy,
       response: retain(attestation.response),
       trustedRoot: retain(attestation.trustedRoot),
       verificationOriginal: retain(attestation.verificationOriginal),
      } } : {}),
     };
    }
    archiveMembers=new Map();for(const row of inspected.entries){if(row.type!=='file')continue;archiveMembers.set(row.path.slice(8),Buffer.from(row.content));}
    if (entry.nativeHistory !== undefined) {
     const historical = verifyHistoricalNativeTerms(entry.nativeHistory.archive, readRef, budget,
      signed.attestation?.policy, archiveMembers, source);
     nativeHistory = { archive: retain(historical.archive), license: retain(historical.license), commits: historical.commits };
    }
   }
   const files=entry.files.map((file:{sourcePath:string;object:string;sha256:string;sourceOrigin?:string})=>{if(typeof file.sourcePath!=='string'||!file.sourcePath||typeof file.sha256!=='string'||!/^[a-f0-9]{64}$/u.test(file.sha256)||file.object!=='objects/'+file.sha256+'.txt')throw new Error('Invalid notice original object binding');const bytes=lock?boundedOriginal(directory,file.object,4*1024**2):readFileSync(safeFile(directory,file.object));if(hash(bytes)!==file.sha256||!bytes.length)throw new Error('Notice original hash mismatch');if(archiveMembers){const member=originalMember(file,archiveMembers,source);if(!member||!member.equals(bytes))throw new Error('Notice archive member differs');}objects.set(file.sha256,bytes);return {sourcePath:file.sourcePath,object:file.object,sha256:file.sha256,bytes:bytes.length,...(file.sourceOrigin?{sourceOrigin:file.sourceOrigin}:{})};});
   const originalTermsLocated=archiveMembers?supplementTerms(files,archiveMembers,archiveManifest,source,native):true;
   if (sourceSets && (!originalTermsLocated || !archiveMembers ||
     !verifiedPublisherFileSets(key, archiveMembers).some(fingerprint => sourceSets.has(fingerprint)))) {
    throw new Error('Sourcekit notice does not match an exact publisher payload');
   }
   records.set(key, record);
   record.supplements.push({provenance,files,...(registryOriginals?{registryOriginals,originalTermsLocated}:{}),...(sourceOriginals?{sourceOriginals}:{}),...(nativeHistory?{nativeHistory}:{}),...(!originalTermsLocated?{nativeContentsTermsPending:true}:{})});
  }
 }
 mkdirSync(path.join(output,'objects'),{recursive:true});for(const [digest,bytes] of objects)writeFileSync(path.join(output,'objects',digest+'.txt'),bytes,{flag:'wx'});
 const notice=['Third-party original material inventory','', 'Original package files and their notices are preserved without license replacement. Supplemental original terms and their immutable sources are indexed in provenance/terms/index.json. Native release/source/terms material is retained separately in provenance/native. This inventory is not a legal-clearance statement.',''];
 for (const record of records.values()) {
  notice.push(record.name+'@'+record.version);
  for (const original of record.originals) notice.push('  Original: '+original.path);
  for (const supplement of record.supplements as { files: { object: string; sourcePath: string }[]; nativeHistory?: RetainedNativeHistory }[]) {
   for (const original of supplement.files) notice.push('  Supplemental original: provenance/terms/'+original.object+' ('+original.sourcePath+')');
   if (supplement.nativeHistory) {
    const historical = supplement.nativeHistory;
    notice.push('  Historical native LICENSE: provenance/terms/'+historical.license.object+' ('+historical.commits.join(', ')+')');
   }
  }
  if (!locatedTerms(record)) notice.push('  Original named terms not located; audit remains pending.');
 }
 writeFileSync(path.join(stage,'NOTICE'),notice.join('\n')+'\n',{flag:'wx'});
 writeFileSync(path.join(output,'index.json'),JSON.stringify({schemaVersion:1,status:'original-material-collection',legalClearance:false,...(registryLockOriginal?{registryLockOriginal}:{}),supplementInputs:inputs,entries:[...records.values()],missingNamedOriginalTerms:[...records.values()].filter(r=>!locatedTerms(r)).map(r=>({name:r.name,version:r.version}))},null,2)+'\n',{flag:'wx'});
}

/** Re-derive original inventories instead of trusting an empty missing-material claim. */
export function verifyPhysicalNotices(stage:string, requireComplete=false, expectedRegistryLock?:Buffer):ReadonlyMap<string,ReadonlySet<string>> {
 const index=JSON.parse(readFileSync(safeFile(stage,'provenance/terms/index.json'),'utf8'));
 if(index.schemaVersion!==1||index.status!=='original-material-collection'||index.legalClearance!==false||!Array.isArray(index.entries))throw new Error('Invalid original notice material index');
 const readRetained=(ref:any,max:number)=>{if(!ref||!Number.isSafeInteger(ref.bytes)||ref.bytes<1||ref.bytes>max||!/^[a-f0-9]{64}$/u.test(ref.sha256)||ref.object!=='objects/'+ref.sha256+'.txt')throw new Error('Invalid registry notice retained reference');const bytes=boundedOriginal(stage,'provenance/terms/'+ref.object,max);if(bytes.length!==ref.bytes||hash(bytes)!==ref.sha256)throw new Error('Registry notice retained drift');return bytes;};
 const retainedLock=index.registryLockOriginal?readRetained(index.registryLockOriginal,4*1024**2):undefined;
 if(expectedRegistryLock&&retainedLock&&!retainedLock.equals(expectedRegistryLock))throw new Error('Notice registry lock differs from producer lock');
 const lock=retainedLock?registryLegalLockEntries(retainedLock):undefined;const budget:NoticeBudget={packed:0,expanded:0,archives:0,end:Date.now()+120000,sources:new Map()};
 const actual=collectOriginalPackages(stage);const sourcekits=sourcekitFileSets(stage);const seen=new Set<string>();const missing:{name:string;version:string}[]=[];
 const verifiedFileSets=new Map<string,Set<string>>();
 for(const entry of index.entries){
  const key = entry.name + '@' + entry.version;
  const record = actual.get(key);
  const sourceSets = record ? undefined : sourcekits.get(key);
  if ((!record && !sourceSets) || seen.has(key) ||
      JSON.stringify(entry.placements) !== JSON.stringify(record?.placements ?? []) ||
      JSON.stringify(entry.originals) !== JSON.stringify(record?.originals ?? []) ||
      !Array.isArray(entry.supplements) || (sourceSets && (!lock || !entry.supplements.length))) {
   throw new Error('Actual original notice inventory mismatch');
  }
  seen.add(key);
  for(const supplement of entry.supplements){
   const provenance=supplement.provenance;
   if(!provenance||typeof provenance.noticeUrl!=='string'||(!/^[a-f0-9]{40}$/u.test(provenance.gitHead??'')&&!/^[a-f0-9]{40}$/u.test(provenance.sourceCommit??''))||!Array.isArray(supplement.files)||!supplement.files.length)throw new Error('Notice immutable source binding missing');
   const url=new URL(provenance.noticeUrl);if(url.protocol!=='https:'||url.username||url.password)throw new Error('Unsafe original notice URL');
   if(requireComplete&&!lock)throw new Error('Strict notice completeness requires retained registry originals');
   if (supplement.sourceOriginals?.archiveFormat !== undefined && !lock) throw new Error('Notice Git object proof requires retained registry originals');
   if(supplement.nativeHistory!==undefined&&!lock)throw new Error('Native notice history requires retained registry originals');
   let members:Map<string,Buffer>|undefined;let archiveManifest:NoticePackageManifest={};let source:ReturnType<typeof sourceProof>|undefined;let native=false;
   if(lock){countRetainedNoticeArchive(budget);const integrity=lock.get(key);if(!integrity)throw new Error('Notice archive lock identity missing');const archive=readRetained(supplement.registryOriginals?.archive,REGISTRY_LEGAL_ORIGINAL_LIMITS.packagePackedBytes),metadata=readRetained(supplement.registryOriginals?.metadata,REGISTRY_LEGAL_ORIGINAL_LIMITS.metadataBytes);budget.packed+=archive.length;if(budget.packed>REGISTRY_LEGAL_ORIGINAL_LIMITS.groupPackedBytes)throw new Error('Notice aggregate archive byte budget');const signed=signedSourceMetadata(supplement.sourceOriginals,metadata,archive,integrity,readRetained,budget,stage);const inspected=registryMembers(entry.name,entry.version,provenance,signed.metadata,archive,integrity,Math.min(REGISTRY_LEGAL_ORIGINAL_LIMITS.packageExpandedBytes,MAX_RETAINED_NOTICE_EXPANDED_BYTES-budget.expanded));if(signed.attestation)sourceIdentity(supplement.sourceOriginals,Buffer.from(JSON.stringify({...inspected.manifest,gitHead:supplement.sourceOriginals.commit})));archiveManifest=inspected.manifest;native=nativePayload(inspected);budget.expanded+=inspected.expandedBytes;if(supplement.sourceOriginals)source=sourceProof(supplement.sourceOriginals,signed.metadata,readRetained,budget,signed.attestation?.policy);members=new Map();for(const row of inspected.entries){if(row.type!=='file')continue;members.set(row.path.slice(8),Buffer.from(row.content));}
    if (supplement.nativeHistory !== undefined) {
     const history = supplement.nativeHistory;
     const historical = verifyHistoricalNativeTerms(history.archive, readRetained, budget,
      signed.attestation?.policy, members, source);
     if (JSON.stringify(history.commits)!==JSON.stringify(historical.commits) ||
       !readRetained(history.license, 4*1024**2).equals(historical.license)) {
      throw new Error('Native historical LICENSE identity drift');
     }
    }
   }
   const located=members?supplementTerms(supplement.files,members,archiveManifest,source,native):false;
   if(members&&(supplement.originalTermsLocated!==located||Boolean(supplement.nativeContentsTermsPending)!==!located))throw new Error('Notice original terms coverage scope differs');
   for(const row of supplement.files){if(!/^[a-f0-9]{64}$/u.test(row.sha256)||row.object!=='objects/'+row.sha256+'.txt'||typeof row.sourcePath!=='string'||!row.sourcePath)throw new Error('Invalid original notice object');const bytes=lock||requireComplete?boundedOriginal(stage,'provenance/terms/'+row.object,4*1024**2):readFileSync(safeFile(stage,'provenance/terms/'+row.object));if(!bytes.length||bytes.length!==row.bytes||hash(bytes)!==row.sha256)throw new Error('Actual original notice object drift');if(members&&!originalMember(row,members,source)?.equals(bytes))throw new Error('Notice archive member differs');}
   const fingerprints = (sourceSets || expectedRegistryLock) && members && located ? verifiedPublisherFileSets(key, members) : [];
   if (sourceSets && !fingerprints.some(fingerprint => sourceSets.has(fingerprint))) {
    throw new Error('Sourcekit notice does not match an exact publisher payload');
   }
   if (expectedRegistryLock && fingerprints.length) {
    const fileSets = verifiedFileSets.get(key) ?? new Set<string>();
    for (const fingerprint of fingerprints) fileSets.add(fingerprint);
    verifiedFileSets.set(key, fileSets);
   }
  }
  if(record&&!locatedTerms({originals:record.originals,supplements:entry.supplements}))missing.push({name:record.name,version:record.version});
 }
 if([...actual.keys()].some(key=>!seen.has(key))||JSON.stringify(index.missingNamedOriginalTerms)!==JSON.stringify(missing))throw new Error('Actual missing notice inventory mismatch');
 if(requireComplete&&missing.length)throw new Error('Original notice material remains incomplete');
 return verifiedFileSets;
}
