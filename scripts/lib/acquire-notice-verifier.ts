/** Fixed reviewed tool acquisition only. No admission capability is issued here. */
import {constants,openSync,closeSync,fstatSync,lstatSync,readSync,writeSync,fsyncSync,mkdirSync,realpathSync,chmodSync,renameSync} from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {gunzipSync} from 'node:zlib';
import * as yauzl from 'yauzl';
import {reviewedNoticeVerifierPlan,noticeVerifierRequired} from './notice-source-attestation';
const {parseTar}=createRequire(import.meta.url)('../workspace-package-payload.cjs');
const SHA=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
const need=(v:unknown,m:string)=>{if(!v)throw new Error('Notice verifier acquisition: '+m);};
const identity=(s:any)=>[s.dev,s.ino,s.mode,s.size,s.mtimeNs,s.ctimeNs,s.nlink].join(':');
export {noticeVerifierRequired} from './notice-source-attestation';

async function readVerifierZip(archive:Buffer,member:string,expectedBytes:number,check:()=>void):Promise<Buffer>{
 const zip=await new Promise<yauzl.ZipFile>((resolve,reject)=>{
  yauzl.fromBuffer(archive,{lazyEntries:true,autoClose:false,validateEntrySizes:true,strictFileNames:true},(error,file)=>{
   if(error)reject(error);else resolve(file);
  });
 });
 try{
  return await new Promise<Buffer>((resolve,reject)=>{
   let executable:Buffer|undefined;
   zip.on('error',reject);
   zip.on('end',()=>{
    if(executable)resolve(executable);else reject(new Error('Reviewed ZIP executable member missing'));
   });
   zip.on('entry',async entry=>{
    try{
     check();
     if(entry.fileName===member){
      need(!executable&&entry.uncompressedSize===expectedBytes&&
       ((entry.externalFileAttributes>>>16)&0o170000)===0o100000,'unique regular ZIP executable member');
      const stream=await new Promise<NodeJS.ReadableStream>((resolveStream,rejectStream)=>{
       zip.openReadStream(entry,(error,body)=>error?rejectStream(error):resolveStream(body));
      });
      const parts:Buffer[]=[];
      let size=0;
      for await(const chunk of stream){
       check();
       if(!Buffer.isBuffer(chunk))throw new Error('Notice verifier ZIP returned non-binary data');
       size+=chunk.length;
       need(size<=expectedBytes,'expanded ZIP executable bound');
       parts.push(chunk);
      }
      need(size===expectedBytes,'expanded ZIP executable size');
      executable=Buffer.concat(parts,size);
     }
     zip.readEntry();
    }catch(error){reject(error);}
   });
   zip.readEntry();
  });
 }finally{zip.close();}
}

function original(filename:string,maximum:number,check:()=>void):Buffer{
 check();need(path.isAbsolute(filename)&&realpathSync(filename)===filename&&!lstatSync(filename).isSymbolicLink(),'canonical original required');
 const fd=openSync(filename,constants.O_RDONLY|constants.O_NOFOLLOW);try{
  const before=fstatSync(fd,{bigint:true});need(before.isFile()&&before.size<=BigInt(maximum),'bounded regular original required');const parts:Buffer[]=[];let size=0;
  for(;;){check();const block=Buffer.alloc(Math.min(65536,maximum-size+1)),count=readSync(fd,block,0,block.length,null);if(!count)break;size+=count;need(size<=maximum,'original grew');parts.push(block.subarray(0,count));}
  need(BigInt(size)===before.size&&identity(before)===identity(fstatSync(fd,{bigint:true}))&&identity(before)===identity(lstatSync(filename,{bigint:true})),'original changed');return Buffer.concat(parts,size);
 }finally{closeSync(fd);}
}
function parentReleaseMetadata(requestPath: string, value: unknown, url: string, check: () => void) {
  if (value === undefined) return;
  const ref = value as {url?: unknown; status?: unknown; contentType?: unknown; contentLength?: unknown; bytes?: unknown; sha256?: unknown};
  need(ref?.url === url && ref.status === 200
    && (ref.contentType === null || typeof ref.contentType === 'string')
    && (ref.contentLength === null || (typeof ref.contentLength === 'string' && /^\d+$/u.test(ref.contentLength)))
    && Number.isSafeInteger(ref.bytes) && Number(ref.bytes) > 0 && Number(ref.bytes) <= 512 * 1024
    && typeof ref.sha256 === 'string' && /^[a-f0-9]{64}$/u.test(ref.sha256), 'bound parent metadata response required');
  const body = original(path.join(path.dirname(requestPath), 'notice-verifier-release-metadata.original.json'), 512 * 1024, check);
  need(body.length === ref.bytes && SHA(body) === ref.sha256
    && (ref.contentLength === null || Number(ref.contentLength) === body.length), 'parent metadata body differs');
  return { observation: { url, status: 200, contentType: ref.contentType, contentLength: ref.contentLength }, body };
}

export async function acquireNoticeVerifier(out:string,requestPath:string){
 const requestRaw=original(requestPath,4096,()=>{}),request=JSON.parse(requestRaw.toString('utf8'));
 need(request.schemaVersion===1&&Number.isFinite(request.deadlineUnixSeconds)&&request.ceilingBytes===64*1024**2&&Array.isArray(request.supplements)&&request.supplements.length===1,'fixed parent request required');
 const end=request.deadlineUnixSeconds*1000,check=()=>need(Date.now()<end,'parent absolute deadline');check();
 const plan=reviewedNoticeVerifierPlan();
 const supplement=path.resolve(request.supplements[0]);const index=JSON.parse(original(path.join(supplement,'index.json'),4*1024**2,check).toString('utf8'));need(noticeVerifierRequired(index),'immutable attestation requirement missing');
 const roots:Buffer[]=[];for(const row of index.entries){const ref=row?.sourceOriginals?.attestation?.trustedRoot;if(!ref)continue;need(typeof ref.path==='string'&&!path.isAbsolute(ref.path)&&ref.path.split('/').every((x:string)=>x&&x!=='.'&&x!=='..')&&ref.bytes===plan.trustedRoot.bytes&&ref.sha256===plan.trustedRoot.sha256,'reviewed root reference');const body=original(path.join(supplement,ref.path),plan.trustedRoot.bytes,check);need(body.length===ref.bytes&&SHA(body)===ref.sha256,'reviewed root bytes');roots.push(body);}
 need(roots.length>0&&roots.every(row=>row.equals(roots[0]!)),'unique reviewed root bytes');
 const release = parentReleaseMetadata(requestPath, request.releaseMetadata, 'https://api.github.com/repos/cli/cli/releases/tags/v' + plan.version, check);
 return retainNoticeVerifier(out,plan,roots[0]!,requestRaw,end,()=>need(original(requestPath,4096,check).equals(requestRaw),'parent request changed during acquisition'),release);
}

/** Acquire the same pinned tool from the fixed original URLs for a
 * program-owned trusted-root original. This grants no package authority. */
export async function acquireNoticeVerifierForRoot(out:string,root:Buffer,end:number){
 const plan=reviewedNoticeVerifierPlan();
 need(root.length===plan.trustedRoot.bytes&&SHA(root)===plan.trustedRoot.sha256,'reviewed root bytes');
 const requestRaw=Buffer.from(JSON.stringify({schemaVersion:1,kind:'reviewed-notice-root-request',
  deadlineUnixSeconds:end/1000,ceilingBytes:64*1024**2,trustedRoot:plan.trustedRoot})+'\n');
 return retainNoticeVerifier(out,plan,root,requestRaw,end,()=>{});
}

async function retainNoticeVerifier(out:string,plan:ReturnType<typeof reviewedNoticeVerifierPlan>,root:Buffer,
 requestRaw:Buffer,end:number,assertRequest:()=>void,parentRelease?: ReturnType<typeof parentReleaseMetadata>){
 const check=()=>need(Number.isFinite(end)&&Date.now()<end,'parent absolute deadline');check();
out=path.resolve(out);need(realpathSync(path.dirname(out))===path.dirname(out),'canonical owned output parent');mkdirSync(out,{mode:0o700});mkdirSync(path.join(out,'http'),{mode:0o700});
 let charged=0;const claim=(size:number)=>{check();need(Number.isSafeInteger(size)&&size>=0&&charged+size<=64*1024**2,'shared retained reservation exhausted');charged+=size;};
 const save=(name:string,body:Buffer)=>{if(name.startsWith('http/')&&name.endsWith('.json'))need(body.length<=512*1024,'HTTP metadata original bound');claim(body.length);const filename=path.join(out,name),fd=openSync(filename,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);try{for(let offset=0;offset<body.length;){check();const block=body.subarray(offset,offset+65536),written=writeSync(fd,block);need(written===block.length,'short original write');offset+=written;}fsyncSync(fd);}finally{closeSync(fd);}return {path:name,bytes:body.length,sha256:SHA(body)};};
 const requestRef=save('request.original.json',requestRaw),trustedRoot=save(plan.trustedRoot.path,root);
 const readResponse=async(name:string,responseName:string,url:string,maximum:number)=>{
  check();const response=await fetch(url,{headers:{'User-Agent':'xpod-reviewed-notice-verifier'},signal:AbortSignal.timeout(Math.max(1,Math.floor(end-Date.now())))});
  const observation={url,status:response.status,contentType:response.headers.get('content-type'),contentLength:response.headers.get('content-length')};
  const headerRef=save(responseName.replace('.original.json','.headers.original.json'),Buffer.from(JSON.stringify(observation)+'\n'));
  // Every received body byte is claimed before its actual write. Failed/short
  // attempts remain named partial originals; no retry resets the parent window.
  const temporary=path.join(out,name+'.partial'),fd=openSync(temporary,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
  const reader=response.body?.getReader();let size=0;const digest=createHash('sha256');
  try{need(reader,'HTTP body required');for(;;){check();const row=await reader!.read();if(row.done)break;
   for(let offset=0;offset<row.value.length;offset+=65536){const block=Buffer.from(row.value.subarray(offset,offset+65536));need(size+block.length<=maximum,'official response bound');claim(block.length);const written=writeSync(fd,block);size+=written;digest.update(block.subarray(0,written));need(written===block.length,'short HTTP original write');}
  }fsyncSync(fd);}finally{closeSync(fd);await reader?.cancel();}
  const reference={path:name,bytes:size,sha256:digest.digest('hex')};
  const responseRef=save(responseName,Buffer.from(JSON.stringify({...observation,body:reference})+'\n'));
  need(response.status===200,`official HTTP status ${response.status} (${responseName})`);renameSync(temporary,path.join(out,name));
  return {body:original(path.join(out,name),maximum,check),reference,responseRef,headerRef};
 };
 const preserveParentRelease = (release: NonNullable<typeof parentRelease>) => {
  const reference = save('http/release-metadata.original.json', release.body);
  const headerRef = save('http/release-response.headers.original.json', Buffer.from(JSON.stringify(release.observation) + '\n'));
  const responseRef = save('http/release-response.original.json', Buffer.from(JSON.stringify({...release.observation, body: reference}) + '\n'));
  return {body: release.body, reference, responseRef, headerRef};
 };
 const release=parentRelease?preserveParentRelease(parentRelease):await readResponse('http/release-metadata.original.json','http/release-response.original.json','https://api.github.com/repos/cli/cli/releases/tags/v'+plan.version,512*1024),metadata=JSON.parse(release.body.toString('utf8'));
 const assets=metadata.assets?.filter((row:any)=>row.browser_download_url===plan.archive.url);need(metadata.tag_name==='v'+plan.version&&Array.isArray(assets)&&assets.length===1&&assets[0].size===plan.archive.bytes&&assets[0].digest==='sha256:'+plan.archive.sha256,'official release asset identity');
 const releaseRef=release.reference;
 const downloaded=await readResponse(plan.archive.path,'http/asset-response.original.json',plan.archive.url,plan.archive.bytes);need(downloaded.body.length===plan.archive.bytes&&SHA(downloaded.body)===plan.archive.sha256,'complete official archive identity');
 const archive=downloaded.reference,assetRef=downloaded.responseRef;
 const checksum=await readResponse(plan.checksums.path,'http/checksum-response.original.json',plan.checksums.url,plan.checksums.bytes);need(checksum.body.length===plan.checksums.bytes&&SHA(checksum.body)===plan.checksums.sha256,'official checksums identity');const checksums=checksum.reference;
 let executableBytes:Buffer;
 if(plan.platform==='darwin'){
  executableBytes=await readVerifierZip(downloaded.body,plan.archive.member,plan.executable.bytes,check);
 }else{
  const raw=gunzipSync(downloaded.body,{maxOutputLength:64*1024**2});
  check();
  const entries=parseTar(raw,{expandedBytes:64*1024**2,members:10000,gnuLongNames:true});
  const matches=entries.filter((row:any)=>row.path===plan.archive.member);
  need(matches.length===1&&matches[0].type==='file','reviewed archive executable member');
  executableBytes=matches[0].content;
 }
 need(executableBytes.length===plan.executable.bytes&&SHA(executableBytes)===plan.executable.sha256,'reviewed archive executable identity');
 const executable=save(plan.executable.path,executableBytes);chmodSync(path.join(out,plan.executable.path),0o500);
 assertRequest();const receipt={schemaVersion:1,kind:'reviewed-notice-attestation-verifier-originals',plan,archive,executable,trustedRoot,checksums,acquisitionOriginals:[releaseRef,release.headerRef,release.responseRef,downloaded.headerRef,assetRef,checksum.headerRef,checksum.responseRef],request:requestRef,chargedBytesBeforeReceipt:charged,authority:false};save('acquisition.original.json',Buffer.from(JSON.stringify(receipt)+'\n'));return receipt;
}
if(import.meta.main){const args=process.argv.slice(2);need(args.length===2,'fixed owned output/request arguments');await acquireNoticeVerifier(args[0]!,args[1]!);}
