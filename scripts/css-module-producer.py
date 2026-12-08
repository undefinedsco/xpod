"""Normal CSS preview production. No publication or release admission."""
import argparse
import base64
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import platform
import resource
import shutil
import subprocess
import sys
import time

FRESH_BYTES = 8 * 1024**3
FLOOR_BYTES = 2 * 1024**3
ARCHIVE_LIMIT = 512 * 1024**2
REPOSITORY = 'undefinedsco/xpod'
WORKFLOW = '.github/workflows/css-module-product.yml'
RELEASE_WORKFLOW = '.github/workflows/module-release.yml'


def sha_file(file):
    digest = hashlib.sha256()
    with open(file, 'rb') as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


def reference(file, output):
    file = Path(file)
    if file.is_symlink() or not file.is_file():
        raise ValueError('Original regular file required')
    return dict(path=file.relative_to(output).as_posix(), bytes=file.stat().st_size, sha256=sha_file(file))


def source_state(repo):
    def git(*args):
        return subprocess.check_output(['git', *args], cwd=repo, text=True).strip()
    return dict(sha=git('rev-parse', 'HEAD'), status=git('status', '--porcelain', '--untracked-files=all'))


def context(environment, source):
    if environment.get('GITHUB_REPOSITORY') != REPOSITORY or environment.get('GITHUB_SHA') != source['sha'] or source['status']:
        raise ValueError('Exact clean workflow checkout required')
    if len(source['sha']) != 40 or any(c not in '0123456789abcdef' for c in source['sha']):
        raise ValueError('Invalid checkout SHA')
    event_name = environment.get('GITHUB_EVENT_NAME')
    if event_name not in ('pull_request', 'workflow_dispatch', 'push'):
        raise ValueError('Unsupported producer event')
    event = json.loads(Path(environment['GITHUB_EVENT_PATH']).read_text())
    head = event.get('pull_request', {}).get('head', {}).get('sha') if event_name == 'pull_request' else source['sha']
    if not isinstance(head, str) or len(head) != 40 or any(c not in '0123456789abcdef' for c in head):
        raise ValueError('Event head SHA missing')
    run_id, attempt = int(environment['GITHUB_RUN_ID']), int(environment['GITHUB_RUN_ATTEMPT'])
    if run_id < 1 or attempt < 1:
        raise ValueError('Exact run and attempt required')
    workflow_ref = environment.get('GITHUB_WORKFLOW_REF', '')
    workflow_path=next((value for value in [WORKFLOW,RELEASE_WORKFLOW] if workflow_ref.startswith(REPOSITORY+'/'+value+'@')),None)
    if workflow_path is None or (workflow_path == RELEASE_WORKFLOW and event_name != 'workflow_dispatch') or (event_name == 'push' and environment.get('GITHUB_REF') != 'refs/heads/staging'):
        raise ValueError('Unexpected producer workflow')
    workflow_sha = environment.get('GITHUB_WORKFLOW_SHA', '')
    if len(workflow_sha) != 40 or any(c not in '0123456789abcdef' for c in workflow_sha):
        raise ValueError('Immutable workflow source missing')
    return dict(repository=REPOSITORY, workflowPath=workflow_path, workflowRef=workflow_ref,
                workflowSha=workflow_sha, runId=run_id, runAttempt=attempt,
                event=event_name, runHeadSha=head, githubSha=environment['GITHUB_SHA'], actualCheckoutSha=source['sha'])


def target_identity(repo, target):
    return json.loads(subprocess.check_output(['bun', str(Path(repo) / 'scripts/module-product-targets.ts'), 'css', target, '--require-host'], cwd=repo, text=True))


def phase_plan(repo, output, version):
    repo, output = Path(repo), Path(output)
    return [
        ('install', ['bun', 'install', '--frozen-lockfile'], 600),
        ('tools', ['bun', 'run', '--filter', '@undefineds.co/xpod-cli', 'build:tools'], 300),
        ('client', ['bun', 'run', '--filter', '@undefineds.co/xpod-client', 'build'], 300),
        ('cli', ['bun', 'run', '--filter', '@undefineds.co/xpod-cli', 'build'], 300),
        ('afs-client', ['bun', 'scripts/build-afs-from-producer.ts', '--mode', 'client', '--cli-package', 'packages/xpod-cli'], 600),
        # This normal supported mode verifies installed patches without rebuilding unrelated UI workspaces.
        ('dependency-state', ['bun', 'scripts/check-dependency-state.ts', '--runtime-only'], 120),
        ('pack', ['bun', 'packages/xpod-css/scripts/build-package.ts', '--out', str(output/'stage'), '--publication', 'preview', '--version', version, '--archive', str(output/'product.tgz')], 900),
    ]


def waited_child_rss():
    # POSIX cumulative maximum of waited children, not simultaneous group RSS.
    value = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss
    return int(value if sys.platform == 'darwin' else value * 1024)


def phase_environment(environment):
    return {key: value for key, value in environment.items() if key not in ('GH_TOKEN', 'GITHUB_TOKEN')}


def closed_phase(receipt):
    return (receipt.get('exit') == 0 and receipt.get('signal') is None and receipt.get('actualWait') is True
            and receipt.get('ownedGroupAbsentAfterWait') is True and receipt.get('rawClosedBeforeHash') is True
            and receipt.get('resourceStop') is None and receipt.get('supervisorError') is None and not receipt.get('cleanupErrors'))


def collect_facts(output, packed, source_sha, version):
    output = Path(output)
    archive = output/'product.tgz'
    ref = reference(archive, output)
    sri = hashlib.sha512()
    with archive.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024*1024), b''): sri.update(chunk)
    integrity = 'sha512-' + base64.b64encode(sri.digest()).decode()
    if ref['bytes'] > ARCHIVE_LIMIT or packed.get('sha256') != ref['sha256'] or packed.get('integrity') != integrity or Path(packed.get('archive','')).resolve() != archive.resolve() or not isinstance(packed.get('members'),int) or packed['members'] < 1:
        raise ValueError('Normal pack identity/budget mismatch')
    stage=output/'stage'
    manifest=json.loads((stage/'package.json').read_text());module=manifest.get('xpodModule',{})
    if manifest.get('name') != '@undefineds.co/xpod-css' or manifest.get('version') != version or manifest.get('private') is not True or module.get('id') != 'css' or module.get('platform') != 'any' or module.get('arch') != 'any':
        raise ValueError('CSS preview manifest mismatch')
    materials={};values={}
    for name,relative in [('compiler','provenance/compiler.json'),('scopedComponents','provenance/css-scoped-components.json'),('resourcePlan','provenance/css-resource-plan.json'),('identityDedup','provenance/identity-dedup.json'),('publication','provenance/publication.json')]:
        bound=reference(stage/relative,stage);materials[name]=dict(archiveMember='package/'+relative,bytes=bound['bytes'],sha256=bound['sha256']);values[name]=json.loads((stage/relative).read_text())
    if not isinstance(values['compiler'].get('compiledSources'),list) or not values['compiler']['compiledSources']: raise ValueError('Normal compiler source evidence missing')
    if values['publication'].get('mode') != 'preview' or values['publication'].get('version') != version or values['publication'].get('sourceCommit') is not None: raise ValueError('Preview authority mismatch')
    return dict(archive=dict(**ref,integrity=integrity,members=packed['members']),materials=materials,checkoutSourceSha=source_sha)


def produce(repo, output, target, environment=None):
    repo, output = Path(repo).resolve(), Path(output).resolve()
    environment = dict(os.environ if environment is None else environment)
    target_identity(repo, target)
    before = source_state(repo)
    identity = context(environment, before)
    manifest = json.loads((repo / 'packages/xpod-css/package.json').read_text())
    version = manifest.get('version')
    if manifest.get('name') != '@undefineds.co/xpod-css' or not isinstance(version, str):
        raise ValueError('CSS producer manifest missing')
    if output.parent != repo / '.test-data' or output.name != f'css-product-{identity["runId"]}-{identity["runAttempt"]}-{target}':
        raise ValueError('Fresh owned CI output path required')
    if output.parent.is_symlink():
        raise ValueError('Owned CI parent must not be a symlink')
    output.mkdir(mode=0o700)
    evidence = output / 'evidence'
    evidence.mkdir(mode=0o700)
    identity.update(target=target, version=version, actualMacOSVersion=platform.mac_ver()[0], actualMachine=platform.machine())
    receipt = dict(schemaVersion=1, kind='css-module-product-production', status='failed', context=identity,
                   sourceBefore=before, sourceAfter=None, phases=[], archive=None, packRaw=None, materials={},
                   rss=dict(enforced=False, observation='POSIX cumulative waited-child maximum; not group aggregate', cumulativeWaitedChildMaxRSSBytes=None),
                   published=False, releaseQualified=False, consumerValidated=False, legalClearance=False, nativeAdmission=False,
                   blockers=['controlled-preview-only', 'source-legal-consumer-release-admission-unverified', 'cross-platform-consumer-validation-pending'])
    spec = importlib.util.spec_from_file_location('api_product_supervise', repo / 'scripts/agentfs-native-ci/supervise.py')
    supervise = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(supervise)
    source_spec = importlib.util.spec_from_file_location('module_source_materials', repo / 'scripts/lib/module-source-materials.py')
    source_materials = importlib.util.module_from_spec(source_spec)
    source_spec.loader.exec_module(source_materials)
    build_inputs = None
    started = time.monotonic()
    try:
        initial_free = shutil.disk_usage(output).free
        receipt['resources'] = dict(freshRequiredBytes=FRESH_BYTES, floorBytes=FLOOR_BYTES, initialFreeBytes=initial_free)
        if initial_free < FRESH_BYTES:
            raise ValueError('Fresh CSS producer capacity below 8GiB')
        for name, command, timeout in phase_plan(repo, output, version):
            remaining = 50 * 60 - (time.monotonic() - started)
            if remaining <= 0:
                raise ValueError('CSS product overall deadline')
            stage, _ = supervise.run_stage(name, command, evidence, repo, fresh_bytes=FLOOR_BYTES,
                                          stop_bytes=FLOOR_BYTES, timeout=min(timeout, remaining), environment=phase_environment(environment))
            receipt['phases'].append(dict(name=name, receipt=reference(evidence / f'{name}.receipt.json', output),
                                          raw=reference(evidence / f'{name}.raw.log', output) if stage.get('rawClosedBeforeHash') is True else None))
            receipt['rss']['cumulativeWaitedChildMaxRSSBytes'] = waited_child_rss()
            if not closed_phase(stage):
                raise ValueError('CSS phase did not close successfully: ' + name)
            if name == 'install':
                build_inputs = source_materials.capture_inputs(repo, output)
        after = source_state(repo)
        if after != before:
            raise ValueError('Tracked source changed during product production')
        lines=(evidence/'pack.raw.log').read_text().splitlines()
        candidates=[]
        for line in lines:
            try: value=json.loads(line)
            except ValueError: continue
            if isinstance(value,dict) and 'archive' in value: candidates.append(value)
        if len(candidates)!=1: raise ValueError('Unique normal pack JSON required')
        receipt.update(collect_facts(output, candidates[0], before['sha'], version))
        receipt['sourceMaterials'] = source_materials.capture_outputs(repo, output, build_inputs, receipt['phases'], receipt['archive'])
        receipt.update(status='controlled-preview-materials', sourceAfter=after, packRaw=reference(evidence / 'pack.raw.log', output))
    except BaseException as error:
        receipt['failure'] = type(error).__name__ + ': CSS producer failed; inspect bounded original evidence'
        raise
    finally:
        receipt['elapsedSeconds'] = time.monotonic() - started
        with (output / 'producer.receipt.json').open('x') as destination:
            json.dump(receipt, destination, indent=2)
    return receipt


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--out', required=True)
    parser.add_argument('--target', required=True)
    args = parser.parse_args()
    result = produce(Path(__file__).resolve().parent.parent, Path(args.out), args.target)
    print(json.dumps(result))
