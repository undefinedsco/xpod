import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {posix} from 'node:path';
import {derivedSourceView,assertDerivedSourceCurrent} from './source-context';
import {assertCollectedNativeOriginalMembersCurrent} from './native-original-collector';
import limits from '../module-artifact-limits.json';
import gates from '../../../qlever/normal-sdk-gates.json';
import {NORMAL_BUILD_MODEL,NORMAL_BUILD_PENDING,normalProofArtifactName,normalMainArtifactName,inspectNormalBuildSdkMasterBinding,inspectNormalBuildIndexSelection} from '../qlever-sdk-normal-selection';
import {need,type Member,type NormalReference} from '../qlever-sdk-normal-selection';
export {NORMAL_BUILD_MODEL,NORMAL_BUILD_PENDING,normalProofArtifactName,normalMainArtifactName,inspectNormalBuildSdkMasterBinding,inspectNormalBuildIndexSelection};
const sha=(body:Buffer)=>createHash('sha256').update(body).digest('hex');
/** Data-only recording reader used by the ONCE full binding so the admission can
 * later re-assert exactly the members that binding consumed. It issues nothing: it
 * only forwards to the caller's reader and records the artifact-relative path. */
function recordingNormalBuildReader(readOriginal:(path:string,maximum:number)=>Buffer){
 const consumed=new Set<string>();
 return Object.freeze({
  consumed:()=>Object.freeze([...consumed]),
  readOriginal:(path:string,maximum:number)=>{
   const bytes=readOriginal(path,maximum);consumed.add(path);return bytes;
  },
 });
}

/** One immutable normal-build snapshot plus a no-read current check.
 *
 * The full inspector runs ONCE here. `assertCurrent` re-runs only the caller's
 * supplied custody/source/member checks, so repeated admission checks cannot spend
 * original range budget. It issues no capability and admits no caller object: the
 * operational admission binds the callbacks to its own issued handles. */
export function createNormalBuildCurrentCheck(input:{
 master:any; reference:NormalReference; runHeadSha:string; members:readonly Member[];
 readOriginal:(path:string,maximum:number)=>Buffer;
 assertOriginalsHandle:()=>void; assertSourceCurrent:()=>void; assertMembersCurrent:(names:readonly string[])=>void;
}){
 const recorder=recordingNormalBuildReader(input.readOriginal);
 const checked=inspectNormalBuildSdkMasterBinding({master:input.master,reference:input.reference,
  runHeadSha:input.runHeadSha,members:input.members,readOriginal:recorder.readOriginal});
 // The master is read by the caller, so it belongs to the consumed set too.
 const consumedMembers=Object.freeze([...new Set<string>([input.reference.master.path,...recorder.consumed()])]);
 const assertCurrent=()=>{
  input.assertOriginalsHandle();
  input.assertSourceCurrent();
  input.assertMembersCurrent(consumedMembers);
 };
 return Object.freeze({checked,consumedMembers,assertCurrent});
}

/** Operational admission for one issued normal-build-v1 SDK capability. */
export async function observeQleverSdkNormalBuildAdmission(input:{sdkOriginals:unknown;source:unknown}){
 const {qleverSdkOriginalsView}=await import('./qlever-sdk-originals');
 const sdkValue=qleverSdkOriginalsView(input.sdkOriginals);if(!sdkValue)throw Error('SDK normal-build-v1: issued related SDK originals required');const sdk=sdkValue;
 const source=derivedSourceView(input.source);if(!source)throw Error('SDK normal-build-v1: same immutable app source required');
 const masterRaw=sdk.readOriginal(sdk.masterReference.path,8*1024**2);
 need(masterRaw.length===sdk.masterReference.bytes&&sha(masterRaw)===sdk.masterReference.sha256,'SDK master custody changed');
 const master=JSON.parse(masterRaw.toString());
 need(master.kind==='qlever-linux-sdk-originals'&&master.identity?.target===sdk.originFacts.target
  &&master.identity?.sdkProfile===sdk.sdkProfile&&master.identity?.sourceSha===sdk.originFacts.sourceSha
  &&master.identity?.runId===sdk.originFacts.runId&&master.identity?.runAttempt===sdk.originFacts.runAttempt
  &&master.identity?.runHeadSha===sdk.originFacts.runHeadSha,'SDK master/origin build tuple differs');
 need(sdk.originFacts.workflowPath==='.github/workflows/candidate.yml','normal SDK origin must come from the candidate workflow');
 const reference:NormalReference={sdkBuildExecutionModel:NORMAL_BUILD_MODEL,sdkImageReferenceByDigest:master.image.referenceByDigest,master:sdk.masterReference};
 // ONE full binding over the verified immutable bytes; later checks read nothing.
 const snapshot=createNormalBuildCurrentCheck({
  master,reference,runHeadSha:sdk.originFacts.runHeadSha,members:sdk.members,
  readOriginal:(name,maximum)=>sdk.readOriginal(name,maximum),
  assertOriginalsHandle:()=>{
   if(qleverSdkOriginalsView(input.sdkOriginals)!==sdk)throw Error('SDK normal-build-v1: SDK normal-build originals custody changed');
  },
  assertSourceCurrent:()=>assertDerivedSourceCurrent(input.source),
  assertMembersCurrent:(names)=>assertCollectedNativeOriginalMembersCurrent(input.sdkOriginals,names),
 });
 const checked=snapshot.checked;
 const assertCurrent=snapshot.assertCurrent;
 assertCurrent();
 const facts:Readonly<Record<string,unknown>>=Object.freeze({
  sdkBuildExecutionModel:NORMAL_BUILD_MODEL,
  sdkNormalBuildAdmissionVerified:true,
  sdkNormalBuildInputHash:checked.normal.inputHash,
  sdkNormalBuildImageDigest:checked.proof.image.referenceByDigest,
  sdkNormalBuildGateNames:Object.freeze(checked.normal.gates.map((row:any)=>row.name)),
  sdkConfigureCompileClosedExecutionVerified:false,
  sdkSyscallSourceReadInventoryVerified:false,
  sdkGeneratedInputCausalityVerified:false,
  sdkToolchainExecutionLifetimeVerified:false,
  sdkKernelReadOnlyEnforcementVerified:false,
  sdkSourceCompletenessVerified:false,
  sdkSourceAdmissionScope:('normal-build-v1 binds an exact canonical input identity, immutable OCI image, retained '
   +'GitHub artifact origin and actual linked/smoke receipts. It does NOT prove syscall source reads, '
   +'generated-input causality, toolchain execution lifetime or kernel read-only enforcement.'),
  sdkSourceProvenanceNonClaims:Object.freeze(['syscall-reads','generated-input-causality','toolchain-lifetime','kernel-read-only']),
 });
 const result=Object.freeze({verified:true as const,model:NORMAL_BUILD_MODEL,facts,pending:Object.freeze([]) as readonly string[],assertCurrent});
 return result;
}
