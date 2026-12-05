// Assemble the owned Pi Durable candidate upload root from the actual producer
// work directory. This records controlled producer evidence only: it publishes
// nothing, releases nothing, and confers no consumer, legal or native admission.
//
// Usage: record-product.ts BUILD_ROOT UPLOAD_ROOT TARGET VERSION
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MODULE_TARGETS, modulePackageName } from '../../packages/xpod-cli/src/module-catalog';
import { indexProductArchiveOnDisk } from '../lib/independent-admission/product-disk-inventory';
import { parsePhysicalPackReceipt } from '../lib/physical-pack-receipt';
import {
  PI_DURABLE_EMITTED_MAP, PI_DURABLE_EMITTED_MAP_LIMIT, PI_DURABLE_PRODUCER_KIND,
  PI_DURABLE_PRODUCT_MATERIAL_ROLE, PI_DURABLE_PRODUCT_WORKFLOW,
} from './product-contract';
import { piDurableEmittedMapBinding } from './build-provenance';
import { isCandidateVersion } from './product-version';

const REPOSITORY = 'undefinedsco/xpod';
const PACK_LIMIT = 1024 ** 2;
const LOG_LIMIT = 1024 ** 2;
const INPUTS_LIMIT = 8 * 1024 ** 2;
const MAX_ARCHIVE_BYTES = 32 * 1024 ** 2;
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const root = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'));

function fail(message: string): never {
  throw new Error('Pi Durable product receipt: ' + message);
}

function environment(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || !value) fail('missing ' + name);
  return value;
}

function positive(value: string, name: string): number {
  if (!/^[1-9][0-9]*$/u.test(value) || !Number.isSafeInteger(Number(value))) fail('exact positive ' + name + ' required');
  return Number(value);
}

function commit(value: string, name: string): string {
  if (!/^[0-9a-f]{40}$/u.test(value)) fail('exact 40-character lowercase ' + name + ' required');
  return value;
}

/** Git is the only authority for the actual checkout; stdout-only reads. */
function git(args: string[]): string {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  if (result.error || result.status !== 0) fail('successful parent checkout Git read required');
  return result.stdout;
}

function sourceState(): { sha: string; status: string } {
  const sha = commit(git(['rev-parse', 'HEAD']).trim(), 'checkout SHA');
  return { sha, status: git(['status', '--porcelain', '--untracked-files=all']).trim() };
}

/** Bounded ordinary file, read exactly once into memory. */
function read(file: string, maximum: number, name: string): Buffer {
  let stat;
  try { stat = lstatSync(file); } catch { return fail('missing ' + name); }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) fail('ordinary single-link ' + name + ' required');
  if (stat.size < 1 || stat.size > maximum) fail('bounded ' + name + ' required');
  const bytes = readFileSync(file);
  if (bytes.length !== stat.size) fail('changed ' + name);
  return bytes;
}

function parseJson(bytes: Buffer, name: string): any {
  try { return JSON.parse(bytes.toString('utf8')); } catch { return fail('valid JSON ' + name + ' required'); }
}

function ordinaryDirectory(directory: string, name: string): void {
  let stat;
  try { stat = lstatSync(directory); } catch { return fail('existing ' + name + ' required'); }
  if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(directory) !== directory) {
    fail(name + ' must be an ordinary directory');
  }
}

if (process.argv.length !== 6) fail('usage: record-product.ts BUILD_ROOT UPLOAD_ROOT TARGET VERSION');
const [buildArgument, uploadArgument, target, version] = process.argv.slice(2) as [string, string, string, string];
if (realpathSync(process.cwd()) !== root) fail('run from the Xpod root');
const buildRoot = path.resolve(buildArgument);
const uploadRoot = path.resolve(uploadArgument);
if (path.dirname(uploadRoot) !== buildRoot) fail('UPLOAD_ROOT must be a fresh child of BUILD_ROOT');
ordinaryDirectory(buildRoot, 'BUILD_ROOT');
if (existsSync(uploadRoot)) fail('UPLOAD_ROOT must not already exist');

const targetInfo = MODULE_TARGETS.find(row => `${row.platform}-${row.arch}` === target);
if (!targetInfo) fail('module catalog target required');
if (targetInfo.platform !== process.platform || targetInfo.arch !== process.arch) fail('producer host/target mismatch');
const packageName = modulePackageName('pi-durable', targetInfo.platform, targetInfo.arch);
if (!packageName) fail('catalog package identity required');
if (!isCandidateVersion(version)) fail('exact candidate version required');

const repository = environment('GITHUB_REPOSITORY');
const workflowRef = environment('GITHUB_WORKFLOW_REF');
const repositoryPrefix = `${repository}/`;
if (!workflowRef.startsWith(repositoryPrefix)) fail('workflow ref outside the repository');
const context = {
  repository,
  workflowPath: workflowRef.slice(repositoryPrefix.length).split('@')[0] ?? '',
  workflowRef,
  workflowSha: commit(environment('GITHUB_WORKFLOW_SHA'), 'workflow SHA'),
  runId: positive(environment('GITHUB_RUN_ID'), 'run id'),
  runAttempt: positive(environment('GITHUB_RUN_ATTEMPT'), 'run attempt'),
  runHeadSha: commit(environment('GITHUB_SHA'), 'run head SHA'),
  githubSha: commit(environment('GITHUB_SHA'), 'github SHA'),
  event: environment('GITHUB_EVENT_NAME'),
  actualCheckoutSha: '',
  target,
  version,
};
if (context.repository !== REPOSITORY) fail('repository mismatch');
if (context.workflowPath !== PI_DURABLE_PRODUCT_WORKFLOW
  || !context.workflowRef.startsWith(`${REPOSITORY}/${PI_DURABLE_PRODUCT_WORKFLOW}@`)) fail('expected Pi Durable product workflow required');
if (context.event !== 'workflow_dispatch') fail('exact dispatched workflow required');
if (context.runHeadSha !== context.githubSha) fail('event head and workflow checkout differ');
if (context.workflowSha !== context.runHeadSha) fail('workflow revision and run head differ');

const before = sourceState();
if (before.status) fail('exact clean checkout required before recording');
if (before.sha !== context.githubSha) fail('actual checkout differs from workflow SHA');
context.actualCheckoutSha = before.sha;

const claimedSource = parseJson(read(path.join(buildRoot, 'source-before.json'), 4096, 'source-before.json'), 'source-before.json');
if (Object.keys(claimedSource ?? {}).sort().join(',') !== 'sha,status'
  || claimedSource.sha !== before.sha || claimedSource.status !== '') {
  fail('workflow source-before differs from actual checkout');
}

const candidate = path.join(buildRoot, 'candidate');
ordinaryDirectory(candidate, 'candidate');
const archivePath = path.join(candidate, 'pi-durable.tgz');
const archiveBytes = read(archivePath, MAX_ARCHIVE_BYTES, 'candidate archive');
const inputsBytes = read(path.join(candidate, 'inputs.json'), INPUTS_LIMIT, 'build inputs');
const emittedMapBytes = read(path.join(candidate, PI_DURABLE_EMITTED_MAP), PI_DURABLE_EMITTED_MAP_LIMIT, 'emitted source map');
const packBytes = read(path.join(buildRoot, 'pack-result.json'), PACK_LIMIT, 'pack result');
const bunBytes = read(path.join(buildRoot, 'bun-consumer.log'), LOG_LIMIT, 'Bun consumer log');
const nodeBytes = read(path.join(buildRoot, 'node-consumer.log'), LOG_LIMIT, 'Node consumer log');
// Both consumers run the same verifier, whose success line is the positive
// marker: silence or an arbitrary nonempty log is not consumer evidence.
const verified = `Verified ${packageName}@${version} first-use install,`;
for (const [name, bytes] of [['Bun consumer log', bunBytes], ['Node consumer log', nodeBytes]] as const) {
  if (!bytes.toString('utf8').split(/\r?\n/u).some(line => line.startsWith(verified))) {
    fail('successful ' + name + ' verification line required');
  }
}

const pack = parsePhysicalPackReceipt(packBytes, fail);
const disk = await indexProductArchiveOnDisk(archivePath);
let manifest: any;
let build: any;
let archiveIdentity: { sha256: string; integrity: string; bytes: number };
let members: number;
try {
  manifest = parseJson(disk.readMember('package.json', INPUTS_LIMIT), 'archive manifest');
  build = parseJson(disk.readMember('provenance/build.json', INPUTS_LIMIT), 'archive build provenance');
  members = disk.members.length;
  archiveIdentity = disk.archive;
  if (manifest?.name !== packageName || manifest.version !== version || manifest.private !== false
    || manifest.xpodModule?.id !== 'pi-durable' || manifest.xpodModule.entry !== 'entry.mjs'
    || manifest.xpodModule.platform !== targetInfo.platform || manifest.xpodModule.arch !== targetInfo.arch) {
    fail('candidate manifest identity mismatch');
  }
  if (build?.version !== version || build.target !== target || build.sourceCommit !== before.sha
    || build.inputsSha256 !== sha256(inputsBytes)) fail('archive build provenance differs from retained inputs');
  if (piDurableEmittedMapBinding(build)?.sha256 !== sha256(emittedMapBytes)) fail('archive build provenance differs from emitted source map');
  if (archiveIdentity.sha256 !== pack.sha256 || archiveIdentity.integrity !== pack.integrity
    || archiveIdentity.bytes !== archiveBytes.length || archiveIdentity.sha256 !== sha256(archiveBytes)) {
    fail('pack JSON differs from emitted archive');
  }
  if (pack.members !== members) fail('pack member count differs from emitted archive');
} finally {
  disk.dispose();
}

const after = sourceState();
if (after.status || after.sha !== before.sha) fail('exact clean checkout required after recording');

const reference = (file: string, bytes: Buffer) => ({ path: file, bytes: bytes.length, sha256: sha256(bytes) });
const receipt = {
  schemaVersion: 1,
  kind: PI_DURABLE_PRODUCER_KIND,
  status: PI_DURABLE_PRODUCT_MATERIAL_ROLE,
  context,
  sourceBefore: claimedSource,
  sourceAfter: after,
  archive: {
    path: 'product.tgz',
    bytes: archiveIdentity.bytes,
    sha256: archiveIdentity.sha256,
    integrity: archiveIdentity.integrity,
    members,
  },
  packRaw: reference('evidence/pack.raw.log', packBytes),
  inputs: reference('inputs.json', inputsBytes),
  emittedSourceMap: reference(PI_DURABLE_EMITTED_MAP, emittedMapBytes),
  bunConsumer: reference('evidence/bun-consumer.raw.log', bunBytes),
  nodeConsumer: reference('evidence/node-consumer.raw.log', nodeBytes),
  published: false,
  releaseQualified: false,
  consumerValidated: false,
  legalClearance: false,
  nativeAdmission: false,
};
// Assemble into a private sibling first: the advertised upload root appears only
// through the final rename, so a partial tree is never observable there.
const staging = mkdtempSync(path.join(buildRoot, '.upload-'));
try {
  mkdirSync(path.join(staging, 'evidence'), { mode: 0o700 });
  writeFileSync(path.join(staging, 'product.tgz'), archiveBytes, { flag: 'wx', mode: 0o600 });
  writeFileSync(path.join(staging, 'inputs.json'), inputsBytes, { flag: 'wx', mode: 0o600 });
  writeFileSync(path.join(staging, PI_DURABLE_EMITTED_MAP), emittedMapBytes, { flag: 'wx', mode: 0o600 });
  writeFileSync(path.join(staging, 'evidence/pack.raw.log'), packBytes, { flag: 'wx', mode: 0o600 });
  writeFileSync(path.join(staging, 'evidence/bun-consumer.raw.log'), bunBytes, { flag: 'wx', mode: 0o600 });
  writeFileSync(path.join(staging, 'evidence/node-consumer.raw.log'), nodeBytes, { flag: 'wx', mode: 0o600 });
  writeFileSync(path.join(staging, 'producer.receipt.json'), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  if (sha256(read(path.join(staging, 'product.tgz'), MAX_ARCHIVE_BYTES, 'uploaded archive')) !== archiveIdentity.sha256) {
    fail('copied archive differs from candidate');
  }
  if (existsSync(uploadRoot)) fail('UPLOAD_ROOT already exists');
  renameSync(staging, uploadRoot);
} catch (error) {
  rmSync(staging, { recursive: true, force: true });
  throw error;
}
console.log(JSON.stringify({ uploadRoot, archive: receipt.archive, source: after.sha }));
