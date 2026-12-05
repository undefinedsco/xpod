import {test,expect} from 'bun:test';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,readFileSync} from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {noticeVerifierRequired,acquireNoticeVerifier} from '../../scripts/lib/acquire-notice-verifier';
import {reviewedNoticeVerifierPlan,noticeVerifierReceiptOriginals,verifyNoticeVerifierHttpOriginals} from '../../scripts/lib/notice-source-attestation';
const hash=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
function receipt(){const plan=reviewedNoticeVerifierPlan('linux','arm64'),ref=(pin:any)=>({path:pin.path,bytes:pin.bytes,sha256:pin.sha256}),rows=['http/release-metadata.original.json','http/release-response.headers.original.json','http/release-response.original.json','http/asset-response.headers.original.json','http/asset-response.original.json','http/checksum-response.headers.original.json','http/checksum-response.original.json'].map(name=>({path:name,bytes:2,sha256:hash(Buffer.from('{}'))}));const value={schemaVersion:1,kind:'reviewed-notice-attestation-verifier-originals',authority:false,plan,archive:ref(plan.archive),executable:ref(plan.executable),trustedRoot:ref(plan.trustedRoot),checksums:ref(plan.checksums),acquisitionOriginals:rows,request:{path:'request.original.json',bytes:2,sha256:hash(Buffer.from('{}'))},chargedBytesBeforeReceipt:0};value.chargedBytesBeforeReceipt=[value.archive,value.executable,value.trustedRoot,value.checksums,...rows,value.request].reduce((sum,row)=>sum+row.bytes,0);return value;}
test('immutable supplementary attestation alone adds the tool requirement',()=>{expect(noticeVerifierRequired({schemaVersion:1,entries:[]})).toBe(false);expect(noticeVerifierRequired({schemaVersion:1,entries:[{sourceOriginals:{archive:{}}}]})).toBe(false);expect(noticeVerifierRequired({schemaVersion:1,entries:[{sourceOriginals:{attestation:{verificationResult:true}}}]})).toBe(true);expect(()=>noticeVerifierRequired({entries:[]})).toThrow();});
test('receipt projects one whole tuple, every HTTP original and a shared parent request',()=>{const value=receipt();expect(noticeVerifierReceiptOriginals(value,'linux','arm64').originals.length).toBe(12);for(const change of [(v:any)=>v.executable.sha256='0'.repeat(64),(v:any)=>v.plan.archive.sha256='0'.repeat(64),(v:any)=>v.acquisitionOriginals.pop(),(v:any)=>v.request.path='../request',(v:any)=>v.chargedBytesBeforeReceipt++,(v:any)=>v.authority=true]){const wrong=JSON.parse(JSON.stringify(value));change(wrong);expect(()=>noticeVerifierReceiptOriginals(wrong,'linux','arm64')).toThrow();}expect(()=>noticeVerifierReceiptOriginals(value,'linux','x64')).toThrow();});
test('malformed or already expired parent requests refuse before any HTTP or output creation',async()=>{const parent=path.resolve(import.meta.dir,'../../.test-data/notice-verifier-acquisition-tests');mkdirSync(parent,{recursive:true});const root=mkdtempSync(path.join(parent,'case-'));try{for(const request of [{schemaVersion:1},{schemaVersion:1,deadlineUnixSeconds:1,ceilingBytes:64*1024**2,supplements:['/source/supplement']}]){const file=path.join(root,'request.json');writeFileSync(file,JSON.stringify(request));let rejected=false;try{await acquireNoticeVerifier(path.join(root,'tools'),file);}catch{rejected=true;}expect(rejected).toBe(true);}}finally{rmSync(root,{recursive:true,force:true});}});

test('pure HTTP projection binds exact official release metadata, response bodies and checksum without issuing authority',()=>{
 const v=receipt(),plan=v.plan,body=new Map<string,Buffer>();body.set('http/release-metadata.original.json',readFileSync(new URL('../fixtures/notice-verifier/release-v2.102.0.original.json',import.meta.url)));body.set(plan.checksums.path,readFileSync(new URL('../fixtures/notice-verifier/checksums-v2.102.0.original.txt',import.meta.url)));
 const setResponses=()=>{for(const [name,url,ref]of [['http/release-response.original.json','https://api.github.com/repos/cli/cli/releases/tags/v'+plan.version,{path:'http/release-metadata.original.json',bytes:body.get('http/release-metadata.original.json')!.length,sha256:hash(body.get('http/release-metadata.original.json')!)}],['http/asset-response.original.json',plan.archive.url,v.archive],['http/checksum-response.original.json',plan.checksums.url,v.checksums]] as const){const headers={url,status:200,contentType:null,contentLength:null};body.set(name.replace('.original.json','.headers.original.json'),Buffer.from(JSON.stringify(headers)));body.set(name,Buffer.from(JSON.stringify({...headers,body:ref})));}};
 const seal=()=>{v.acquisitionOriginals=v.acquisitionOriginals.map(row=>({path:row.path,bytes:body.get(row.path)!.length,sha256:hash(body.get(row.path)!)}));v.chargedBytesBeforeReceipt=[v.archive,v.executable,v.trustedRoot,v.checksums,...v.acquisitionOriginals,v.request].reduce((sum,row)=>sum+row.bytes,0);};setResponses();seal();const read=(name:string)=>body.get(name)!;
 expect(verifyNoticeVerifierHttpOriginals(v,read,'linux','arm64').length).toBe(12);expect(v.authority).toBe(false);
 const response=body.get('http/asset-response.original.json')!;body.set('http/asset-response.original.json',Buffer.from(JSON.stringify({url:plan.archive.url,status:200,body:{...v.archive,sha256:'0'.repeat(64)}})));seal();expect(()=>verifyNoticeVerifierHttpOriginals(v,read,'linux','arm64')).toThrow('HTTP/body');body.set('http/asset-response.original.json',response);
 const metadata=JSON.parse(body.get('http/release-metadata.original.json')!.toString());metadata.assets.push(metadata.assets.find((row:any)=>row.browser_download_url===plan.archive.url));body.set('http/release-metadata.original.json',Buffer.from(JSON.stringify(metadata)));setResponses();seal();expect(()=>verifyNoticeVerifierHttpOriginals(v,read,'linux','arm64')).toThrow('release identity');
});

test('missing immutable attestation and root refuse before HTTP',async()=>{
 const parent=path.resolve(import.meta.dir,'../../.test-data/notice-verifier-acquisition-tests');mkdirSync(parent,{recursive:true});const root=mkdtempSync(path.join(parent,'preflight-')),supplement=path.join(root,'supplement');mkdirSync(supplement);let calls=0;const previous=globalThis.fetch;
 globalThis.fetch=(async()=>{calls++;throw new Error('unexpected HTTP');}) as typeof fetch;
 try{for(const index of [{schemaVersion:1,entries:[]},{schemaVersion:1,entries:[{sourceOriginals:{attestation:{trustedRoot:{path:'missing-root',bytes:1,sha256:'0'.repeat(64)}}}}]}]){writeFileSync(path.join(supplement,'index.json'),JSON.stringify(index));const request=path.join(root,'request.json');writeFileSync(request,JSON.stringify({schemaVersion:1,deadlineUnixSeconds:Date.now()/1000+30,ceilingBytes:64*1024**2,supplements:[supplement]}));let rejected=false;try{await acquireNoticeVerifier(path.join(root,'tools'),request);}catch{rejected=true;}expect(rejected).toBe(true);expect(calls).toBe(0);}}
 finally{globalThis.fetch=previous;rmSync(root,{recursive:true,force:true});}
});

test('retains the bound parent metadata and makes only the independent asset request', async () => {
  const parent = path.resolve(import.meta.dir, '../../.test-data/notice-verifier-acquisition-tests');
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(path.join(parent, 'parent-metadata-'));
  const plan = reviewedNoticeVerifierPlan();
  const supplements = path.resolve(import.meta.dir, '../../packages/xpod-api/notice-supplements');
  const fixture = readFileSync(new URL('../fixtures/notice-verifier/release-v2.102.0.original.json', import.meta.url));
  const metadata = { url: 'https://api.github.com/repos/cli/cli/releases/tags/v' + plan.version,
    status: 200, contentType: 'application/json', contentLength: String(fixture.length),
    bytes: fixture.length, sha256: hash(fixture) };
  const requestPath = path.join(root, 'request.json');
  const writeRequest = (releaseMetadata: typeof metadata) => writeFileSync(requestPath, JSON.stringify({
    schemaVersion: 1, deadlineUnixSeconds: Date.now() / 1000 + 15, ceilingBytes: 64 * 1024 ** 2,
    supplements: [supplements], releaseMetadata,
  }));
  const previous = globalThis.fetch;
  const requested: string[] = [];
  globalThis.fetch = (async input => {
    requested.push(String(input));
    throw new Error('stop before archive download');
  }) as typeof fetch;
  try {
    writeFileSync(path.join(root, 'notice-verifier-release-metadata.original.json'), fixture);
    writeRequest({ ...metadata, sha256: '0'.repeat(64) });
    await expect(acquireNoticeVerifier(path.join(root, 'invalid'), requestPath)).rejects.toThrow('parent metadata body differs');
    expect(requested).toEqual([]);

    writeRequest(metadata);
    const out = path.join(root, 'valid');
    await expect(acquireNoticeVerifier(out, requestPath)).rejects.toThrow('stop before archive download');
    expect(requested).toEqual([plan.archive.url]);
    expect(readFileSync(path.join(out, 'http/release-metadata.original.json'))).toEqual(fixture);
    const retainedResponse = JSON.parse(readFileSync(path.join(out, 'http/release-response.original.json'), 'utf8'));
    expect(retainedResponse.body.sha256).toBe(metadata.sha256);
    expect(retainedResponse.url).toBe(metadata.url);
  } finally {
    globalThis.fetch = previous;
    rmSync(root, { recursive: true, force: true });
  }
});
