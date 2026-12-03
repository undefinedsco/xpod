import { expect, test } from 'bun:test';
import { mkdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const repo = path.resolve(import.meta.dir, '../..');
const base = path.join(repo, '.test-data/api-module-producer-contract');
function python(code: string) {
  mkdirSync(base, { recursive: true });
  const prelude = `import importlib.util,json,pathlib,tempfile,sys,hashlib,base64\nrepo=pathlib.Path(sys.argv[1]);base=pathlib.Path(sys.argv[2])\nspec=importlib.util.spec_from_file_location('producer',repo/'scripts/api-module-producer.py');m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)\n`;
  const result = spawnSync('python3', ['-c', prelude + code, repo, base], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr);
  expect(result.status).toBe(0);
  return result.stdout.trim();
}

test('normal phase plan includes real shared build prerequisites, API-owned UI build and original material gates', () => {
  const result = JSON.parse(python(`rows=m.phase_plan(repo,base/'out','0.0.0-preview.1','darwin-arm64');print(json.dumps(rows))`));
  const names = result.map((row: [string, string[]]) => row[0]);
  expect(names.indexOf('shared-packages') < names.indexOf('api-build')).toBe(true);
  // Inngest is an optional runtime download: no native input or material phase.
  expect(names).not.toContain('native-inputs');
  expect(names).not.toContain('native-material');
  expect(names.indexOf('notices') < names.indexOf('pack')).toBe(true);
  expect(result.find((row: [string]) => row[0] === 'stage')[1].slice(-2)).toEqual(['preview', '0.0.0-preview.1']);
  expect(result.flat().join(' ')).not.toContain('build:ui');
  expect(result.flat().join(' ')).not.toContain('--ignore-scripts');
});

test('PR event head and actual merge checkout remain distinct immutable fields', () => {
  python(`with tempfile.TemporaryDirectory(dir=base) as directory:
 p=pathlib.Path(directory)/'event.json';p.write_text(json.dumps({'pull_request':{'head':{'sha':'b'*40}}}))
 env={'GITHUB_REPOSITORY':'undefinedsco/xpod','GITHUB_SHA':'a'*40,'GITHUB_EVENT_NAME':'pull_request','GITHUB_EVENT_PATH':str(p),'GITHUB_RUN_ID':'42','GITHUB_RUN_ATTEMPT':'2','GITHUB_WORKFLOW_REF':'undefinedsco/xpod/.github/workflows/api-module-product.yml@refs/pull/1/merge','GITHUB_WORKFLOW_SHA':'c'*40}
 value=m.context(env,{'sha':'a'*40,'status':''});assert value['runHeadSha']=='b'*40 and value['actualCheckoutSha']=='a'*40 and value['runAttempt']==2
 for changed in [{'sha':'d'*40,'status':''},{'sha':'a'*40,'status':' M src/api/main.ts'}]:
  try:m.context(env,changed)
  except ValueError:pass
  else:raise AssertionError('wrong or dirty checkout accepted')
 env['GITHUB_WORKFLOW_SHA']=''
 try:m.context(env,{'sha':'a'*40,'status':''})
 except ValueError:pass
 else:raise AssertionError('missing workflow commit accepted')
`);
});

test('the module release workflow may produce the API, other workflows may not', () => {
  python(`with tempfile.TemporaryDirectory(dir=base) as directory:
 p=pathlib.Path(directory)/'event.json';p.write_text(json.dumps({}))
 env={'GITHUB_REPOSITORY':'undefinedsco/xpod','GITHUB_SHA':'a'*40,'GITHUB_EVENT_NAME':'workflow_dispatch','GITHUB_EVENT_PATH':str(p),'GITHUB_RUN_ID':'42','GITHUB_RUN_ATTEMPT':'1','GITHUB_WORKFLOW_SHA':'c'*40}
 for workflow in ['.github/workflows/api-module-product.yml','.github/workflows/module-release.yml']:
  value=m.context(dict(env,GITHUB_WORKFLOW_REF='undefinedsco/xpod/'+workflow+'@refs/heads/staging'),{'sha':'a'*40,'status':''});assert value['workflowPath']==workflow
 try:m.context(dict(env,GITHUB_WORKFLOW_REF='undefinedsco/xpod/.github/workflows/ci.yml@refs/heads/staging'),{'sha':'a'*40,'status':''})
 except ValueError:pass
 else:raise AssertionError('other workflow accepted')
`);
});

test('read tokens never reach any producer phase', () => {
  python(`env={'GH_TOKEN':'test-secret','GITHUB_TOKEN':'another-secret','PATH':'unchanged'}
for phase in ['install','shared-packages','api-build','stage','notices','pack']:
 value=m.phase_environment(env,phase);assert value=={'PATH':'unchanged'}
assert env['GH_TOKEN']=='test-secret'
`);
});

test('the parent fetches fixed release metadata without handing its token to the version helper', () => {
  python(`
env={'GH_TOKEN':'fixture-read-token','PATH':'unchanged'}
assert m.fetch_notice_verifier_release(repo,base,{},m.time.monotonic()+30) is None
seen=[]
def version(args,**kwargs):
 assert kwargs['env']=={'PATH':'unchanged'}
 assert 'reviewedNoticeVerifierPlan' in args[-1]
 return '2.102.0\\n'
m.subprocess.check_output=version
class Response:
 status=200
 def __enter__(self):return self
 def __exit__(self,*args):pass
 def getheader(self,name):return {'Content-Type':'application/json','Content-Length':'2'}.get(name)
 def read(self,limit):
  assert limit==512*1024+1
  return b'{}'
class Connection:
 def __init__(self,host,timeout):
  assert host=='api.github.com' and timeout==15
 def request(self,method,path,headers):
  assert method=='GET' and path=='/repos/cli/cli/releases/tags/v2.102.0'
  assert headers['Authorization']=='Bearer fixture-read-token'
  seen.append('request')
 def getresponse(self):return Response()
 def close(self):seen.append('close')
m.http.client.HTTPSConnection=Connection
with tempfile.TemporaryDirectory(dir=base) as root:
 d=pathlib.Path(root)
 result=m.fetch_notice_verifier_release(repo,d,env,m.time.monotonic()+30)
 assert result['sha256']==hashlib.sha256(b'{}').hexdigest()
 assert result['bytes']==2 and result['contentLength']=='2' and result['status']==200
 assert 'fixture-read-token' not in json.dumps(result)
 assert (d/'notice-verifier-release-metadata.original.json').read_bytes()==b'{}'
 assert seen==['request','close']
`);
});

test('the CLI keeps its read token out of inherited preflight environments', () => {
  python(`
import os
os.environ['GH_TOKEN']='fixture-read-token'
os.environ['GITHUB_TOKEN']='fixture-secondary-token'
def produce(*args,**kwargs):
 assert kwargs['environment']['GH_TOKEN']=='fixture-read-token'
 assert kwargs['environment']['GITHUB_TOKEN']=='fixture-secondary-token'
 assert 'GH_TOKEN' not in os.environ and 'GITHUB_TOKEN' not in os.environ
 return {'ok':True}
m.produce=produce
assert m.main(['--out',str(base/'unused'),'--target','linux-x64'])=={'ok':True}
`);
});

test('exit zero alone never substitutes for actual closed process and raw evidence', () => {
  python(`good={'exit':0,'signal':None,'actualWait':True,'ownedGroupAbsentAfterWait':True,'rawClosedBeforeHash':True,'resourceStop':None,'supervisorError':None,'cleanupErrors':[]}
assert m.closed_phase(good)
for delta in [{'actualWait':False},{'ownedGroupAbsentAfterWait':False},{'rawClosedBeforeHash':False},{'resourceStop':'floor'},{'exit':1},{'cleanupErrors':['failure']}]:assert not m.closed_phase(dict(good,**delta))
assert not m.closed_phase({'exit':0})
assert m.FRESH_BYTES==8*1024**3 and m.FLOOR_BYTES==2*1024**3
`);
});

test('existing supervisor closes a real tiny process and hashes its original raw output', () => {
  python(`spec=importlib.util.spec_from_file_location('supervise',repo/'scripts/agentfs-native-ci/supervise.py');s=importlib.util.module_from_spec(spec);spec.loader.exec_module(s)
with tempfile.TemporaryDirectory(dir=base) as directory:
 receipt,raw=s.run_stage('tiny',[sys.executable,'-c',"print('contract only')"],pathlib.Path(directory),repo,fresh_bytes=0,stop_bytes=0,poll_seconds=.01,timeout=5)
 assert m.closed_phase(receipt) and raw=='contract only\\n';assert receipt['rawSHA256']==m.sha_file(pathlib.Path(directory)/'tiny.raw.log')
`);
});

test('receipt facts reject missing materials, source substitution and terms drift without fabricating clearance', () => {
  python(`with tempfile.TemporaryDirectory(dir=base) as directory:
 out=pathlib.Path(directory);stage=out/'stage';stage.mkdir();archive=out/'product.tgz';archive.write_bytes(b'tiny contract bytes, not a product archive')
 packed={'archive':str(archive),'sha256':m.sha_file(archive),'integrity':'sha512-'+base64.b64encode(hashlib.sha512(archive.read_bytes()).digest()).decode(),'members':1}
 declaration={'name':'@undefineds.co/xpod-api-darwin-arm64','cliApiVersion':1};version='0.0.0-preview.1';source='a'*40
 records={'package.json':{'name':declaration['name'],'version':version,'private':True,'xpodModule':{'id':'api','platform':'darwin','arch':'arm64','cliApiVersion':1}},'provenance/source-inventory.json':{'sourceAuthority':{'sourceCommit':source,'dirty':False}},'provenance/release-status.json':{'sourceAuthority':{'sourceCommit':source,'dirty':False}},'provenance/publication.json':{'mode':'preview','version':version,'sourceCommit':None},'provenance/terms/index.json':{'status':'original-material-collection','legalClearance':False,'missingNamedOriginalTerms':[{'name':'missing-original','version':'1.0.0'}]}}
 for name,value in records.items():
  p=stage/name;p.parent.mkdir(parents=True,exist_ok=True);p.write_text(json.dumps(value))
 value=m.collect_facts(out,packed,source,version,declaration,'darwin-arm64');assert value['missingNamedOriginalTerms']==[{'name':'missing-original','version':'1.0.0'}]
 for target in ['darwin-arm64','darwin-x64','linux-arm64','linux-x64']:
  platform,arch=target.split('-');decl=dict(declaration,name='@undefineds.co/xpod-api-'+target)
  product=dict(records['package.json'],name=decl['name'],xpodModule=dict(records['package.json']['xpodModule'],platform=platform,arch=arch))
  (stage/'package.json').write_text(json.dumps(product))
  m.collect_facts(out,packed,source,version,decl,target)
 (stage/'package.json').write_text(json.dumps(records['package.json']))
 for name,delta in [('provenance/release-status.json',{'sourceAuthority':{'sourceCommit':'b'*40,'dirty':False}}),('provenance/terms/index.json',{'legalClearance':True})]:
  p=stage/name;original=p.read_bytes();p.write_text(json.dumps(dict(records[name],**delta)))
  try:m.collect_facts(out,packed,source,version,declaration,'darwin-arm64')
  except ValueError:pass
  else:raise AssertionError('drift accepted')
  p.write_bytes(original)
 (stage/'provenance/terms/index.json').unlink()
 try:m.collect_facts(out,packed,source,version,declaration,'darwin-arm64')
 except (FileNotFoundError,ValueError):pass
 else:raise AssertionError('missing original terms silently replaced')
`);
});

test('workflow keeps pilot preview permissions, triggers and separate failed diagnostics', () => {
  const source = readFileSync(path.join(repo, '.github/workflows/api-module-product.yml'), 'utf8');
  // Bun 1.4.2 supplies the YAML parser; the cold contract job needs no install.
  const parsed = spawnSync('bun', ['-e', "import {readFileSync} from 'node:fs';console.log(JSON.stringify(Bun.YAML.parse(readFileSync(process.argv[1],'utf8'))));", path.join(repo, '.github/workflows/api-module-product.yml')], { encoding: 'utf8' });
  expect(parsed.status).toBe(0);
  const workflow = JSON.parse(parsed.stdout);
  expect(workflow.on.pull_request.branches).toEqual(['staging', 'main']);
  // With neither filter, shared runtime/SDK/AI/UI/config/source changes all
  // reach this job; the YAML does not mirror a partial producer input closure.
  expect(workflow.on.pull_request.paths).toBeUndefined();
  expect(workflow.on.pull_request['paths-ignore']).toBeUndefined();
  expect(workflow.permissions).toEqual({ contents: 'read' });
  expect(source).toContain('branches: [staging, main]');
  const pullRequest = source.slice(source.indexOf('  pull_request:'), source.indexOf('  workflow_dispatch:'));
  expect(pullRequest).not.toContain('paths:');
  expect(pullRequest).not.toContain('paths-ignore:');
  expect(source).toContain('contents: read');
  expect(source).toContain('runs-on: ${{ matrix.runner }}');
  expect(source).toContain('api-module-products-${{ matrix.target }}-');
  expect(source).toContain('api-module-diagnostics-${{ matrix.target }}-');
  expect(source).not.toContain('NPM_TOKEN');
  const steps = workflow.jobs.products.steps;
  const produce = steps.find((step: { name?: string }) => step.name === 'Produce the actual API preview once');
  expect(produce.run).toContain('producer_args+=(--notice-supplement packages/xpod-api/notice-supplements)');
  const evidence = steps.find((step: { name?: string }) => step.name === 'Upload preview product and its original evidence');
  expect(evidence.with.path.split('\n')).toContain('${{ env.API_PRODUCT_ROOT }}/source-materials/');
  // Same-PR preview cancellation is the reviewed policy: it must cancel ONLY
  // pull_request runs, while push and manual dispatches stay in independent
  // groups (run_id fallback), so a staging push or a manual retry is never
  // cancelled by an unrelated PR update.
  expect(workflow.concurrency).toEqual({
    group: '${{ github.workflow }}-${{ github.event.pull_request.number || github.run_id }}',
    'cancel-in-progress': "${{ github.event_name == 'pull_request' }}",
  });
  expect(source).not.toContain('id-token: write');
  expect(source).not.toContain('workflow_call');
});

test('every declared target runs the same phase names with no Inngest phase', () => {
  const rows = JSON.parse(python(`targets=['darwin-arm64','darwin-x64','linux-arm64','linux-x64'];print(json.dumps([m.phase_plan(repo,base/'out','0.0.0-preview.1',target) for target in targets]))`));
  const names = rows.map((plan: [string][]) => plan.map(row => row[0]));
  for (const plan of names) expect(plan).toEqual(names[0]);
  expect(/inngest/iu.test(rows.flat(3).join(" "))).toBe(false);
});
