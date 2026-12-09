import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
it('verifies real no-delta Git PACK/root-tree/preimages and rejects changed or incomplete bindings', () => {
  const parent = path.resolve('.test-data/sdk-git-source-bindings'); mkdirSync(parent, {recursive: true}); const root = mkdtempSync(path.join(parent, 'actual-'));
  try {
    const program = String.raw`
import base64,hashlib,importlib.util,io,json,pathlib,subprocess,sys,shutil,time,zipfile
root=pathlib.Path(sys.argv[1]);spec=importlib.util.spec_from_file_location('bindings',sys.argv[2]);m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
def git(*args,data=None):return subprocess.check_output(['git',*args],cwd=root,input=data,stderr=subprocess.PIPE)
git('init','-q');git('config','user.name','Fixture');git('config','user.email','fixture@example.invalid')
(root/'sub').mkdir();(root/'sub/input').write_bytes(b'actual source\n');(root/'empty').write_bytes(b'');(root/'large').write_bytes(bytes(range(256))*1500);(root/'alias').symlink_to('sub/input')
git('add','sub/input','empty','alias','large');git('commit','-qm','tiny original')
commit=git('rev-parse','HEAD').decode().strip();root_tree=git('rev-parse','HEAD^{tree}').decode().strip();listing=git('ls-tree','-r','-t','-z','--full-tree',commit)
ids=[commit,root_tree];inventory=[]
for item in listing.split(b'\0'):
 if not item:continue
 header,name=item.split(b'\t',1);mode,kind,oid=header.decode().split();ids.append(oid)
 if kind=='blob':
  raw=git('cat-file','blob',oid);row=dict(path=name.decode(),mode=mode,blobOid=oid,bytes=len(raw),sha256=hashlib.sha256(raw).hexdigest())
  if mode=='120000':row['readlinkBase64']=base64.b64encode(raw).decode()
  inventory.append(row)
ids=list(dict.fromkeys(ids));pack=git('pack-objects','--stdout','--window=0','--depth=0',data=('\n'.join(ids)+'\n').encode())
def verify(p=pack,ls=listing,objects=ids,rows=inventory):return m.verify_git_originals(io.BytesIO(p),commit,ls,objects,rows,lambda:None)
result=verify();assert result['verified'] and result['rootTreeOid']==root_tree and result['files']==4
bad=[]
for label,run in [
 ('missing-root',lambda:verify(objects=[oid for oid in ids if oid!=root_tree])),
 ('changed-listing',lambda:verify(ls=listing.replace(b'sub/input',b'sub/other'))),
 ('wrong-preimage',lambda:verify(rows=[dict(row,sha256='0'*64) for row in inventory])),
 ('missing-path',lambda:verify(rows=inventory[:-1])),
 ('changed-readlink',lambda:verify(rows=[dict(row,readlinkBase64='AAAA') if row['mode']=='120000' else row for row in inventory])),
 ('pack-checksum',lambda:verify(p=pack[:-1]+bytes([pack[-1]^1]))),
 ('trailing-data',lambda:verify(p=pack+b'x')),
 ('delta-type',lambda:verify(p=pack[:12]+bytes([(pack[12]&143)|96])+pack[13:])),
]:
 try:run()
 except (ValueError,RuntimeError):bad.append(label)
 else:raise AssertionError('accepted '+label)
spec2=importlib.util.spec_from_file_location('projection',pathlib.Path(sys.argv[2]).with_name('sdk-git-patch-projection.py'));projection=importlib.util.module_from_spec(spec2);spec2.loader.exec_module(projection)
patch=b'diff --git a/sub/input b/sub/input\n--- a/sub/input\n+++ b/sub/input\n@@ -1 +1 @@\n-actual source\n+patched source\n'
original=m.verify_git_originals(io.BytesIO(pack),commit,listing,ids,inventory,lambda:None,{'sub/input'})
post=dict(schemaVersion=1,files=[dict(row) for row in inventory],addedPaths=[],deletedPaths=[])
for row in post['files']:
 if row['path']=='sub/input':row.update(blobOid=hashlib.sha1(b'blob 15\0patched source\n').hexdigest(),bytes=len(b'patched source\n'),sha256=hashlib.sha256(b'patched source\n').hexdigest())
args=[original['_retainedPreimages'],original['_prepatchRows'],[dict(name='reviewed.patch',bytes=patch)],post,shutil.which('git'),time.monotonic()+30,lambda:None]
projected=projection.project(*args);assert projected['verified']
for label,change in [('double-apply',lambda a:a.__setitem__(2,a[2]*2)),('false-post',lambda a:a[3]['files'][0].update(sha256='0'*64))]:
 import copy
 current=copy.deepcopy(args);change(current)
 try:projection.project(*current)
 except ValueError:bad.append(label)
 else:raise AssertionError('accepted '+label)
spec3=importlib.util.spec_from_file_location('observer',pathlib.Path(sys.argv[2]).with_name('sdk-git-source-observer.py'));observer=importlib.util.module_from_spec(spec3);spec3.loader.exec_module(observer)
zip_path=root/'original.zip';originals={}
def original(name,raw):
 path='inner/upstream-source/'+name;originals[path]=raw;return dict(path=path,bytes=len(raw),sha256=hashlib.sha256(raw).hexdigest())
plan=dict(addedPaths=[],deletedPaths=[],remainingMilliseconds=30000,commit=commit,rootTree=root_tree,gitExecutable=shutil.which('git'),
 treeListing=original('ls-tree.raw',listing),objectIds=original('object-ids.raw',('\n'.join(sorted(ids))+'\n').encode()),
 prepatchInventory=original('pre.json',json.dumps(dict(schemaVersion=1,files=inventory)).encode()),objectPack=original('objects.pack',pack),
 commitOriginal=original('commit.raw',git('cat-file','commit',commit)),postpatchInventory=original('post.json',json.dumps(post).encode()),
 patchSeries=original('series',b'tiny.patch\n'),reviewedSeriesBase64=base64.b64encode(b'tiny.patch\n').decode(),
 reviewedPatches=[dict(name='tiny.patch',file=original('tiny.patch',patch),base64=base64.b64encode(patch).decode())])
with zipfile.ZipFile(zip_path,'w',compression=zipfile.ZIP_DEFLATED) as z:
 for name,raw in originals.items():z.writestr(name,raw)
observed=observer.observe(str(zip_path),plan);assert observed['verified'] and observed['patchProjection']['verified']
print(json.dumps(dict(result=result,rejected=bad,projection=projected,zipObserved=observed)))
`;
    const value = JSON.parse(execFileSync('/usr/bin/python3', ['-I', '-S', '-B', '-c', program, root, path.resolve('qlever/scripts/sdk-git-source-bindings.py')], {encoding: 'utf8', timeout: 30000}));
    expect(value.result.verified).toBe(true); expect(value.result.files).toBe(4); expect(value.rejected).toHaveLength(10); expect(value.projection.verified).toBe(true); expect(value.zipObserved.patchProjection.verified).toBe(true);
  } finally { rmSync(root, {recursive: true, force: true}); }
});
it('parses every actual registered patch and replays real ordinary/timestamp header samples', () => {
  execFileSync('/usr/bin/python3', ['-I', '-B', path.resolve('qlever/scripts/verify-lock.py')], {encoding: 'utf8', timeout: 30000});
  const program = String.raw`
import hashlib,importlib.util,json,pathlib,re,shutil,sys,time
spec=importlib.util.spec_from_file_location('projection',sys.argv[1]);m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
root=pathlib.Path(sys.argv[2]);names=[name.strip() for name in (root/'series').read_text().splitlines() if name.strip()]
ordinary=0;files=0
for name in names:
 raw=(root/name).read_bytes();files+=len(m.patch_targets(raw));ordinary+=not raw.startswith(b'diff --git ')
# Historical corpus: the first 68 patches, ending with the production-only CMake
# patch, retain the reviewed corpus counts (33 ordinary, 85 target headers).
historical=names[:68]
assert len(historical)==68
assert sum(1 for name in historical if not (root/name).read_bytes().startswith(b'diff --git '))==33
assert sum(len(m.patch_targets((root/name).read_bytes())) for name in historical)==85
assert historical[-1]=='qlever-production-only-subdirectories.patch'
assert len(historical[:-1])==67 and sum(len(m.patch_targets((root/name).read_bytes())) for name in historical[:-1])==84
# The reviewed scoped S2 precompiled-headers patch is appended as the 69th and
# targets the parent CMakeLists only. That 69-patch corpus is now frozen history:
# 33 ordinary patches and 86 file headers.
frozen69=names[:69]
assert len(frozen69)==69
assert sum(1 for name in frozen69 if not (root/name).read_bytes().startswith(b'diff --git '))==33
assert sum(len(m.patch_targets((root/name).read_bytes())) for name in frozen69)==86
assert frozen69[-1]=='qlever-s2-scoped-precompiled-headers.patch'
assert m.patch_targets((root/frozen69[-1]).read_bytes())==['CMakeLists.txt']
# Preserve the completed ANTLR/PCH corpus as frozen history. Both tail
# patches of that corpus target only the parent CMakeLists.
frozen70=names[:70]
assert len(frozen70)==70
assert sum(1 for name in frozen70 if not (root/name).read_bytes().startswith(b'diff --git '))==34
assert sum(len(m.patch_targets((root/name).read_bytes())) for name in frozen70)==87
assert frozen70[-1]=='qlever-antlr-scoped-pch-and-server-pch-reuse.patch'
assert m.patch_targets((root/frozen70[-1]).read_bytes())==['CMakeLists.txt']
assert m.patch_targets((root/frozen70[-2]).read_bytes())==['CMakeLists.txt']
# Freeze the EXISTS active-graph parser patch.
assert sum(len(m.patch_targets((root/name).read_bytes())) for name in names[:71])==91
assert names[70]=='qlever-exists-inherit-active-graph.patch'
assert m.patch_targets((root/names[70]).read_bytes())==[
 'src/parser/DatasetClauses.cpp',
 'src/parser/DatasetClauses.h',
 'src/parser/sparqlParser/SparqlQleverVisitor.cpp',
 'src/parser/sparqlParser/SparqlQleverVisitor.h',
]
assert sum(len(m.patch_targets((root/name).read_bytes())) for name in names[:72])==97
assert names[71]=='qlever-distinguish-integer-datatypes.patch'
assert m.patch_targets((root/names[71]).read_bytes())==[
 'src/engine/sparqlExpressions/ConvertToDtypeConstructor.cpp',
 'src/engine/sparqlExpressions/NaryExpression.h',
 'src/engine/sparqlExpressions/SparqlExpressionValueGetters.cpp',
 'src/engine/sparqlExpressions/SparqlExpressionValueGetters.h',
 'src/index/ExportIds.cpp',
 'src/parser/sparqlParser/SparqlQleverVisitor.cpp',
]
assert sum(len(m.patch_targets((root/name).read_bytes())) for name in names[:73])==98
assert names[72]=='qlever-zero-length-default-path-constant.patch'
assert m.patch_targets((root/names[72]).read_bytes())==['src/engine/TransitivePathBase.cpp']
assert len(names)==88 and ordinary==34 and files==134
assert names[87]=='qlever-physical-graph-catalog.patch'
assert m.patch_targets((root/names[87]).read_bytes())==['src/engine/QueryPlanner.cpp']
assert names[84]=='qlever-floating-cast-result-datatypes.patch'
assert m.patch_targets((root/names[84]).read_bytes())==[
 'src/engine/sparqlExpressions/ConvertToDtypeConstructor.cpp',
 'src/engine/sparqlExpressions/NaryExpression.h',
 'src/engine/sparqlExpressions/SparqlExpressionValueGetters.cpp',
 'src/parser/sparqlParser/SparqlQleverVisitor.cpp',
]
assert names[85]=='qlever-native-numeric-aggregate-datatypes.patch'
assert m.patch_targets((root/names[85]).read_bytes())==[
 'src/engine/GroupByHashMapOptimization.cpp',
 'src/engine/GroupByHashMapOptimization.h',
 'src/engine/sparqlExpressions/AggregateExpression.cpp',
 'src/engine/sparqlExpressions/ConvertToDtypeConstructor.cpp',
 'src/engine/sparqlExpressions/SparqlExpressionValueGetters.cpp',
]
assert names[86]=='qlever-string-cast-rdf-values.patch'
assert m.patch_targets((root/names[86]).read_bytes())==[
 'src/engine/sparqlExpressions/ConvertToDtypeConstructor.cpp',
 'src/engine/sparqlExpressions/SparqlExpressionValueGetters.cpp',
 'src/engine/sparqlExpressions/SparqlExpressionValueGetters.h',
 'src/engine/sparqlExpressions/StringExpressions.cpp',
]
assert names[73]=='qlever-isnumeric-rdf-literals.patch'
assert m.patch_targets((root/names[73]).read_bytes())==[
 'src/engine/sparqlExpressions/SparqlExpressionValueGetters.cpp',
]
assert names[74]=='qlever-bind-physical-integer.patch'
assert m.patch_targets((root/names[74]).read_bytes())==['src/engine/Bind.cpp']
assert names[75]=='qlever-strlang-normalize-language-tag.patch'
assert m.patch_targets((root/names[75]).read_bytes())==['src/engine/sparqlExpressions/StringExpressions.cpp']
assert names[76]=='qlever-trailing-values-solution-modifiers.patch'
assert m.patch_targets((root/names[76]).read_bytes())==['src/engine/QueryPlanner.cpp', 'src/parser/sparqlParser/SparqlQleverVisitor.cpp', 'src/parser/sparqlParser/SparqlQleverVisitor.h']
assert names[77]=='qlever-date-getter-preserve-timezone.patch'
assert m.patch_targets((root/names[77]).read_bytes())==['src/engine/sparqlExpressions/SparqlExpressionValueGetters.cpp']
assert names[78]=='qlever-number-cast-input-rdf-types.patch'
assert m.patch_targets((root/names[78]).read_bytes())==['src/engine/sparqlExpressions/ConvertToDtypeConstructor.cpp', 'src/engine/sparqlExpressions/SparqlExpressionValueGetters.cpp']
assert names[79]=='qlever-grouped-values-direct-projection.patch'
assert m.patch_targets((root/names[79]).read_bytes())==['src/parser/ParsedQuery.cpp', 'src/parser/sparqlParser/SparqlQleverVisitor.cpp', 'src/parser/sparqlParser/SparqlQleverVisitor.h']
assert names[80]=='qlever-grouped-values-defer-expressions.patch'
assert m.patch_targets((root/names[80]).read_bytes())==['src/engine/QueryPlanner.cpp', 'src/parser/ParsedQuery.cpp', 'src/parser/ParsedQuery.h']
assert names[81]=='qlever-values-zero-column-multiplicity.patch'
assert m.patch_targets((root/names[81]).read_bytes())==['src/engine/Values.h']
assert names[82]=='qlever-grouped-values-aggregate-expressions.patch'
assert m.patch_targets((root/names[82]).read_bytes())==['src/engine/sparqlExpressions/SparqlExpressionPimpl.cpp', 'src/engine/sparqlExpressions/SparqlExpressionPimpl.h', 'src/parser/ParsedQuery.cpp', 'src/parser/SelectClause.cpp', 'src/parser/SelectClause.h']
assert names[83]=='qlever-groupby-count-distinct-star-input.patch'
assert m.patch_targets((root/names[83]).read_bytes())==['src/engine/GroupByImpl.cpp']
replayed=[]
for name in ['qlever-exists-join-test-accessor.patch','qlever-operation-physical-cancellation.patch']:
 raw=(root/name).read_bytes();lines=raw.splitlines(keepends=True);first=next(i for i,line in enumerate(lines) if line.startswith(b'@@ '));end=next((i for i in range(first+1,len(lines)) if lines[i].startswith((b'@@ ',b'diff --git ',b'--- '))),len(lines))
 sample=b''.join(lines[:end]);target=m.patch_targets(sample)[0];start=int(re.match(rb'@@ -([0-9]+)',lines[first])[1]);prefix=b'fixture-padding\n'*(start-1)
 old=prefix+b''.join(line[1:] if line[:1] in (b' ',b'-') else b'' for line in lines[first+1:end]);new=prefix+b''.join(line[1:] if line[:1] in (b' ',b'+') else b'' for line in lines[first+1:end])
 def row(data):return dict(path=target,mode='100644',bytes=len(data),sha256=hashlib.sha256(data).hexdigest(),blobOid=hashlib.sha1(('blob '+str(len(data))+'\0').encode()+data).hexdigest())
 result=m.project({target:old},{target:row(old)},[dict(name=name,bytes=sample)],dict(schemaVersion=1,files=[row(new)],addedPaths=[],deletedPaths=[]),shutil.which('git'),time.monotonic()+30,lambda:None)
 assert result['verified'];replayed.append(name)
valid=b'--- a/file\n+++ b/file\n@@ -1 +1 @@\n-old\n+new\n'
invalid=[valid.replace(b'a/file',b'/dev/null'),valid.replace(b'b/file',b'b/../outside'),valid.replace(b'b/file',b'b/other'),valid.replace(b'a/file',b'"a/file"'),b'GIT binary patch\n'+valid,b'rename from file\n'+valid,b'new file mode 100644\n'+valid,valid.replace(b'--- a/file',b'--- a/file\tunknown-timestamp')]
for raw in invalid:
 try:m.patch_targets(raw)
 except ValueError:pass
 else:raise AssertionError('accepted unsafe operator/path')
# Removed/added source text that resembles file headers stays hunk data.
assert m.patch_targets(b'--- a/file\n+++ b/file\n@@ -1,2 +1,2 @@\n--- a/evil\n+++ b/evil\n context\n')==['file']
print(json.dumps(dict(patches=len(names),ordinary=ordinary,fileHeaders=files,replayed=replayed,rejected=len(invalid))))
`;
  const value = JSON.parse(execFileSync('/usr/bin/python3', ['-I', '-S', '-B', '-c', program, path.resolve('qlever/scripts/sdk-git-patch-projection.py'), path.resolve('qlever/patches')], {encoding: 'utf8', timeout: 30000}));
  expect(value).toMatchObject({patches: 88, ordinary: 34, fileHeaders: 134, rejected: 8}); expect(value.replayed).toHaveLength(2);
});
