const {test}=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const path=require('node:path');const os=require('node:os');const {execFileSync}=require('node:child_process');
const {resolveCatalogManifest,sanitizeManifest}=require('../../scripts/prepare-package-manifest.cjs');
test('single source catalog resolves all dependency roles and does not mutate originals',()=>{const source={catalogs:{api:{shared:'^1.2.3'}},dependencies:{shared:'catalog:api'},devDependencies:{shared:'catalog:api'},optionalDependencies:{shared:'catalog:api'},peerDependencies:{shared:'catalog:api'}};const before=JSON.stringify(source);const result=sanitizeManifest(source);for(const field of ['dependencies','devDependencies','optionalDependencies','peerDependencies'])assert.equal(result[field].shared,'^1.2.3');assert.equal(JSON.stringify(source),before);assert.equal(result.catalogs,undefined);assert.equal(resolveCatalogManifest({dependencies:{shared:'catalog:api'}},source).dependencies.shared,'^1.2.3');});
test('unknown recursive and ambiguous catalogs reject before Node distribution',()=>{for(const value of [{dependencies:{shared:'catalog:no'}},{dependencies:{shared:'catalog:api'},catalogs:{api:{shared:'catalog:api'}}},{catalog:{shared:'1'},workspaces:{catalog:{shared:'2'}},dependencies:{shared:'catalog:'}}])assert.throws(()=>sanitizeManifest(value));});
test('JSON prototype catalog names cannot borrow inherited maps or function properties', () => {
  for (const name of ['constructor', 'toString', '__proto__']) {
    const input = JSON.parse('{"dependencies":{"name":"catalog:' + name + '"}}');
    const unrelated = JSON.parse('{"catalogs":{"api":{"name":"1.2.3"}}}');
    assert.throws(() => resolveCatalogManifest(input, unrelated));
    const explicit = JSON.parse('{"catalogs":{"' + name + '":{"name":"1.2.3"}}}');
    assert.equal(resolveCatalogManifest(input, explicit).dependencies.name, '1.2.3');
  }
  for (const catalog of [[], null, 'text', 42]) {
    assert.throws(() => resolveCatalogManifest({ dependencies: { name: 'catalog:constructor' } }, { catalogs: { constructor: catalog } }));
  }
});
test('actual Node pack hook emits expanded dependency ranges and restores source manifest',()=>{const parent=path.resolve('.test-data');fs.mkdirSync(parent,{recursive:true});const root=fs.mkdtempSync(path.join(parent,'catalog-node-pack-'));try{fs.mkdirSync(path.join(root,'scripts'));for(const name of ['prepare-package-manifest.cjs','platform-binaries.cjs'])fs.copyFileSync(path.resolve('scripts',name),path.join(root,'scripts',name));const original={name:'xpod-catalog-node-pack-fixture',version:'1.0.0',main:'index.cjs',files:['index.cjs'],catalogs:{api:{shared:'1.2.3'}},dependencies:{shared:'catalog:api'},scripts:{prepack:'node scripts/prepare-package-manifest.cjs pack',postpack:'node scripts/prepare-package-manifest.cjs restore'}};fs.writeFileSync(path.join(root,'package.json'),JSON.stringify(original));fs.writeFileSync(path.join(root,'index.cjs'),'module.exports="node-fixture";\n');execFileSync(process.execPath,[path.resolve('scripts/prepare-package-manifest.cjs'),'pack'],{cwd:root,timeout:10000});const sanitized=JSON.parse(fs.readFileSync(path.join(root,'package.json')));assert.equal(sanitized.dependencies.shared,'1.2.3');assert.equal(sanitized.catalogs,undefined);const tar=path.join(root,'catalog-pack.tgz');execFileSync('bun',['pm','pack','--filename','catalog-pack.tgz','--ignore-scripts'],{cwd:root,timeout:15000,stdio:'pipe'});const unpack=path.join(root,'unpacked');fs.mkdirSync(unpack);execFileSync('tar',['xzf',tar,'-C',unpack],{timeout:10000});const stdout=execFileSync(process.execPath,['-e','const p=require(process.argv[1]);if(p.dependencies.shared!=="1.2.3"||JSON.stringify(p).includes("catalog:"))process.exit(2);if(require(process.argv[2])!=="node-fixture")process.exit(3);process.stdout.write("expanded-and-loaded");',path.join(unpack,'package/package.json'),path.join(unpack,'package/index.cjs')],{timeout:10000});assert.equal(stdout.toString(),'expanded-and-loaded');execFileSync(process.execPath,[path.resolve('scripts/prepare-package-manifest.cjs'),'restore'],{cwd:root,timeout:10000});assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root,'package.json'))),original);}finally{fs.rmSync(root,{recursive:true,force:true});}});


test('both host packages leave the durable SDK to the on-demand module', () => {
  const { projectPackedManifest } = require('../../scripts/run-npm-pack.cjs');
  const source = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8'));
  const sdk = '@earendil-works/pi-durable';
  assert.equal(source.devDependencies[sdk], source.dependencies['@earendil-works/pi-ai']);
  for (const profile of ['service', 'compat']) {
    const manifest = projectPackedManifest(sanitizeManifest(source), [], profile);
    for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
      assert.equal(manifest[field]?.[sdk], undefined);
    }
    assert.ok(!manifest.bundledDependencies?.includes(sdk));
    assert.equal(manifest.dependencies.tar, source.dependencies.tar);
  }
});
