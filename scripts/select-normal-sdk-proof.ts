/** Shared normal-build-v1 cache selection.
 *
 * The Python candidate finder only extracts a retained index ZIP. This entry
 * decides whether that retained proof may be reused (docs/retire-source-registration.md §8):
 *
 * 1. Origin: the proof and main artifacts belong to one attempt of this
 *    repository's candidate workflow on staging (push or manual dispatch), and
 *    that attempt's `publish_qlever_runtime_sdk / publish` job completed the
 *    proof steps successfully. The workflow bytes are not compared with a
 *    registry: staging is protected by review and required checks.
 * 2. Bytes: the main artifact is downloaded once and must match its recorded
 *    digest and size.
 * 3. Content: the index must equal materials.json, normal-build-proof.json and
 *    the retained OCI originals in that same artifact.
 *
 * Only its output selection is consumed by the resolver.
 */
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import limits from './lib/module-artifact-limits.json';
import {inspectNormalBuildIndexSelection,NORMAL_BUILD_MODEL,normalProofArtifactName,normalMainArtifactName} from './lib/qlever-sdk-normal-selection';

const REPOSITORY='undefinedsco/xpod';
const PRODUCER_WORKFLOW='.github/workflows/candidate.yml';
const PRODUCER_JOB='publish_qlever_runtime_sdk / publish';
const PRODUCER_STEPS=['Resolve the QLever build inputs identity','Capture normal SDK build proof and originals','Upload the exact normal SDK build proof'];
const MEMBER_PATH=/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/u;

const sha=(body:Buffer)=>createHash('sha256').update(body).digest('hex');
const need=(value:unknown,why:string):asserts value=>{if(!value)throw Error('normal SDK selection: '+why);};
const positive=(value:unknown):value is number=>Number.isSafeInteger(value)&&Number(value)>0;
export function normalSelectionArguments(argv:readonly string[]){
 const names=['candidate','out','acquisition'];const values=new Map<string,string>();
 for(let index=0;index<argv.length;index+=2){const name=argv[index]?.replace(/^--/u,'');if(!name||argv[index]!==`--${name}`||!names.includes(name)||values.has(name)||!argv[index+1])throw Error('Exact normal selection arguments required');values.set(name,argv[index+1]!);}
 if(values.size!==names.length)throw Error('Complete normal selection arguments required');
 return {candidate:path.resolve(values.get('candidate')!),out:path.resolve(values.get('out')!),acquisition:path.resolve(values.get('acquisition')!)};
}
function writeOutputs(values:Record<string,string|number>){const target=process.env.GITHUB_OUTPUT;if(!target)return;fs.appendFileSync(target,Object.entries(values).map(([key,value])=>`${key}=${value}\n`).join(''));}

function githubApi(token:string){
 return async(relative:string):Promise<any>=>{
  const response=await fetch(`https://api.github.com/repos/${REPOSITORY}/${relative}`,{redirect:'error',signal:AbortSignal.timeout(30_000),
   headers:{Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28',Authorization:'Bearer '+token}});
  need(response.status===200,`GitHub metadata request failed (${response.status}): ${relative}`);
  return response.json();
 };
}

/** The proof and main artifacts come from one reviewed SDK publish job on staging. */
async function verifyProofOrigin(api:(relative:string)=>Promise<any>,sdk:{sourceSha:string;runHeadSha:string;runId:number;runAttempt:number},
 artifacts:readonly {id:number;digest:string;name:string}[]){
 const run=await api(`actions/runs/${sdk.runId}/attempts/${sdk.runAttempt}`);
 need(run.id===sdk.runId&&run.run_attempt===sdk.runAttempt,'producer run identity differs');
 need(run.repository?.full_name===REPOSITORY&&run.head_repository?.full_name===REPOSITORY,'producer run is not this repository');
 need(typeof run.path==='string'&&run.path.split('@')[0]===PRODUCER_WORKFLOW,'producer run is not the candidate workflow');
 need(['push','workflow_dispatch'].includes(run.event)&&run.head_branch==='staging','producer run is not a staging candidate');
 need(run.head_sha===sdk.runHeadSha,'producer run head differs from the proof');
 const jobs=(await api(`actions/runs/${sdk.runId}/attempts/${sdk.runAttempt}/jobs?per_page=100`)).jobs;
 const job=Array.isArray(jobs)?jobs.filter((row:any)=>row.name===PRODUCER_JOB):[];
 need(job.length===1,'producer SDK publish job missing');
 for(const name of PRODUCER_STEPS){
  const step=job[0].steps?.find((row:any)=>row.name===name);
  need(step?.status==='completed'&&step.conclusion==='success','producer step did not succeed: '+name);
 }
 for(const expected of artifacts){
  const artifact=await api(`actions/artifacts/${expected.id}`);
  need(artifact.id===expected.id&&artifact.name===expected.name,'artifact name differs: '+expected.name);
  need(artifact.workflow_run?.id===sdk.runId,'artifact belongs to another run: '+expected.name);
  // An expired artifact is unreachable (the workflow rebuilds); a different digest is not.
  need(artifact.expired===false,'retained artifact expired: '+expected.name);
  need(artifact.digest==='sha256:'+expected.digest,'artifact digest differs: '+expected.name);
 }
}

/** Download the main artifact once; its bytes must equal the recorded digest. */
async function downloadArtifact(token:string,artifactId:number,digest:string,destination:string):Promise<void>{
 let url=`https://api.github.com/repos/${REPOSITORY}/actions/artifacts/${artifactId}/zip`;
 const signal=AbortSignal.timeout(5*60_000);
 let response:Response|undefined;
 for(let redirects=0;redirects<=3;redirects++){
  const github=new URL(url).hostname==='api.github.com';
  response=await fetch(url,{redirect:'manual',signal,headers:github?{Accept:'application/vnd.github+json',Authorization:'Bearer '+token}:{}});
  if(![301,302,303,307,308].includes(response.status))break;
  const location=response.headers.get('location');await response.body?.cancel();
  need(location&&redirects<3,'artifact redirect invalid');
  const next=new URL(location!,url);need(next.protocol==='https:','artifact redirect is not HTTPS');url=next.href;
 }
 need(response?.status===200,'artifact download failed');
 const bytes=Buffer.from(await response!.arrayBuffer());
 need(bytes.length<=limits.shardBytes&&sha(bytes)===digest,'downloaded artifact digest/size mismatch');
 fs.writeFileSync(destination,bytes,{flag:'wx',mode:0o600});
}

/** Extract a downloaded artifact after checking every member path, then index it. */
function extractArtifact(archive:string,directory:string){
 const listed=spawnSync('unzip',['-Z1',archive],{encoding:'utf8',maxBuffer:16*1024**2});
 need(listed.status===0,'artifact ZIP listing failed');
 const names=listed.stdout.split('\n').filter(Boolean);
 need(names.length>0&&names.length<=limits.members,'artifact member count out of bounds');
 for(const name of names)need(MEMBER_PATH.test(name)&&!name.split('/').some(part=>part==='.'||part==='..'),'unsafe artifact member path: '+name);
 need(spawnSync('unzip',['-q','-o',archive,'-d',directory]).status===0,'artifact ZIP extraction failed');
 const members=names.filter(name=>!name.endsWith('/')).map(name=>{
  const bytes=fs.readFileSync(path.join(directory,name));return {path:name,bytes:bytes.length,sha256:sha(bytes)};
 });
 const readOriginal=(name:string,maximum:number)=>{
  need(members.some(row=>row.path===name),'artifact member missing: '+name);
  const bytes=fs.readFileSync(path.join(directory,name));need(bytes.length<=maximum,'artifact member exceeds its bound: '+name);return bytes;
 };
 return {members,readOriginal};
}

export async function selectNormalSdkProof(argv:readonly string[]){
 const args=normalSelectionArguments(argv);
 const token=process.env.GH_TOKEN??process.env.GITHUB_TOKEN;need(token,'GITHUB_TOKEN required');
 const candidate=JSON.parse(fs.readFileSync(args.candidate,'utf8'));
 need(candidate?.schemaVersion===1&&candidate.kind==='qlever-sdk-normal-candidate'&&typeof candidate.inputHash==='string'&&/^[a-f0-9]{64}$/u.test(candidate.inputHash),'candidate index envelope differs');
 const index=candidate.index,proofArtifact=candidate.proofArtifact;
 need(index&&index.model===NORMAL_BUILD_MODEL&&index.inputHash===candidate.inputHash,'candidate index model/input differs');
 const sdk=index.sdk,artifact=index.artifact;
 need(sdk&&/^[a-f0-9]{40}$/u.test(sdk.sourceSha)&&/^[a-f0-9]{40}$/u.test(sdk.runHeadSha)&&positive(sdk.runId)&&positive(sdk.runAttempt),'candidate SDK origin tuple differs');
 need(artifact&&positive(artifact.id)&&/^[a-f0-9]{64}$/u.test(artifact.digest)&&artifact.master?.path==='materials.json'&&positive(artifact.master.bytes)&&/^[a-f0-9]{64}$/u.test(artifact.master.sha256),'candidate main artifact tuple differs');
 need(proofArtifact&&positive(proofArtifact.id)&&/^[a-f0-9]{64}$/u.test(proofArtifact.digest),'candidate proof artifact tuple differs');
 const expectedProofName=normalProofArtifactName(index.sdkProfile,index.target,index.inputHash);
 need(proofArtifact.name===expectedProofName,'candidate proof artifact name differs');
 const expectedMainName=normalMainArtifactName(index.target,sdk);
 const stage=(name:string)=>console.error(`normal SDK selection: ${name} ${new Date().toISOString()}`);
 stage('verifying the producer run origin');
 await verifyProofOrigin(githubApi(token),sdk,[{id:artifact.id,digest:artifact.digest,name:expectedMainName},
  {id:proofArtifact.id,digest:proofArtifact.digest,name:expectedProofName}]);
 need(fs.existsSync(path.dirname(args.acquisition)),'acquisition parent must exist');
 fs.mkdirSync(args.acquisition,{mode:0o700});
 try{
  stage('downloading the main artifact');
  const archive=path.join(args.acquisition,'artifact.zip');
  await downloadArtifact(token,artifact.id,artifact.digest,archive);
  stage('validating the downloaded materials');
  const view=extractArtifact(archive,path.join(args.acquisition,'members'));
  const masterMember=view.members.find(row=>row.path==='materials.json');
  need(masterMember,'actual main artifact materials.json missing');
  need(masterMember.bytes===artifact.master.bytes&&masterMember.sha256===artifact.master.sha256,'actual main artifact master tuple differs from index');
  const masterBytes=view.readOriginal('materials.json',8*1024**2);
  const proofMember=view.members.find(row=>row.path===index.proof?.path);
  need(proofMember,'actual main artifact normal proof member missing');
  const proofBytes=view.readOriginal(proofMember.path,4*1024**2);
  const checked=inspectNormalBuildIndexSelection({index,masterBytes,master:JSON.parse(masterBytes.toString()),proofBytes,proof:JSON.parse(proofBytes.toString()),members:view.members,
   readOriginal:view.readOriginal});
  const selection={schemaVersion:1,kind:'qlever-sdk-normal-selection',model:NORMAL_BUILD_MODEL,verified:true,
   inputHash:checked.inputHash,image:checked.image,sdk:checked.sdk,artifact:checked.artifact,
   proofArtifact:{id:proofArtifact.id,name:expectedProofName,digest:proofArtifact.digest},mainArtifactName:expectedMainName};
  fs.writeFileSync(args.out,JSON.stringify(selection,null,2)+'\n',{flag:'wx',mode:0o600});
  writeOutputs({found:'true',selection_path:args.out,image:checked.image.referenceByDigest,source_sha:checked.sdk.sourceSha,
   run_head_sha:checked.sdk.runHeadSha,run_id:checked.sdk.runId,run_attempt:checked.sdk.runAttempt,
   artifact_id:checked.artifact.id,artifact_digest:checked.artifact.digest,master_bytes:checked.artifact.master.bytes,
   master_sha256:checked.artifact.master.sha256,input_hash:checked.inputHash});
  stage('selected');
  return selection;
 }finally{
  fs.rmSync(args.acquisition,{recursive:true,force:true});
 }
}
if(import.meta.main){selectNormalSdkProof(process.argv.slice(2)).catch(error=>{console.error((error as Error).message);process.exitCode=1;});}
