"""Normal API preview production. No publication or release admission."""
import argparse
from contextlib import contextmanager
import signal
import threading
import base64
import hashlib
import http.client
import importlib.util
import json
import os
from pathlib import Path
import platform
import resource
import re
import stat
import shutil
import subprocess
import sys
import time

FRESH_BYTES = 8 * 1024**3
FLOOR_BYTES = 2 * 1024**3
ARCHIVE_LIMIT = 512 * 1024**2
REPOSITORY = 'undefinedsco/xpod'
GITHUB_READ_TOKEN_KEYS = ('GH_TOKEN', 'GITHUB_TOKEN')
# The preview product workflow, and the module release that builds what it publishes.
# candidate.yml builds the API a release-candidate desktop installs (docs/module-publication-v2.md §7 S5).
WORKFLOWS = ('.github/workflows/api-module-product.yml', '.github/workflows/module-release.yml', '.github/workflows/candidate.yml')


_original_deadline = None

def check_parent_deadline():
    if _original_deadline is not None and time.monotonic() >= _original_deadline:
        raise TimeoutError('API product overall deadline')

@contextmanager
def parent_finalization_deadline(end):
    """Bound blocking tail I/O too; never interrupt a supervised child cleanup."""
    global _original_deadline
    remaining = end-time.monotonic()
    if remaining <= 0:raise TimeoutError('API product overall deadline')
    if threading.current_thread() is not threading.main_thread() or signal.getitimer(signal.ITIMER_REAL) != (0.0,0.0):
        raise ValueError('Exclusive main-thread parent finalization timer required')
    previous=signal.getsignal(signal.SIGALRM);old_end=_original_deadline
    def expired(_signal,_frame):raise TimeoutError('API product overall deadline')
    signal.signal(signal.SIGALRM,expired);_original_deadline=end
    try:
        signal.setitimer(signal.ITIMER_REAL,remaining)
        check_parent_deadline()
        yield
        check_parent_deadline()
    finally:
        signal.setitimer(signal.ITIMER_REAL,0)
        signal.signal(signal.SIGALRM,previous);_original_deadline=old_end


def sha_file(file):
    digest = hashlib.sha256()
    descriptor = os.open(file, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        before = os.fstat(descriptor)
        if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1:
            raise ValueError('Single regular original required')
        count = 0
        while True:
            check_parent_deadline()
            chunk = os.read(descriptor, 65536)
            if not chunk:break
            count += len(chunk)
            if count > before.st_size:raise ValueError('Original grew during hashing')
            digest.update(chunk)
        identity = lambda row:(row.st_dev,row.st_ino,row.st_mode,row.st_size,row.st_nlink,row.st_ctime_ns,row.st_mtime_ns)
        if count != before.st_size or identity(before)!=identity(os.fstat(descriptor)) or identity(before)!=identity(os.stat(file,follow_symlinks=False)):
            raise ValueError('Original changed during hashing')
        return digest.hexdigest()
    finally:
        os.close(descriptor)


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
    if event_name == 'push' and (environment.get('GITHUB_REF') != 'refs/heads/staging' or event.get('ref') != 'refs/heads/staging' or event.get('after') != source['sha'] or event.get('deleted') is not False):
        raise ValueError('Exact staging push source required')
    head = event.get('pull_request', {}).get('head', {}).get('sha') if event_name == 'pull_request' else source['sha']
    if not isinstance(head, str) or len(head) != 40 or any(c not in '0123456789abcdef' for c in head):
        raise ValueError('Event head SHA missing')
    run_id, attempt = int(environment['GITHUB_RUN_ID']), int(environment['GITHUB_RUN_ATTEMPT'])
    if run_id < 1 or attempt < 1:
        raise ValueError('Exact run and attempt required')
    workflow_ref = environment.get('GITHUB_WORKFLOW_REF', '')
    workflow = next((path for path in WORKFLOWS if workflow_ref.startswith(REPOSITORY + '/' + path + '@')), None)
    if workflow is None:
        raise ValueError('Unexpected producer workflow')
    workflow_sha = environment.get('GITHUB_WORKFLOW_SHA', '')
    if len(workflow_sha) != 40 or any(c not in '0123456789abcdef' for c in workflow_sha):
        raise ValueError('Immutable workflow source missing')
    if event_name == 'push' and (workflow_ref != REPOSITORY + '/' + workflow + '@refs/heads/staging' or workflow_sha != source['sha']):
        raise ValueError('Exact staging push workflow required')
    return dict(repository=REPOSITORY, workflowPath=workflow, workflowRef=workflow_ref,
                workflowSha=workflow_sha, runId=run_id, runAttempt=attempt,
                event=event_name, runHeadSha=head, githubSha=environment['GITHUB_SHA'], actualCheckoutSha=source['sha'])


def target_identity(repo, target):
    return json.loads(subprocess.check_output(['bun', str(Path(repo) / 'scripts/module-product-targets.ts'), 'api', target, '--require-host'], cwd=repo, text=True))


def phase_plan(repo, output, version, target, workspace_recipe='global-v1', workspace_source_sha=None, notice_supplements=(), notice_verifier_required=False):
    """Commands are the normal producer entrypoints, without replacement writers."""
    repo, output = Path(repo), Path(output)
    api = ['bun', 'run', '--cwd', 'packages/xpod-api']
    scripts = repo / 'packages/xpod-api/scripts'
    rows = [
        ('install', ['bun', 'install', '--frozen-lockfile'], 600),
        ('declarations', ['bun', '-e', "import {exactVersion} from './scripts/lib/publication-manifest';import{modulePackageName,MODULE_API_VERSION}from './packages/xpod-cli/src/module-catalog';const name=modulePackageName('api',process.platform,process.arch);if(!exactVersion(process.argv[1])||!name)throw Error('Invalid API version/target');console.log(JSON.stringify({name,cliApiVersion:MODULE_API_VERSION}));", version], 60),
        ('shared-packages', ['bun', 'run', 'build:packages'], 600),
        ('dependency-state', ['bun', 'scripts/check-dependency-state.ts'], 120),
        ('api-build', api + ['build'], 600),
        ('stage', api + ['stage', str(output / 'stage'), 'preview', version], 600),
        ('notices', ['bun', str(scripts / 'notice-material.ts'), str(output / 'stage')], 300),
        ('pack', api + ['pack', str(output / 'stage'), str(output / 'product.tgz')], 600),
        ('pack-result', ['bun', '-e', "import {readFileSync} from 'node:fs';import {parseApiPackReceipt} from './scripts/collect-api-release-input';console.log(JSON.stringify(parseApiPackReceipt(readFileSync(process.argv[1]))));", str(output / 'evidence/pack.raw.log')], 60),
    ]
    if notice_supplements:
        for row in rows:
            if row[0]=='notices':row[1].extend(['--registry-lock',str(repo/'bun.lock'),*map(str,notice_supplements)])
    if type(notice_verifier_required) is not bool:raise ValueError('Exact notice verifier requirement required')
    if notice_verifier_required:
        if not notice_supplements:raise ValueError('Immutable notice attestation inputs required')
        at=next(index for index,row in enumerate(rows) if row[0]=='notices')
        rows.insert(at,('notice-verifier-acquire',['bun',str(repo/'scripts/lib/acquire-notice-verifier.ts'),str(output/'notice-tools'),str(output/'evidence/notice-verifier-request.original.json')],300))
    if workspace_recipe not in ('global-v1','api-ui-root-minimal-v2'):
        raise ValueError('Exact API workspace recipe required')
    if workspace_recipe == 'api-ui-root-minimal-v2':
        if not isinstance(workspace_source_sha,str) or not re.fullmatch(r'[0-9a-f]{40}',workspace_source_sha):
            raise ValueError('Immutable workspace recipe source required')
        selection = str(output/'evidence/install-selection.raw.log')
        dependency_recipe = str(repo/'scripts/api-producer-dependencies.cjs')
        prefix = [('install-selection',['bun','--no-install',str(repo/'scripts/plan-api-install-selection.cjs'),workspace_source_sha,target],60),
                  ('install',['bun','--no-install',dependency_recipe,'install',workspace_source_sha,target,selection],600),
                  ('postinstall',['bun','run','postinstall'],600)]
        updated=[]
        for name,command,timeout in rows[1:]:
            if name=='dependency-state':command=['bun',str(repo/'scripts/check-api-producer-dependency-state.ts'),workspace_source_sha,target,selection]
            updated.append((name,command,timeout))
            if name=='declarations':updated.append(('install-graph',['bun','--no-install',dependency_recipe,'verify',workspace_source_sha,target,selection],120))
        rows=prefix+updated
    return rows


def waited_child_rss():
    # POSIX cumulative maximum of waited children, not simultaneous group RSS.
    value = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss
    return int(value if sys.platform == 'darwin' else value * 1024)


def phase_environment(environment, name):
    return {key: value for key, value in environment.items() if key not in GITHUB_READ_TOKEN_KEYS}


def fetch_notice_verifier_release(repo, evidence, environment, deadline):
    """Capture one public REST response in the producer parent. Never pass its token to a child."""
    token = environment.get('GH_TOKEN') or environment.get('GITHUB_TOKEN')
    if not token:
        return None

    # Read the coordinate from the existing reviewed verifier descriptor.
    version = subprocess.check_output(
        ['bun', '--no-env-file', '--no-install', '-e',
         "import {reviewedNoticeVerifierPlan} from './scripts/lib/notice-source-attestation.ts';"
         "console.log(reviewedNoticeVerifierPlan().version);"],
        cwd=repo, env=phase_environment(environment, 'verifier-version'), text=True, timeout=15).strip()
    if not re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+', version):
        raise ValueError('Pinned notice verifier release version required')

    endpoint = '/repos/cli/cli/releases/tags/v' + version
    maximum = 512 * 1024
    with parent_finalization_deadline(deadline):
        connection = http.client.HTTPSConnection('api.github.com', timeout=15)
        try:
            # HTTPSConnection does not follow redirects. Keep the token on this exact GET.
            connection.request('GET', endpoint, headers={
                'Authorization': 'Bearer ' + token,
                'Accept': 'application/vnd.github+json',
                'Accept-Encoding': 'identity',
                'User-Agent': 'xpod-reviewed-notice-verifier',
            })
            with connection.getresponse() as response:
                if response.status != 200:
                    raise ValueError(f'Official notice verifier release metadata HTTP {response.status}')
                body = response.read(maximum + 1)
                if not body or len(body) > maximum:
                    raise ValueError('Official notice verifier release metadata bound')
                observation = dict(url='https://api.github.com' + endpoint, status=response.status,
                                   contentType=response.getheader('Content-Type'),
                                   contentLength=response.getheader('Content-Length'),
                                   bytes=len(body), sha256=hashlib.sha256(body).hexdigest())
            with (evidence / 'notice-verifier-release-metadata.original.json').open('xb') as original:
                original.write(body)
            return observation
        finally:
            connection.close()


def closed_phase(receipt):
    return (receipt.get('exit') == 0 and receipt.get('signal') is None and receipt.get('actualWait') is True
            and receipt.get('ownedGroupAbsentAfterWait') is True and receipt.get('rawClosedBeforeHash') is True
            and receipt.get('resourceStop') is None and receipt.get('supervisorError') is None and not receipt.get('cleanupErrors'))


def collect_facts(output, packed, source_sha, version, declaration, target):
    # The API is one cross-platform package: its manifest declares `any`, whichever host built it.
    target_platform, target_arch = 'any', 'any'
    output = Path(output)
    archive = output / 'product.tgz'
    ref = reference(archive, output)
    if ref['bytes'] > ARCHIVE_LIMIT or packed.get('sha256') != ref['sha256'] or not isinstance(packed.get('members'), int) or packed['members'] < 1:
        raise ValueError('Normal pack archive digest/member/budget mismatch')
    sri = hashlib.sha512()
    with archive.open('rb') as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b''):
            sri.update(chunk)
    integrity = 'sha512-' + base64.b64encode(sri.digest()).decode()
    if packed.get('integrity') != integrity or Path(packed.get('archive', '')).resolve() != archive.resolve():
        raise ValueError('Normal pack SRI/path mismatch')
    stage = output / 'stage'
    manifest = json.loads((stage / 'package.json').read_text())
    module = manifest.get('xpodModule', {})
    if manifest.get('name') != declaration['name'] or manifest.get('version') != version or manifest.get('private') is not True or module.get('id') != 'api' or module.get('platform') != target_platform or module.get('arch') != target_arch or module.get('cliApiVersion') != declaration['cliApiVersion']:
        raise ValueError('Actual preview product manifest mismatch')
    materials = {}
    values = {}
    for name, relative in [('sourceInventory', 'provenance/source-inventory.json'), ('releaseStatus', 'provenance/release-status.json'),
                           ('publication', 'provenance/publication.json'), ('termsIndex', 'provenance/terms/index.json')]:
        file = stage / relative
        bound = reference(file, stage)
        materials[name] = dict(archiveMember='package/' + relative, bytes=bound['bytes'], sha256=bound['sha256'])
        values[name] = json.loads(file.read_text())
    authority = values['sourceInventory'].get('sourceAuthority', {})
    if authority.get('sourceCommit') != source_sha or authority.get('dirty') is not False or values['releaseStatus'].get('sourceAuthority') != authority:
        raise ValueError('Pack source identity/cleanliness mismatch')
    publication = values['publication']
    if publication.get('mode') != 'preview' or publication.get('version') != version or publication.get('sourceCommit') is not None:
        raise ValueError('Explicit preview publication required')
    terms = values['termsIndex']
    if terms.get('status') != 'original-material-collection' or terms.get('legalClearance') is not False or not isinstance(terms.get('missingNamedOriginalTerms'), list):
        raise ValueError('Original terms inventory required')
    return dict(archive=dict(**ref, integrity=integrity, members=packed['members']), materials=materials,
                sourceAuthority=authority, missingNamedOriginalTerms=terms['missingNamedOriginalTerms'])


def bounded_notice_original(file,maximum):
    fd=os.open(file,os.O_RDONLY|os.O_NOFOLLOW)
    identity=lambda value:(value.st_dev,value.st_ino,value.st_mode,value.st_size,value.st_mtime_ns,value.st_ctime_ns,value.st_nlink)
    try:
        before=os.fstat(fd)
        if not stat.S_ISREG(before.st_mode) or before.st_size>maximum:raise ValueError('Bounded regular notice original required')
        parts=[];size=0
        while True:
            check_parent_deadline();block=os.read(fd,min(65536,maximum+1-size))
            if not block:break
            size+=len(block)
            if size>maximum:raise ValueError('Notice original grew')
            parts.append(block)
        if size!=before.st_size or identity(before)!=identity(os.fstat(fd)) or identity(before)!=identity(file.lstat()):raise ValueError('Notice original identity changed')
        return b''.join(parts)
    finally:os.close(fd)

def notice_verifier_requirement(repo, directories, source_sha):
    """Only tracked immutable supplement declarations can add this phase."""
    required=False
    for directory in directories:
        file=Path(directory)/'index.json'
        if file.is_symlink() or not file.is_file() or file.stat().st_size>4*1024**2:raise ValueError('Bounded notice supplement index required')
        actual=bounded_notice_original(file,4*1024**2);relative=str(file.relative_to(repo))
        blob=subprocess.check_output(['git','rev-parse',source_sha+':'+relative],cwd=repo,text=True).strip()
        if not re.fullmatch(r'[0-9a-f]{40}',blob):raise ValueError('Exact immutable notice index blob required')
        size=int(subprocess.check_output(['git','cat-file','-s',blob],cwd=repo,text=True))
        if size>4*1024**2:raise ValueError('Immutable notice index byte budget')
        immutable=subprocess.check_output(['git','cat-file','blob',blob],cwd=repo)
        if len(immutable)!=size:raise ValueError('Immutable notice index size differs')
        if actual!=immutable:raise ValueError('Notice supplement index differs from immutable source')
        value=json.loads(actual)
        if value.get('schemaVersion')!=1 or not isinstance(value.get('entries'),list) or len(value['entries'])>512:raise ValueError('Exact bounded notice supplement index required')
        required=required or any(isinstance(row,dict) and isinstance(row.get('sourceOriginals'),dict) and 'attestation' in row['sourceOriginals'] for row in value['entries'])
    return required


def retain_notice_verifier_originals(output):
    """No copies: all fixed acquisition originals were pre-reserved together."""
    source=output/'notice-tools';receipt=source/'acquisition.original.json'
    if source.is_symlink() or not source.is_dir() or receipt.is_symlink() or not receipt.is_file() or receipt.stat().st_size>4*1024**2:raise ValueError('Closed notice verifier originals required')
    body=bounded_notice_original(receipt,4*1024**2);value=json.loads(body)
    refs=[value.get(role) for role in ['archive','executable','trustedRoot','checksums','request']]+value.get('acquisitionOriginals',[])
    if value.get('schemaVersion')!=1 or value.get('kind')!='reviewed-notice-attestation-verifier-originals' or len(refs)!=12:raise ValueError('Exact verifier original universe required')
    names={'acquisition.original.json'};total=len(body)
    for ref in refs:
        if not isinstance(ref,dict) or not isinstance(ref.get('path'),str) or ref['path'] in names or Path(ref['path']).is_absolute() or any(x in ('','.','..') for x in ref['path'].split('/')):raise ValueError('Exact verifier original coordinate required')
        names.add(ref['path']);file=source/ref['path'];node=source
        for part in ref['path'].split('/'):
            node=node/part
            if node.is_symlink():raise ValueError('Verifier original link rejected')
        if reference(file,source)!=ref:raise ValueError('Verifier original bytes differ')
        total+=ref['bytes']
    members=list(source.rglob('*'))
    if any(file.is_symlink() or not(file.is_file() or file.is_dir()) for file in members) or {str(file.relative_to(source)) for file in members if file.is_dir()}!={'http'}:raise ValueError('Verifier retained directory closed set differs')
    actual={str(file.relative_to(source)) for file in members if file.is_file()}
    if actual!=names or total>64*1024**2:raise ValueError('Verifier retained closed set/shared reservation differs')
    destination=output/'source-materials/notice-tools'
    if destination.parent.is_symlink() or not destination.parent.is_dir() or destination.parent.resolve()!=destination.parent:raise ValueError('Canonical source material retention parent required')
    if destination.exists() or destination.is_symlink():raise ValueError('Fresh verifier retention required')
    source.rename(destination)
    return reference(destination/'acquisition.original.json',output)

def produce(repo, output, target, environment=None, workspace_recipe='global-v1', notice_supplements=(), identity=None):
    """The ONE production core.

    `identity` is supplied by a caller that has ALREADY authenticated its context
    (the desktop build has no Actions event and must not pretend to). When it is
    omitted the CI wrapper derives it from the Actions environment exactly as
    before, so the public workflow contract is unchanged and unspoofable.
    """
    if workspace_recipe not in ('global-v1','api-ui-root-minimal-v2'):raise ValueError('Exact API workspace recipe required')
    repo, output = Path(repo).resolve(), Path(output).resolve()
    checked_supplements=[]
    if len(notice_supplements)>1 or any(relative!='packages/xpod-api/notice-supplements' for relative in notice_supplements):raise ValueError('Exact tracked notice supplement API directory required')
    for relative in notice_supplements:
        candidate=repo/relative
        if not relative or Path(relative).is_absolute() or any(part in ('','..','.') for part in relative.split('/')) or candidate.resolve()!=candidate or not candidate.is_dir():raise ValueError('Canonical tracked notice supplement directory required')
        actual={str(path.relative_to(repo)) for path in candidate.rglob('*') if path.is_file()}
        tracked=set(subprocess.check_output(['git','ls-files','--',relative],cwd=repo,text=True).splitlines())
        if len(actual)>512 or not actual or actual!=tracked or any(path.is_symlink() for path in candidate.rglob('*')):raise ValueError('Closed tracked notice supplement inputs required')
        checked_supplements.append(candidate)
    environment = dict(os.environ if environment is None else environment)
    target_info = target_identity(repo, target)
    before = source_state(repo)
    verifier_required=notice_verifier_requirement(repo,checked_supplements,before['sha'])
    workflow_invocation = identity is None
    if workflow_invocation:
        # The public CLI has exactly one way to establish context. There is no
        # environment variable that can replace it.
        identity = context(environment, before)
    if not isinstance(identity, dict) or identity.get('actualCheckoutSha') != before['sha']:
        # Both callers must bind to the ACTUAL checkout; a local identity cannot
        # name a different source than the tree the producer is reading.
        raise ValueError('Producer identity differs from the actual checkout')
    if before['status']:
        raise ValueError('Exact clean checkout required for API production')
    manifest = json.loads((repo / 'packages/xpod-api/package.json').read_text())
    version = manifest.get('version')
    if manifest.get('name') != '@undefineds.co/xpod-api' or not isinstance(version, str):
        raise ValueError('API producer manifest missing')
    if identity.get('kind') == 'local-desktop-build':
        # A desktop build has no Actions run identity; it still must write into one
        # fresh, clearly owned directory and never into the source tree.
        if output.parent != repo / '.test-data' or not output.name.startswith('api-capability-'):
            raise ValueError('Fresh owned desktop output path required')
    elif output.parent != repo / '.test-data' or output.name != f'api-product-{identity["runId"]}-{identity["runAttempt"]}-{target}':
        raise ValueError('Fresh owned CI output path required')
    if output.parent.is_symlink():
        raise ValueError('Owned CI parent must not be a symlink')
    output.mkdir(mode=0o700)
    evidence = output / 'evidence'
    evidence.mkdir(mode=0o700)
    identity.update(target=target, version=version)
    receipt = dict(schemaVersion=1, kind='api-module-product-production', status='failed', context=identity,
                   sourceBefore=before, sourceAfter=None, phases=[], archive=None, packRaw=None, materials={},
                   rss=dict(enforced=False, observation='POSIX cumulative waited-child maximum; not group aggregate', cumulativeWaitedChildMaxRSSBytes=None),
                   published=False, releaseQualified=False, consumerValidated=False, legalClearance=False, nativeAdmission=False,
                   blockers=['controlled-preview-only', 'source-native-legal-consumer-release-admission-unverified', 'other-platform-products-unverified'])
    if checked_supplements:
        receipt['noticeSupplementInputs']=[dict(directory=str(directory.relative_to(repo)),files=[str(path.relative_to(repo)) for path in sorted(directory.rglob('*')) if path.is_file()]) for directory in checked_supplements]
    if workspace_recipe!='global-v1':receipt['workspaceRecipe']=workspace_recipe
    spec = importlib.util.spec_from_file_location('api_product_supervise', repo / 'scripts/agentfs-native-ci/supervise.py')
    supervise = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(supervise)
    source_spec = importlib.util.spec_from_file_location('module_source_materials', repo / 'scripts/lib/module-source-materials.py')
    source_materials = importlib.util.module_from_spec(source_spec)
    source_spec.loader.exec_module(source_materials)
    build_inputs = None
    limits = json.loads((repo / 'scripts/lib/module-artifact-limits.json').read_text())
    retained = 0
    def reserve(count):
        nonlocal retained
        check_parent_deadline()
        if type(count) is not int or count < 0 or retained + count > limits['sourceMaterialBytes']:
            raise ValueError('Unified API/source/native retained byte budget')
        retained += count
    started = time.monotonic()
    try:
        initial_free = shutil.disk_usage(output).free
        receipt['resources'] = dict(freshRequiredBytes=FRESH_BYTES, floorBytes=FLOOR_BYTES, initialFreeBytes=initial_free)
        if initial_free < FRESH_BYTES:
            raise ValueError('Fresh API producer capacity below 8GiB')
        if verifier_required:reserve(64*1024**2)
        queue = list(phase_plan(repo, output, version, target, workspace_recipe=workspace_recipe, workspace_source_sha=before['sha'],notice_supplements=checked_supplements,notice_verifier_required=verifier_required))
        while queue:
            name, command, timeout = queue.pop(0)
            remaining = 50 * 60 - (time.monotonic() - started)
            if remaining <= 0:
                raise ValueError('API product overall deadline')
            cwd, scoped = repo, phase_environment(environment, name)
            if name=='notice-verifier-acquire':
                release = fetch_notice_verifier_release(repo, evidence, environment, started + 50 * 60) if workflow_invocation else None
                remaining = 50 * 60 - (time.monotonic() - started)
                request=dict(schemaVersion=1,deadlineUnixSeconds=time.time()+remaining,ceilingBytes=64*1024**2,supplements=list(map(str,checked_supplements)))
                if release is not None:request['releaseMetadata']=release
                with (evidence/'notice-verifier-request.original.json').open('x') as raw:json.dump(request,raw)
            stage, _ = supervise.run_stage(name, command, evidence, cwd, fresh_bytes=FLOOR_BYTES,
                                          stop_bytes=FLOOR_BYTES, timeout=min(timeout, remaining), environment=scoped)
            receipt['phases'].append(dict(name=name, receipt=reference(evidence / f'{name}.receipt.json', output),
                                          raw=reference(evidence / f'{name}.raw.log', output) if stage.get('rawClosedBeforeHash') is True else None))
            receipt['rss']['cumulativeWaitedChildMaxRSSBytes'] = waited_child_rss()
            if not closed_phase(stage):
                raise ValueError('API phase did not close successfully: ' + name)
            if name == ('postinstall' if workspace_recipe=='api-ui-root-minimal-v2' else 'install'):
                build_inputs = source_materials.capture_inputs(repo, output)
        with parent_finalization_deadline(started+50*60):
            if verifier_required:receipt['noticeVerifierOriginals']=retain_notice_verifier_originals(output)
            after = source_state(repo)
            if after != before:
                raise ValueError('Tracked source changed during product production')
            packed = json.loads((evidence / 'pack-result.raw.log').read_text())
            declaration = json.loads((evidence / 'declarations.raw.log').read_text())
            if declaration.get('name') != target_info['name']:
                raise ValueError('Canonical target declaration differs from actual host product')
            receipt.update(collect_facts(output, packed, before['sha'], version, declaration, target))
            receipt['sourceMaterials'] = source_materials.capture_outputs(repo, output, build_inputs, receipt['phases'], receipt['archive'])
            receipt.update(status='controlled-preview-materials', sourceAfter=after, packRaw=reference(evidence / 'pack.raw.log', output))
    except BaseException as error:
        receipt['failure'] = f'{type(error).__name__}: {error}'
        raise
    finally:
        failed_tools=output/'notice-tools'
        if failed_tools.exists() and receipt.get('status')=='failed':
            try:
                if failed_tools.is_symlink():raise ValueError('Failed verifier links rejected')
                failed_count=0;failed_bytes=0
                for file in failed_tools.rglob('*'):
                    failed_count+=1
                    if failed_count>32:raise ValueError('Failed verifier diagnostic member bound')
                    info=file.lstat()
                    if stat.S_ISDIR(info.st_mode):continue
                    if not stat.S_ISREG(info.st_mode) or info.st_nlink!=1:raise ValueError('Failed verifier regular originals required')
                    failed_bytes+=info.st_size
                    if failed_bytes>64*1024**2:raise ValueError('Failed verifier diagnostic retained bound')
                destination=output/'source-materials/notice-tools'
                if destination.exists() or destination.parent.is_symlink() or not destination.parent.is_dir() or destination.parent.resolve()!=destination.parent:raise ValueError('Owned failed verifier retention parent required')
                failed_tools.rename(destination)
                receipt['failedNoticeVerifierOriginals']=dict(path='source-materials/notice-tools',scope='failed/partial diagnostic originals only; no tool/source authority')
            except BaseException as retain_error:receipt['noticeVerifierRetentionError']=type(retain_error).__name__
        receipt['elapsedSeconds'] = time.monotonic() - started
        with (output / 'producer.receipt.json').open('x') as destination:
            json.dump(receipt, destination, indent=2)
    return receipt


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--out', required=True)
    parser.add_argument('--target', required=True)
    parser.add_argument('--workspace-recipe',choices=['global-v1','api-ui-root-minimal-v2'],default='global-v1')
    parser.add_argument('--notice-supplement',action='append',default=[])
    args = parser.parse_args(argv)
    # Keep the read token in parent-owned data. Git and Bun probes launched before
    # the supervised phases must also inherit an environment without credentials.
    environment = dict(os.environ)
    for key in GITHUB_READ_TOKEN_KEYS:
        os.environ.pop(key, None)
    result = produce(Path(__file__).resolve().parent.parent, Path(args.out), args.target,
                     environment=environment, workspace_recipe=args.workspace_recipe,
                     notice_supplements=args.notice_supplement)
    print(json.dumps(result))
    return result


def produce_for_local_build(request):
    """Dedicated PROGRAMMATIC entry for a non-CI caller (the desktop build).

    This is deliberately NOT reachable from the public CLI: `main()` never calls
    it, and no environment variable selects it. The caller must already have its
    own context and passes it as structured data, so nothing here can be mistaken
    for Actions authentication. The production core still re-checks the actual
    checkout, the target, and the owned output path.
    """
    if not isinstance(request, dict):
        raise ValueError('Structured local producer request required')
    if set(request) - {'repo', 'output', 'target', 'identity', 'workspaceRecipe', 'noticeSupplements'}:
        raise ValueError('Undeclared local producer request field')
    identity = request.get('identity')
    if not isinstance(identity, dict) or identity.get('kind') != 'local-desktop-build':
        raise ValueError('Explicit local-desktop-build identity required')
    return produce(Path(request['repo']), Path(request['output']), request['target'],
                   identity=identity,
                   workspace_recipe=request.get('workspaceRecipe', 'api-ui-root-minimal-v2'),
                   notice_supplements=tuple(request.get('noticeSupplements') or ()))


if __name__ == '__main__':
    # Two modes only: the public CLI, or the dedicated programmatic entry used by
    # the desktop adapter (`--local-request -` reads one JSON object from stdin).
    if sys.argv[1:] == ['--local-request', '-']:
        print(json.dumps(produce_for_local_build(json.load(sys.stdin))))
    else:
        main()
