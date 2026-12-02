import {test,expect} from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { attachPhysicalNotices, completeLegacyBsdEntryNotice, standardWebhooksNoticeMembers, verifyPhysicalNotices } from '../../scripts/lib/physical-module-notices';
import { tar } from './candidate-service-image-output.fixture';
import {noticeAttestationBundle,noticeAttestationPolicy,verifyNoticeSourceAttestation,noticeVerifiedStatementMatches,reviewedNoticeVerifierPlan} from '../../scripts/lib/notice-source-attestation';
import {
  inspectNoticeSourceArchive, inspectNoticeGitObjectPaths, inspectPiDurableNoticeSourceArchive,
  NOTICE_SOURCE_ARCHIVE_PACKED_BYTES, PI_DURABLE_NOTICE_SOURCE_ARCHIVE_PACKED_BYTES,
} from '../../scripts/lib/notice-source-archive';
import { inspectRegistryLegalArchive } from '../../scripts/lib/independent-admission/legal-registry-originals';
import { verifyPiTuiNativeNoticeHistory } from '../../scripts/lib/pi-tui-native-notice-history';
const policy={repository:'zed-industries/codex-acp',commit:'e979e7c43f068d8e5f166fa38d201dc52ee092c5',workflow:'.github/workflows/release.yml',ref:'refs/heads/main',packageName:'@zed-industries/codex-acp',packageVersion:'0.9.5'};
test('official verification argv fixes certificate issuer, identity, source and subject algorithm',()=>{
 const argv=noticeAttestationPolicy(policy);expect(argv).toContain('https://token.actions.githubusercontent.com');expect(argv).toContain('https://github.com/zed-industries/codex-acp/.github/workflows/release.yml@refs/heads/main');expect(argv).toContain('--deny-self-hosted-runners');expect(argv).toContain('sha512');
 for(const wrong of [{repository:'../repo'},{commit:'main'},{workflow:'../../release.yml'},{ref:'refs/heads/../../main'}])expect(()=>noticeAttestationPolicy({...policy,...wrong})).toThrow();
});
test('a reusable signing workflow fixes the certificate identity independently of the trigger', () => {
 const signingWorkflow = '.github/workflows/publish.yml';
 const args = noticeAttestationPolicy({...policy, signingWorkflow});
 expect(args[args.indexOf('--cert-identity') + 1]).toBe('https://github.com/' + policy.repository + '/' + signingWorkflow + '@' + policy.ref);
 expect(args[args.indexOf('--source-ref') + 1]).toBe(policy.ref);
 expect(args[args.indexOf('--source-digest') + 1]).toBe(policy.commit);
 for (const invalid of ['../publish.yml', '.github/workflows/publish.yml@refs/heads/main', 'https://github.com/other/repo/.github/workflows/publish.yml']) {
  expect(() => noticeAttestationPolicy({...policy, signingWorkflow: invalid})).toThrow('Attestation signing workflow');
 }
});
test('only one exact SLSA bundle, no caller verification result authority',()=>{
 const row={predicateType:'https://slsa.dev/provenance/v1',bundle:{mediaType:'application/vnd.dev.sigstore.bundle.v0.3+json'}};
 expect(JSON.parse(noticeAttestationBundle(Buffer.from(JSON.stringify({attestations:[row]}))).toString()).mediaType).toBe(row.bundle.mediaType);
 for(const value of [{verificationResult:true},{attestations:[row,row]},{attestations:[]},{attestations:[{...row,bundle:{mediaType:'unknown'}}]}])expect(()=>noticeAttestationBundle(Buffer.from(JSON.stringify(value)))).toThrow();
 expect(()=>noticeAttestationBundle(Buffer.alloc(512*1024+1))).toThrow();
});
test('unreviewed roots and expired shared budget fail before ecosystem execution',()=>{
 const artifact=Buffer.from('artifact'),input={policy,artifact,integrity:'sha512-'+require('node:crypto').createHash('sha512').update(artifact).digest('base64'),response:Buffer.from('{}'),trustedRoot:Buffer.from('{}'),verifierPath:'/not-a-verifier',workRoot:import.meta.dir,remainingMilliseconds:()=>1000};
 expect(()=>verifyNoticeSourceAttestation(input)).toThrow('Reviewed TUF');
 expect(()=>verifyNoticeSourceAttestation({...input,remainingMilliseconds:()=>0})).toThrow('deadline');
 expect(()=>verifyNoticeSourceAttestation({...input,integrity:'sha512-invalid'})).toThrow('lock SRI');
});

test('authenticated statement must bind the exact source dependency, workflow and package subject',()=>{
 const artifact=Buffer.from('actual'),statement={_type:'https://in-toto.io/Statement/v1',predicateType:'https://slsa.dev/provenance/v1',subject:[{name:'pkg:npm/%40zed-industries/codex-acp@0.9.5',digest:{sha512:require('node:crypto').createHash('sha512').update(artifact).digest('hex')}}],predicate:{buildDefinition:{buildType:'https://slsa-framework.github.io/github-actions-buildtypes/workflow/v1',externalParameters:{workflow:{repository:'https://github.com/'+policy.repository,path:policy.workflow,ref:policy.ref}},resolvedDependencies:[{uri:'git+https://github.com/'+policy.repository+'@'+policy.ref,digest:{gitCommit:policy.commit}}]}}};
 expect(noticeVerifiedStatementMatches(statement,policy,artifact)).toBe(true);
 const split = {...policy, signingWorkflow: '.github/workflows/publish.yml'};
 expect(noticeVerifiedStatementMatches(statement, split, artifact)).toBe(true);
 const changedTrigger = {...split, workflow: split.signingWorkflow};
 expect(noticeVerifiedStatementMatches(statement, changedTrigger, artifact)).toBe(false);
 for(const mutate of [(v:any)=>v.subject[0].name='pkg:npm/other@0.9.5',(v:any)=>v.predicate.buildDefinition.resolvedDependencies[0].digest.gitCommit='0'.repeat(40),(v:any)=>v.predicate.buildDefinition.resolvedDependencies.push(v.predicate.buildDefinition.resolvedDependencies[0]),(v:any)=>v.predicate.buildDefinition.externalParameters.workflow.path='.github/workflows/other.yml']){const value=JSON.parse(JSON.stringify(statement));mutate(value);expect(noticeVerifiedStatementMatches(value,policy,artifact)).toBe(false);}
});

 test('normal acquisition selects one fixed whole executable archive and root tuple per actual host',()=>{
  const amd=reviewedNoticeVerifierPlan('linux','x64'),arm=reviewedNoticeVerifierPlan('linux','arm64');
  expect(amd.archive.member).toBe('gh_2.102.0_linux_amd64/bin/gh');
  expect(arm.archive.member).toBe('gh_2.102.0_linux_arm64/bin/gh');
  expect(amd.archive.sha256).toBe('bb766f710eef8ede859c18578c72c327597cd4c8a85b06001b1f3843c6019386');
  expect(arm.executable.sha256).toBe('93308395c2d296a63a662742c6366e4db413d2a4870d07bd9b84e491c065d65d');
  expect(arm.trustedRoot).toEqual(amd.trustedRoot);expect(arm.checksums).toEqual(amd.checksums);
  expect(Object.isFrozen(amd.archive)).toBe(true);
  for(const [platform,architecture]of [['darwin','ia32'],['linux','ia32'],['unknown','x64']])
   expect(()=>reviewedNoticeVerifierPlan(platform,architecture)).toThrow('No reviewed notice verifier');
 });

test('native macOS selects the pinned ZIP and exact executable for its own architecture',()=>{
 const arm=reviewedNoticeVerifierPlan('darwin','arm64');
 const intel=reviewedNoticeVerifierPlan('darwin','x64');
 expect(arm.archive.path).toBe('gh.official.zip');
 expect(arm.archive.member).toBe('gh_2.102.0_macOS_arm64/bin/gh');
 expect(intel.archive.member).toBe('gh_2.102.0_macOS_amd64/bin/gh');
 expect(arm.archive.sha256).toBe('da922c20d1792e5b2cbf375593d7a658acf034c12c84e007e71c76ef959c337e');
 expect(intel.executable.sha256).toBe('df615405bcf707c5855f22c8be477c62cd7f7af743de75c4805c2b375b3a479c');
 expect(arm.trustedRoot).toEqual(reviewedNoticeVerifierPlan('linux','arm64').trustedRoot);
});

test('release tag identity is exact for the declared package version', () => {
  const tagged = {
    repository: 'earendil-works/pi',
    commit: 'faac585884ae2c013a6b1400f3e9e77f10b34bac',
    workflow: '.github/workflows/build-binaries.yml',
    ref: 'refs/tags/v1.6.0',
    packageName: '@earendil-works/pi-durable',
    packageVersion: '1.6.0',
  };
  const args = noticeAttestationPolicy(tagged);
  expect(args[args.indexOf('--source-ref') + 1]).toBe(tagged.ref);
  expect(args[args.indexOf('--cert-identity') + 1]).toBe(
    'https://github.com/earendil-works/pi/.github/workflows/build-binaries.yml@refs/tags/v1.6.0',
  );
  for (const ref of ['refs/tags/latest', 'refs/tags/1.6.0', 'refs/tags/v1.6.1', 'refs/tags/v1.6.0/other']) {
    expect(() => noticeAttestationPolicy({ ...tagged, ref })).toThrow('Attestation source ref');
  }
  expect(() => noticeAttestationPolicy({ ...tagged, packageVersion: '1.6.0-rc..1', ref: 'refs/tags/v1.6.0-rc..1' })).toThrow('Attestation source ref');
});

test('only Pi source archives can reach the parser above the general packed limit', () => {
  const commit = 'fb0fe823539f6d04850f6e34748c01f01f212e1f';
  const intermediate = Buffer.alloc(NOTICE_SOURCE_ARCHIVE_PACKED_BYTES + 1);
  const expandedLimit = 128 * 1024 ** 2;
  expect(() => inspectNoticeSourceArchive(intermediate, commit, 'pi-' + commit + '/', expandedLimit))
    .toThrow('byte budget');
  expect(() => inspectPiDurableNoticeSourceArchive(intermediate, commit, expandedLimit))
    .toThrow('incorrect header check');
  expect(() => inspectPiDurableNoticeSourceArchive(
    Buffer.alloc(PI_DURABLE_NOTICE_SOURCE_ARCHIVE_PACKED_BYTES + 1), commit, expandedLimit,
  )).toThrow('byte budget');
});


test('compact notice paths resolve regular files through the signed commit and reject changed object bytes', () => {
  const gitObject = (type: string, bytes: Buffer) => ({
    id: createHash('sha1').update(type + ' ' + bytes.length + '\0').update(bytes).digest('hex'),
    bytes,
  });
  const treeRow = (mode: string, name: string, id: string) =>
    Buffer.concat([Buffer.from(mode + ' ' + name + '\0'), Buffer.from(id, 'hex')]);
  const makeProof = (mode: string, tamper = false) => {
    const blob = gitObject('blob', Buffer.from('original license'));
    const subtree = gitObject('tree', treeRow(mode, 'LICENSE', blob.id));
    const root = gitObject('tree', treeRow('40000', 'package', subtree.id));
    const commit = gitObject('commit', Buffer.from('tree ' + root.id + '\n\nnotice source test\n'));
    const manifest = Buffer.from(JSON.stringify({ commit: commit.id, root: root.id,
      paths: { 'package/LICENSE': { gitBlob: blob.id, bytes: blob.bytes.length,
        sha256: createHash('sha256').update(blob.bytes).digest('hex') } },
    }));
    const members = [
      tar('manifest.json', manifest),
      ...[commit, root, subtree, blob].map(object =>
        tar('objects/' + object.id, tamper && object === blob ? Buffer.from('changed license!') : object.bytes)),
    ];
    const archive = gzipSync(Buffer.concat([...members.map(member => member.subarray(0, -1024)), Buffer.alloc(1024)]));
    return { archive, commit: commit.id };
  };
  const valid = makeProof('100644');
  expect(inspectNoticeGitObjectPaths(valid.archive, valid.commit, 64 * 1024).members.get('package/LICENSE'))
    .toEqual(Buffer.from('original license'));
  expect(() => inspectNoticeGitObjectPaths(valid.archive, '0'.repeat(40), 64 * 1024)).toThrow('manifest');
  const tampered = makeProof('100644', true);
  expect(() => inspectNoticeGitObjectPaths(tampered.archive, tampered.commit, 64 * 1024)).toThrow('object hash');
  const symlink = makeProof('120000');
  expect(() => inspectNoticeGitObjectPaths(symlink.archive, symlink.commit, 64 * 1024)).toThrow('regular blob');
});

test('repository-only terms cannot clear a package carrying a Mach-O program', () => {
  const scratch = path.resolve('.test-data');
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(path.join(scratch, 'notice-mach-o-'));
  const commit = 'a'.repeat(40);
  const name = 'notice-platform-fixture';
  const version = '1.0.0';
  const manifest = { name, version, license: 'MIT' };
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value));
  const sha = (value: Buffer) => createHash('sha256').update(value).digest('hex');
  const archive = (files: Record<string, Buffer>) => gzipSync(Buffer.concat([
    ...Object.entries(files).map(([name, bytes]) => tar(name, bytes).subarray(0, -1024)),
    Buffer.alloc(1024),
  ]));
  try {
    for (const [kind, program] of [
      ['javascript', Buffer.from('export default 1;\n')],
      ['macho', Buffer.from('cffaedfe0c000001000000000200000000000000000000000000000000000000', 'hex')],
    ] as const) {
      const stage = path.join(root, kind, 'stage');
      const supplement = path.join(root, kind, 'supplement');
      const placement = 'node_modules/' + name;
      mkdirSync(path.join(stage, placement), { recursive: true });
      mkdirSync(path.join(stage, 'provenance/packages'), { recursive: true });
      mkdirSync(path.join(supplement, 'objects'), { recursive: true });
      const files = { 'package.json': encode(manifest), program };
      for (const [name, bytes] of Object.entries(files)) writeFileSync(path.join(stage, placement, name), bytes);
      writeFileSync(path.join(stage, 'provenance/packages/inventory.json'), encode({
        ...manifest, path: placement,
        files: Object.entries(files).map(([path, bytes]) => ({ path, bytes: bytes.length, sha256: sha(bytes) })),
      }));
      const release = archive({ 'package/package.json': files['package.json'], 'package/program': program });
      const integrity = 'sha512-' + createHash('sha512').update(release).digest('base64');
      const repository = 'https://github.com/fixture/notice-platform-fixture';
      const archiveUrl = 'https://registry.npmjs.org/' + name + '/-/' + name + '-' + version + '.tgz';
      const keep = (filename: string, bytes: Buffer) => {
        writeFileSync(path.join(supplement, filename), bytes);
        return { path: filename, bytes: bytes.length, sha256: sha(bytes) };
      };
      const license = Buffer.from('Original source terms fixture\n');
      writeFileSync(path.join(supplement, 'index.json'), encode({ schemaVersion: 1, entries: [{
        name, version,
        provenance: { archiveUrl, archiveIntegrity: integrity, gitHead: commit, noticeUrl: repository + '/blob/' + commit + '/LICENSE' },
        registryOriginals: { archive: keep('package.tgz', release), metadata: keep('metadata.json', encode({
          ...manifest, gitHead: commit, repository, dist: { integrity, tarball: archiveUrl },
        })) },
        sourceOriginals: {
          repository, commit, packageDirectory: '', url: 'https://codeload.github.com/fixture/' + name + '/tar.gz/' + commit,
          archive: keep('source.tgz', archive({ [name + '-' + commit + '/LICENSE']: license })),
        },
        files: [{ ...keep('objects/' + sha(license) + '.txt', license), sourcePath: 'LICENSE',
          object: 'objects/' + sha(license) + '.txt', sourceOrigin: 'source-archive' }],
      }] }));
      const lock = encode({ lockfileVersion: 1, packages: { [name]: [name + '@' + version, '', {}, integrity] } });
      attachPhysicalNotices(stage, [supplement], lock);
      const index = JSON.parse(readFileSync(path.join(stage, 'provenance/terms/index.json'), 'utf8'));
      expect(index.missingNamedOriginalTerms).toEqual(kind === 'macho' ? [{ name, version }] : []);
      if (kind === 'macho') {
        expect(() => verifyPhysicalNotices(stage, true, lock)).toThrow('Original notice material remains incomplete');
      } else {
        expect(verifyPhysicalNotices(stage, true, lock).has(name + '@' + version)).toBe(true);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


test('Standard Webhooks notice is limited to the verified JavaScript publishing scope',()=>{
 const supplements=path.resolve(import.meta.dir,'../../packages/xpod-api/notice-supplements');
 const entry=JSON.parse(readFileSync(path.join(supplements,'index.json'),'utf8')).entries
  .find((row:{name:string})=>row.name==='standardwebhooks');
 const source=entry.sourceOriginals;
 const format='git-object-paths-v1';
 const proof=inspectNoticeGitObjectPaths(readFileSync(path.join(supplements,source.archive.path)),source.commit,1024*1024);
 const signed=source.attestation.policy;
 const members=new Map(proof.members).set('LICENSE',Buffer.from('Apache repository root terms'));
 expect([...standardWebhooksNoticeMembers(format,signed,members).keys()]).toEqual(['libraries/LICENSE']);
 expect(()=>standardWebhooksNoticeMembers(undefined,signed,members)).toThrow('reviewed signed JavaScript release');
 expect(()=>standardWebhooksNoticeMembers(format,undefined,members)).toThrow('reviewed signed JavaScript release');
 expect(()=>standardWebhooksNoticeMembers(format,{...signed,workflow:'.github/workflows/python-release.yml'},members))
  .toThrow('reviewed signed JavaScript release');
 for(const key of proof.members.keys()){
  const changed=new Map(members).set(key,Buffer.from('changed'));
  expect(()=>standardWebhooksNoticeMembers(format,signed,changed)).toThrow('source original differs');
 }
});


test('Pi TUI historical terms require all compact release members and the original prebuilds', () => {
  const supplements = path.resolve(import.meta.dir, '../../packages/xpod-api/notice-supplements');
  const read = (name: string) => readFileSync(path.join(supplements, name));
  const entry = JSON.parse(read('index.json').toString()).entries
    .find((row: { name: string }) => row.name === '@earendil-works/pi-tui');
  const source = entry.sourceOriginals;
  const release = inspectNoticeGitObjectPaths(read(source.archive.path), source.commit, 4 * 1024 ** 2);
  const npm = inspectRegistryLegalArchive({
    name: entry.name, version: entry.version, integrity: entry.provenance.archiveIntegrity,
  }, read(entry.registryOriginals.metadata.path), read(entry.registryOriginals.archive.path));
  const publisher = new Map<string, Buffer>(npm.entries.filter(row => row.type === 'file')
    .map(row => [row.path.slice('package/'.length), Buffer.from(row.content)]));
  const history = read(entry.nativeHistory.archive.path);
  const verify = (packageFiles: ReadonlyMap<string, Buffer>, released: ReadonlyMap<string, Buffer>) =>
    verifyPiTuiNativeNoticeHistory(history, source.attestation.policy, packageFiles, released, 4 * 1024 ** 2);

  expect(verify(publisher, release.members).commits).toHaveLength(2);
  const prebuilds = [...publisher.keys()].filter(name => name.startsWith('native/') && name.endsWith('.node'));
  expect(prebuilds).toHaveLength(6);
  for (const name of release.members.keys()) {
    const incomplete = new Map(release.members);
    incomplete.delete(name);
    expect(() => verify(publisher, incomplete)).toThrow('signed release member differs');
  }
  const changedPublisher = new Map(publisher).set(prebuilds[0]!, Buffer.from('unverified binary'));
  expect(() => verify(changedPublisher, release.members)).toThrow('publisher member differs');
});

test('recognizes the original legacy BSD grant only in the declared JavaScript entry header', () => {
 const supplements = path.resolve(import.meta.dir, '../../packages/xpod-api/notice-supplements');
 const read = (name: string) => readFileSync(path.join(supplements, name));
 const entry = JSON.parse(read('index.json').toString()).entries
  .find((row: { name: string }) => row.name === 'negotiate');
 const publisher = inspectRegistryLegalArchive({
  name: entry.name, version: entry.version, integrity: entry.provenance.archiveIntegrity,
 }, read(entry.registryOriginals.metadata.path), read(entry.registryOriginals.archive.path));
 const grantFile = entry.files.find((row: { sourceOrigin: string }) => row.sourceOrigin === 'registry');
 const original = read(grantFile.object);
 const shipped = publisher.entries.find(row => row.path === 'package/' + grantFile.sourcePath);
 expect(original.equals(Buffer.from(shipped.content))).toBe(true);
 const verify = (bytes: Buffer) => completeLegacyBsdEntryNotice(grantFile.sourcePath, bytes, publisher.manifest);
 expect(verify(original)).toBe(true);
 expect(verify(Buffer.from(original.toString().replace('must retain', 'may retain')))).toBe(false);
 expect(verify(Buffer.from(original.toString().replace('IN NO EVENT', 'IN SOME CASES')))).toBe(false);
 expect(verify(Buffer.concat([Buffer.from('/* SPDX-License-Identifier: MIT */\n'), original]))).toBe(false);
 expect(verify(Buffer.concat([Buffer.from('void 0;\n'), original]))).toBe(false);
 expect(completeLegacyBsdEntryNotice('README.md', original, publisher.manifest)).toBe(false);
 expect(completeLegacyBsdEntryNotice(grantFile.sourcePath, original, {...publisher.manifest, license: 'MIT'})).toBe(false);
});
