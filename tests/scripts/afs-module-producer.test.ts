import { describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import { mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { reviewedModulePhasePlan, verifyClosedModulePhaseReceipts } from '../../scripts/lib/independent-admission/module-source-phases';

describe('AFS normal recipe source production', () => {
  it('accepts the mounted acceptance and module-release workflows only', () => {
    const parent = path.resolve('.test-data/afs-module-producer'); mkdirSync(parent, { recursive: true });
    const root = mkdtempSync(path.join(parent, 'context-'));
    try {
      const event = path.join(root, 'event.json'); writeFileSync(event, '{}');
      const sha = 'a'.repeat(40);
      const run = (workflow: string) => spawnSync('python3', ['-c', [
        'import importlib.util,json,sys',
        "spec=importlib.util.spec_from_file_location('p',sys.argv[1]);m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)",
        "env={'GITHUB_REPOSITORY':m.REPOSITORY,'GITHUB_SHA':sys.argv[2],'GITHUB_EVENT_NAME':'workflow_dispatch','GITHUB_EVENT_PATH':sys.argv[3],'GITHUB_RUN_ID':'7','GITHUB_RUN_ATTEMPT':'1','GITHUB_WORKFLOW_SHA':sys.argv[2],'GITHUB_WORKFLOW_REF':m.REPOSITORY+'/'+sys.argv[4]+'@refs/heads/staging'}",
        "print(m.context(None,env,{'sha':sys.argv[2],'status':''})['workflowPath'])",
      ].join('\n'), path.resolve('scripts/afs-module-producer.py'), sha, event, workflow], { encoding: 'utf8' });
      for (const workflow of ['.github/workflows/agentfs-module-mounted-acceptance.yml', '.github/workflows/module-release.yml']) {
        const result = run(workflow);
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout.trim()).toBe(workflow);
      }
      const other = run('.github/workflows/ci.yml');
      expect(other.status).not.toBe(0);
      expect(other.stderr).toContain('Immutable AFS workflow run identity missing');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it('projects only the existing normal build and pack entrypoints', () => {
    const plan = reviewedModulePhasePlan('afs', '/immutable', '/owned', '1.2.3', 'darwin-arm64');
    expect(plan.map(row => row.name)).toEqual(['install', 'tools', 'client', 'cli', 'afs-build', 'driver', 'cli-pack', 'client-pack']);
    expect(plan[4]!.command).toContain('scripts/build-afs-from-producer.ts');
    expect(plan[4]!.command).toContain('/owned/originals/native.zip');
    expect(plan.flatMap(row => row.command).join(' ')).not.toMatch(/--native-build|docker|publish/);
  });
  it('executes both actual pack phases with Bun package-manager argument parsing', () => {
    const parent = path.resolve('.test-data/afs-module-producer'); mkdirSync(parent, { recursive: true });
    const root = mkdtempSync(path.join(parent, 'pack-')), output = path.join(root, 'output');
    mkdirSync(output);
    try {
      for (const name of ['cli', 'client']) {
        const pkg = path.join(root, 'packages/xpod-' + name); mkdirSync(pkg, { recursive: true });
        writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'afs-pack-' + name, version: '0.0.1', files: ['index.js'] }));
        writeFileSync(path.join(pkg, 'index.js'), 'export default ' + JSON.stringify(name) + ';');
      }
      const plan = reviewedModulePhasePlan('afs', root, output, '0.0.1', 'darwin-arm64');
      const cli = plan.find(row => row.name === 'cli-pack')!.command;
      const broken = spawnSync('bun', ['--cwd', path.join(root, 'packages/xpod-cli'), 'pm', ...cli.slice(4)], { cwd: root, encoding: 'utf8' });
      expect(broken.status).not.toBe(0);
      expect(broken.stderr).toContain('Script not found');
      for (const name of ['cli', 'client']) {
        const phase = plan.find(row => row.name === name + '-pack')!;
        execFileSync(phase.command[0]!, phase.command.slice(1), { cwd: root, encoding: 'utf8' });
        const packed = JSON.parse(execFileSync('tar', ['-xOf', path.join(output, name + '.tgz'), 'package/package.json'], { encoding: 'utf8' }));
        expect(packed.name).toBe('afs-pack-' + name);
        expect(packed.version).toBe('0.0.1');
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it('obtains actual waited and closed originals from the production supervisor', () => {
    const parent = path.resolve('.test-data/afs-module-producer'); mkdirSync(parent, { recursive: true });
    const root = mkdtempSync(path.join(parent, 'tiny-'));
    try {
      const raw = execFileSync('/usr/bin/python3', ['-I', '-B', '-c', `import importlib.util,pathlib,sys,json
repo=pathlib.Path(sys.argv[1]);root=pathlib.Path(sys.argv[2])
def load(file,name):
 s=importlib.util.spec_from_file_location(name,file);m=importlib.util.module_from_spec(s);s.loader.exec_module(m);return m
p=load(repo/'scripts/afs-module-producer.py','p');s=load(repo/'scripts/agentfs-native-ci/supervise.py','s');m=load(repo/'scripts/lib/module-source-materials.py','m')
(root/'evidence').mkdir()
command=[sys.executable,'-I','-B','-c','print("actual AFS source receipt probe")']
r,_=s.run_stage('probe',command,root/'evidence',repo,fresh_bytes=1024**3,stop_bytes=1024**3,timeout=10,environment={'PATH':'/usr/bin:/bin'})
assert load(repo/'scripts/api-module-producer.py','a').closed_phase(r)
refs=[m.ref(root/'evidence'/n,root) for n in ['probe.receipt.json','probe.raw.log']]
print(json.dumps({'command':command,'receipt':r,'refs':refs}))`, path.resolve('.'), root], { encoding: 'utf8' });
      const value = JSON.parse(raw.trim());
      expect(value.receipt.actualWait).toBe(true);
      expect(value.receipt.ownedGroupAbsentAfterWait).toBe(true);
      const producer = { phases: [{ name: 'probe', receipt: value.refs[0], raw: value.refs[1] }] };
      const read = (name: string) => readFileSync(path.join(root, name));
      expect(verifyClosedModulePhaseReceipts([{ name: 'probe', command: value.command }], producer,
        value.refs, read).phases).toBe(1);
      const differentCommand = [...value.command, 'unexecuted'];
      expect(() => verifyClosedModulePhaseReceipts([{ name: 'probe', command: differentCommand }],
        producer, value.refs, read)).toThrow('phase command/closure/raw mismatch');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
