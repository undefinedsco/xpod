#!/usr/bin/env bun
/**
 * Promote a module version that module-release already published to `next` and checked
 * from the registry, without rebuilding it (docs/module-publication-v2.md §10.7 P12).
 * A rebuild cannot reproduce a package that carries its producing run's identity (CSS),
 * and the four-platform registry installs already ran when the version was published.
 *
 * For each package (the CLI also promotes the exact client it depends on; a module also its
 * same-version materials companion when one was published) the registry
 * provenance must name this repository, staging and module-release.yml and bind the
 * published digest. The module tag goes on the commit that built the module's package.
 *
 * Usage: bun scripts/module-release/promote-existing.ts --module <id> --version <exact>
 *   prints `packages=<json>` and `tag-sha=<commit>` (also to $GITHUB_OUTPUT when set).
 */
import { appendFileSync } from 'node:fs';
import { moduleDefinition } from '../../packages/xpod-cli/src/module-catalog';
import { provenanceCommit, provenanceProblems, waitForRegistry } from './verify-published';

const REGISTRY = 'https://registry.npmjs.org';
const SLSA_PROVENANCE = 'https://slsa.dev/provenance/v1';
const CLIENT = '@undefineds.co/xpod-client';

type Fetch = (url: string) => Promise<Response>;
const read = (fetchUrl: Fetch, url: string) => waitForRegistry(() => fetchUrl(url), response => response.json(), { waitMs: 60_000 });

/** The packages one promotion moves: the module's own and its materials companion, plus the CLI's exact client. */
export async function promotionPackages(module: string, version: string, fetchUrl: Fetch = fetch): Promise<{ name: string; version: string }[]> {
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(version)) throw new Error(`exact version required, got ${version}`);
  // The CLI is not a catalog module; every promotable module publishes one package.
  const definition = module === 'cli' ? undefined : moduleDefinition(module);
  if (module !== 'cli' && !(definition && 'crossPlatform' in definition && definition.crossPlatform)) {
    throw new Error(`${module} is not a single-package module that promote-existing can move`);
  }
  const name = definition ? definition.packagePrefix : '@undefineds.co/xpod-cli';
  const packages = [{ name, version }];
  if (module === 'cli') {
    const manifest = await read(fetchUrl, `${REGISTRY}/${name.replace('/', '%2f')}/${version}`);
    const client = manifest.dependencies?.[CLIENT];
    if (typeof client !== 'string' || !/^\d+\.\d+\.\d+/u.test(client)) throw new Error(`${name}@${version} does not pin an exact ${CLIENT}`);
    packages.push({ name: CLIENT, version: client });
  } else {
    // Build evidence that left the installed package is published beside it at the same version (P14).
    const materials = `${name}-materials`;
    const companion = await fetchUrl(`${REGISTRY}/${materials.replace('/', '%2f')}/${version}`);
    if (companion.ok) packages.push({ name: materials, version });
    else if (companion.status !== 404) throw new Error(`${materials}@${version}: registry answered ${companion.status}`);
  }
  return packages;
}

/** Problems with one published version's provenance, and the commit that built it. */
export async function publishedProvenance(pkg: { name: string; version: string }, repository: string, fetchUrl: Fetch = fetch)
  : Promise<{ problems: string[]; commit?: string }> {
  const coordinate = `${pkg.name}@${pkg.version}`;
  const metadata = await read(fetchUrl, `${REGISTRY}/${pkg.name.replace('/', '%2f')}/${pkg.version}`);
  const integrity = String(metadata.dist?.integrity ?? '');
  if (!integrity.startsWith('sha512-')) return { problems: [`${coordinate}: registry has no sha512 integrity`] };
  const digest = Buffer.from(integrity.slice('sha512-'.length), 'base64').toString('hex');
  const attestations = await read(fetchUrl, `${REGISTRY}/-/npm/v1/attestations/${pkg.name.replace('/', '%2f')}@${pkg.version}`)
    .catch(() => ({ attestations: [] })) as { attestations: { predicateType: string; bundle: { dsseEnvelope: { payload: string } } }[] };
  const provenance = attestations.attestations.find(row => row.predicateType === SLSA_PROVENANCE);
  if (!provenance) return { problems: [`${coordinate}: no SLSA provenance attestation`] };
  const statement = JSON.parse(Buffer.from(provenance.bundle.dsseEnvelope.payload, 'base64').toString('utf8'));
  // An already-published version keeps the commit and run that built it (P11, #333).
  const problems = provenanceProblems(statement, pkg.name, digest, { repository, sha: '', run: '', existing: [pkg.name] })
    .map(problem => `${coordinate}: ${problem}`);
  return { problems, commit: provenanceCommit(statement) };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const value = (flag: string) => args[args.indexOf(flag) + 1];
  const module = value('--module'), version = value('--version');
  const repository = process.env.GITHUB_REPOSITORY ?? 'undefinedsco/xpod';
  if (!module || !version || args.indexOf('--module') < 0 || args.indexOf('--version') < 0) {
    console.error('usage: promote-existing.ts --module <id> --version <exact>');
    process.exit(64);
  }
  const packages = await promotionPackages(module, version);
  const results = await Promise.all(packages.map(pkg => publishedProvenance(pkg, repository)));
  const problems = results.flatMap(result => result.problems);
  for (const problem of problems) console.error(`FAIL ${problem}`);
  if (problems.length) process.exit(1);
  const outputs = `packages=${JSON.stringify(packages)}\ntag-sha=${results[0].commit}\n`;
  process.stdout.write(outputs);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, outputs);
}
