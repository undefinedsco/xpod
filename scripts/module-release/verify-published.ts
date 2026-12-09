#!/usr/bin/env bun
/**
 * Registry read-back for a module release (docs/module-publication-v2.md §3 step 5).
 *
 * For each locally built tarball: the registry's exact version must carry the same
 * integrity and serve identical bytes, and its npm provenance statement must name
 * this repository, the staging branch, this commit and this workflow run. Finally
 * `npm audit signatures` checks the registry signatures and attestations of a clean
 * install of exactly these versions. The downloaded copies are written to --out so
 * the next step installs what users will get.
 *
 * Usage: EXPECTED_REPOSITORY=owner/repo EXPECTED_SHA=<sha> EXPECTED_RUN=<run id> \
 *   bun scripts/module-release/verify-published.ts <a.tgz> [<b.tgz> ...] --out <dir>
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const REGISTRY = 'https://registry.npmjs.org';
const SLSA_PROVENANCE = 'https://slsa.dev/provenance/v1';

/**
 * `existing` names packages this run found already published with the same bytes: their
 * provenance stays the run that published them, so only its commit and run are not this run's.
 */
export interface Expected { repository: string; sha: string; run: string; existing?: string[] }
interface Attestation { predicateType: string; bundle: { dsseEnvelope: { payload: string } } }

export function packageIdentity(tarball: string): { name: string; version: string } {
  const result = spawnSync('tar', ['-xzOf', tarball, 'package/package.json'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`cannot read package.json from ${tarball}`);
  const manifest = JSON.parse(result.stdout);
  return { name: manifest.name, version: manifest.version };
}

/**
 * A first publish reaches the registry's version endpoint, its packument and its
 * attestations at different times; 404 and 5xx right after publishing are
 * propagation, so they are retried until the wait is spent.
 */
export async function waitForRegistry<T>(read: () => Promise<Response>, parse: (response: Response) => Promise<T>,
  { waitMs = 10 * 60_000, firstDelayMs = 5_000, sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms)) } = {}): Promise<T> {
  const deadline = Date.now() + waitMs;
  for (let delay = firstDelayMs; ; delay = Math.min(delay * 2, 60_000)) {
    let reason: string;
    try {
      const response = await read();
      if (response.ok) return await parse(response);
      if (response.status !== 404 && response.status < 500) throw new Error(`${response.url} answered ${response.status}`);
      reason = `answered ${response.status}`;
    } catch (error) {
      if (error instanceof Error && / answered 4\d\d$/u.test(error.message)) throw error;
      reason = error instanceof Error ? error.message : String(error);
    }
    if (Date.now() + delay > deadline) throw new Error(`registry not ready after ${Math.round(waitMs / 1000)}s: ${reason}`);
    await sleep(delay);
  }
}

/**
 * The tarball of a just-approved first publish can 404 on the CDN after the metadata
 * already names it; wait it out like the metadata instead of comparing an error body.
 */
export function registryTarball(url: string, options: Parameters<typeof waitForRegistry>[2] = {},
  read = () => fetch(url, { signal: AbortSignal.timeout(120_000) })): Promise<Buffer> {
  return waitForRegistry(read, async response => Buffer.from(await response.arrayBuffer()), options);
}

function json(url: string): Promise<any> {
  return waitForRegistry(() => fetch(url, { signal: AbortSignal.timeout(30_000) }), response => response.json());
}

/** The SLSA provenance statement must bind this package digest to this repo, branch, commit and run. */
export function provenanceProblems(statement: any, name: string, sha512Hex: string, expected: Expected): string[] {
  const problems: string[] = [];
  const subject = (statement?.subject ?? []).find((row: any) => row?.digest?.sha512 === sha512Hex);
  if (!subject || !String(subject.name).startsWith(`pkg:npm/${name.replace('@', '%40')}@`)) problems.push('provenance subject does not match the package digest');
  const workflow = statement?.predicate?.buildDefinition?.externalParameters?.workflow ?? {};
  if (workflow.repository !== `https://github.com/${expected.repository}`) problems.push(`provenance repository is ${workflow.repository}`);
  if (workflow.ref !== 'refs/heads/staging') problems.push(`provenance ref is ${workflow.ref}`);
  if (workflow.path !== '.github/workflows/module-release.yml') problems.push(`provenance workflow is ${workflow.path}`);
  const commit = provenanceCommit(statement);
  const invocation = String(statement?.predicate?.runDetails?.metadata?.invocationId ?? '');
  if (expected.existing?.includes(name)) {
    if (!commit || !/^[a-f0-9]{40}$/u.test(commit)) problems.push(`provenance commit is ${commit}`);
    if (!/\/actions\/runs\/\d+\//u.test(invocation)) problems.push(`provenance run is ${invocation}`);
    return problems;
  }
  if (commit !== expected.sha) problems.push(`provenance commit is ${commit}`);
  if (!invocation.includes(`/actions/runs/${expected.run}/`)) problems.push(`provenance run is ${invocation}`);
  return problems;
}

/** The commit the SLSA statement says built the package. */
export function provenanceCommit(statement: any): string | undefined {
  return (statement?.predicate?.buildDefinition?.resolvedDependencies ?? []).find((row: any) => row?.digest?.gitCommit)?.digest?.gitCommit;
}

/** True when the published manifest depends on a tarball it carries itself. */
export function embedsWorkspacePackages(manifest: { dependencies?: Record<string, unknown> }): boolean {
  return Object.values(manifest.dependencies ?? {}).some(value => typeof value === 'string' && value.startsWith('file:'));
}

export async function verifyPublished(tarballs: string[], out: string, expected: Expected,
  commits: Record<string, string> = {}): Promise<string[]> {
  const failures: string[] = [];
  mkdirSync(out, { recursive: true });
  const installs: string[] = [];
  let verified = 0;
  for (const tarball of tarballs) {
    const { name, version } = packageIdentity(tarball);
    const local = readFileSync(tarball);
    const integrity = `sha512-${createHash('sha512').update(local).digest('base64')}`;
    const metadata = await json(`${REGISTRY}/${name.replace('/', '%2f')}/${version}`);
    // npm install resolves through the abbreviated packument, which can lag the version endpoint.
    await waitForRegistry(() => fetch(`${REGISTRY}/${name.replace('/', '%2f')}`, { headers: { accept: 'application/vnd.npm.install-v1+json' }, signal: AbortSignal.timeout(30_000) }),
      async response => { if (!(await response.json()).versions?.[version]) throw new Error(`packument lacks ${version}`); });
    if (metadata.dist?.integrity !== integrity) { failures.push(`${name}@${version}: registry integrity differs from the built tarball`); continue; }
    const remote = await registryTarball(metadata.dist.tarball);
    if (!remote.equals(local)) { failures.push(`${name}@${version}: registry tarball bytes differ`); continue; }
    writeFileSync(path.join(out, path.basename(tarball)), remote);
    const attestations = await json(`${REGISTRY}/-/npm/v1/attestations/${name.replace('/', '%2f')}@${version}`)
      .catch(() => ({ attestations: [] })) as { attestations: Attestation[] };
    const provenance = attestations.attestations.find(row => row.predicateType === SLSA_PROVENANCE);
    if (!provenance) { failures.push(`${name}@${version}: no SLSA provenance attestation`); continue; }
    const statement = JSON.parse(Buffer.from(provenance.bundle.dsseEnvelope.payload, 'base64').toString('utf8'));
    for (const problem of provenanceProblems(statement, name, createHash('sha512').update(local).digest('hex'), expected)) failures.push(`${name}@${version}: ${problem}`);
    commits[path.basename(tarball)] = provenanceCommit(statement) ?? '';
    verified += 1;
    // A module that embeds same-source workspace packages (CSS: file:./vendor/*.tgz) is installed
    // by the CLI inside its own directory; npm cannot resolve those specifiers from a consumer
    // project. Its install from the registry is the *-registry-install job's to prove.
    if (!embedsWorkspacePackages(metadata)) installs.push(`${name}@${version}`);
  }
  if (verified === tarballs.length && installs.length) {
    // Cryptographic check of registry signatures and attestations, on a clean install of exactly these versions.
    const project = mkdtempSync(path.join(tmpdir(), 'xpod-audit-signatures-'));
    try {
      writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'audit', private: true }));
      const install = spawnSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', ...installs], { cwd: project, encoding: 'utf8' });
      if (install.status !== 0) failures.push(`npm install of published versions failed: ${install.error?.message ?? install.stderr.slice(0, 600)}`);
      else {
        const audit = spawnSync('npm', ['audit', 'signatures'], { cwd: project, encoding: 'utf8' });
        if (audit.status !== 0) failures.push(`npm audit signatures failed: ${audit.error?.message ?? (audit.stdout + audit.stderr).slice(0, 600)}`);
      }
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  }
  return failures;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const at = args.indexOf('--out');
  const out = at === -1 ? undefined : args[at + 1];
  const tarballs = args.filter((value, index) => index !== at && index !== at + 1);
  const expected = { repository: process.env.EXPECTED_REPOSITORY ?? '', sha: process.env.EXPECTED_SHA ?? '', run: process.env.EXPECTED_RUN ?? '',
    existing: JSON.parse(process.env.EXISTING_PACKAGES || '[]') as string[] };
  if (!out || !tarballs.length || !expected.repository || !expected.sha || !expected.run) {
    console.error('usage: EXPECTED_REPOSITORY=… EXPECTED_SHA=… EXPECTED_RUN=… verify-published.ts <a.tgz> [...] --out <dir>');
    process.exit(64);
  }
  const commits: Record<string, string> = {};
  const failures = await verifyPublished(tarballs.map(file => path.resolve(file)), path.resolve(out), expected, commits);
  // The module tag goes on the commit that built the module's own package (client.tgz rides with the CLI).
  const own = Object.entries(commits).filter(([file]) => file !== 'client.tgz').map(([, commit]) => commit);
  if (!failures.length && process.env.GITHUB_OUTPUT && own.length) {
    if (new Set(own).size !== 1) failures.push(`packages were built from different commits: ${own.join(', ')}`);
    else appendFileSync(process.env.GITHUB_OUTPUT, `tag-sha=${own[0]}\n`);
  }
  for (const failure of failures) console.error(`FAIL ${failure}`);
  if (!failures.length) console.log(`ok   ${tarballs.length} package(s) match the registry, provenance and signatures`);
  process.exit(failures.length ? 1 : 0);
}
