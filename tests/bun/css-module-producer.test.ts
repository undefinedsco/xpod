import { expect, test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
const repo = path.resolve(import.meta.dir, '../..');
const base = path.join(repo, '.test-data/css-module-producer-contract');
function python(code: string) {
  mkdirSync(base, { recursive: true });
  const prelude = `import importlib.util,json,pathlib,tempfile,sys,hashlib,base64,copy,zipfile,tarfile,io\nrepo=pathlib.Path(sys.argv[1]);base=pathlib.Path(sys.argv[2])\nspec=importlib.util.spec_from_file_location('producer',repo/'scripts/css-module-producer.py');m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)\n`;
  const result = spawnSync('python3', ['-c', prelude + code, repo, base], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
}
test('CSS uses normal minimal dist chain and runtime-only installed patch check', () => {
  const rows = JSON.parse(python(`print(json.dumps(m.phase_plan(repo,base/'out','0.0.0-preview.1')))`));
  expect(rows.map((r: string[]) => r[0])).toEqual(['install','tools','client','cli','afs-client','dependency-state','pack']);
  expect(rows[5][1]).toContain('--runtime-only');
  expect(rows[6][1]).toContain('packages/xpod-css/scripts/build-package.ts');
  expect(rows[6][1]).not.toContain('--native-runtime-input');
  expect(JSON.stringify(rows)).not.toContain('build:packages');
});
test('CSS product children do not inherit GitHub tokens', () => {
  python(`env={'GH_TOKEN':'secret','GITHUB_TOKEN':'secret2','PATH':'unchanged'}
assert m.phase_environment(env)=={'PATH':'unchanged'}
`);
});

test('CSS facts require a portable preview identity and bind the original archive', () => {
  python(`with tempfile.TemporaryDirectory(dir=base) as directory:
 out=pathlib.Path(directory);stage=out/'stage';stage.mkdir();archive=out/'product.tgz';archive.write_bytes(b'fixture only')
 manifest={'name':'@undefineds.co/xpod-css','version':'0.1.0','private':True,'xpodModule':{'id':'css','platform':'any','arch':'any'}}
 records={'package.json':manifest,'provenance/compiler.json':{'compiledSources':[{'source':'src/css/main.ts'}]},'provenance/css-scoped-components.json':{},'provenance/css-resource-plan.json':{},'provenance/identity-dedup.json':{},'provenance/publication.json':{'mode':'preview','version':'0.1.0','sourceCommit':None}}
 for name,value in records.items():
  p=stage/name;p.parent.mkdir(parents=True,exist_ok=True);p.write_text(json.dumps(value))
 packed={'archive':str(archive),'sha256':m.sha_file(archive),'integrity':'sha512-'+base64.b64encode(hashlib.sha512(archive.read_bytes()).digest()).decode(),'members':1}
 facts=m.collect_facts(out,packed,'a'*40,'0.1.0')
 assert 'compiler' in facts['materials'] and 'native' not in facts['materials']
 (stage/'package.json').write_text(json.dumps(dict(manifest,name='@undefineds.co/xpod-css-linux-x64')))
 try:m.collect_facts(out,packed,'a'*40,'0.1.0')
 except ValueError:pass
 else:raise AssertionError('host-specific distribution accepted')
`);
});
