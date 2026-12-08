import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { sha256File } from './manifest';
import { renderCliuiModificationNotice } from './promotion';

interface BuildMetafile {
  inputs: Record<string, { bytes: number; imports: { path: string; external?: boolean }[] }>;
  outputs: Record<string, { inputs: Record<string, { bytesInOutput: number }> }>;
}

interface PackageNotice {
  name: string;
  version: string;
  root: string;
  packageJsonSha256: string;
  declaredLicense: unknown;
  inputCount: number;
  vendored?: boolean;
  sourceAuthority?: NoticeFile;
  noticeStatus: 'collected-candidates' | 'missing-original';
  files: NoticeFile[];
}

interface NoticeFile {
  sourcePath: string;
  object: string;
  sha256: string;
  provenance?: unknown;
}

interface NoticeSupplement {
  directory?: string;
  authority?: NoticeFile;
  name: string;
  version: string;
  provenance: unknown;
  files: NoticeFile[];
}

interface GeneratedNoticeIndex {
  schemaVersion: number;
  bunVersion: string;
  prefixSha256: string;
  prefixBytes: number;
  provenance: unknown;
  files: NoticeFile[];
}

function supplements(directories?: string | string[]): Map<string, NoticeSupplement> {
  const entries = new Map<string, NoticeSupplement>();
  for (const directory of typeof directories === 'string' ? [directories] : directories ?? []) {
    const index = JSON.parse(readFileSync(path.join(directory, 'index.json'), 'utf8')) as { schemaVersion: number; entries: NoticeSupplement[] };
    if (index.schemaVersion !== 1 || !Array.isArray(index.entries)) { throw new Error('Invalid JavaScript notice supplements'); }
    for (const entry of index.entries) {
      const key = JSON.stringify([entry.name, entry.version]);
      if (typeof entry.name !== 'string' || !entry.name || typeof entry.version !== 'string' || !entry.version || !Array.isArray(entry.files) || entries.has(key)) {
        throw new Error('Invalid or duplicate JavaScript notice supplement');
      }
      for (const file of [...entry.files, ...(entry.authority ? [entry.authority] : [])]) {
        if (!/^[a-f0-9]{64}$/.test(file.sha256) || file.object !== `objects/${file.sha256}.txt`) { throw new Error('Unsafe JavaScript supplement object'); }
      }
      entries.set(key, { ...entry, directory });
    }
  }
  return entries;
}

function within(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function slash(file: string): string { return file.split(path.sep).join('/'); }

/** Nested package.json files used only for module type do not own a package. */
function packageOwner(file: string, dependencyRoot: string): { root: string; info: Record<string, unknown> } {
  let current = path.dirname(file);
  while (within(dependencyRoot, current)) {
    const manifest = path.join(current, 'package.json');
    if (existsSync(manifest)) {
      const info = JSON.parse(readFileSync(manifest, 'utf8')) as Record<string, unknown>;
      if (typeof info.name === 'string' && typeof info.version === 'string') { return { root: current, info }; }
    }
    if (current === dependencyRoot) { break; }
    current = path.dirname(current);
  }
  throw new Error(`No named package owner for bundler input: ${file}`);
}

/** Directory names used by published packages to ship license and notice text. */
export function isPackageNoticeDirectory(name: string): boolean {
  return /^(?:licen[cs]es|notices|third_party_notices)$/iu.test(name);
}

/** Root texts plus explicit license directories are candidates, not a complete per-file audit. */
function noticeCandidates(root: string): string[] {
  const files: string[] = [];
  const visit = (directory: string, insideNotices: boolean): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const filename = path.join(directory, entry.name);
      if (entry.isFile() && (insideNotices || /^(?:licen[cs]e|notice|copying|copyright)(?:[._-].*)?$/i.test(entry.name))) {
        files.push(filename);
      } else if (entry.isDirectory() && (insideNotices || isPackageNoticeDirectory(entry.name))) {
        visit(filename, true);
      }
    }
  };
  visit(root, false);
  return files.sort();
}

/** Inventory the exact portable JS bundle inputs; explicit vendored roots are shipped even when imports are external. */
/**
 * Target recorded for bundles that run on every platform. Recording the build host instead
 * made byte-identical JavaScript produce different notices on each runner.
 */
export const PORTABLE_JAVASCRIPT_TARGET = 'any';

export function collectJavascriptNotices(options: {
  metafile: string;
  stageRoot: string;
  repoRoot: string;
  /** Exact canonical installed roots declared by the build layout. */
  dependencyRoots?: readonly string[];
  destination: string;
  target: string;
  cli: string;
  bunVersion: string;
  supplements?: string | string[];
  /** Exact canonical first-party files admitted by the producer's boundary gate. */
  canonicalSources?: { root: string; files: readonly { path: string; sha256: string }[] };
  /** Explicit producer path projection, verified against the actual input bytes.
   * This changes output labels only; all existing source confinement still applies. */
  inputPaths?: readonly { physicalPath: string; logicalPath: string; sha256: string }[];
  /** Actual staged packages shipped independently of the bundler import graph. */
  vendoredRoots?: string[];
  requireVendoredOriginals?: boolean;
  /** Optional shared content-addressed output, confined to the actual stage. */
  sharedObjectRoot?: string;
  generated?: string;
  generatedProfile?: 'core' | 'client' | 'build-tools-esm' | 'build-tools-cjs' | 'output-esm' | 'preview' | 'afs-commands' | 'pi-durable';
}): string[] {
  // Producer metadata for portable JavaScript, not native ABI admission.
  if (options.target !== PORTABLE_JAVASCRIPT_TARGET && !/^[a-z][a-z0-9]*-[a-z][a-z0-9]*$/.test(options.target)) {
    throw new Error('Invalid JavaScript build target metadata');
  }
  const stageRoot = realpathSync(options.stageRoot);
  const repoRoot = realpathSync(options.repoRoot);
  const dependencyRoots = options.dependencyRoots === undefined ? [realpathSync(path.join(repoRoot, 'node_modules'))] : options.dependencyRoots.map(root => {
    if (path.basename(root) !== 'node_modules' || !within(repoRoot, root) || realpathSync(root) !== root) throw new Error('Invalid canonical dependency root');
    return root;
  });
  if (!dependencyRoots.length || new Set(dependencyRoots).size !== dependencyRoots.length) throw new Error('Invalid dependency root declaration');
  const dependencyPath = (root: string, file: string) => options.dependencyRoots === undefined
    ? `node_modules/${slash(path.relative(root, file))}` : slash(path.relative(repoRoot, file));
  const metadata = JSON.parse(readFileSync(options.metafile, 'utf8')) as BuildMetafile;
  if (!metadata.inputs || !metadata.outputs || Object.keys(metadata.inputs).length === 0 || Object.keys(metadata.outputs).length === 0) {
    throw new Error('Invalid JavaScript build metafile');
  }
  const projectedInputs = new Map<string, { logicalPath: string; sha256: string }>();
  const projectedLabels = new Set<string>();
  for (const binding of options.inputPaths ?? []) {
    if (!path.isAbsolute(binding.physicalPath) || !/^[a-f0-9]{64}$/.test(binding.sha256)
      || !binding.logicalPath || /[\\\x00-\x1f\x7f]/u.test(binding.logicalPath)
      || path.posix.isAbsolute(binding.logicalPath) || binding.logicalPath.split('/').some(part => !part || part === '.' || part === '..')
      || projectedInputs.has(binding.physicalPath) || projectedLabels.has(binding.logicalPath)) throw new Error('Invalid explicit input path binding');
    projectedInputs.set(binding.physicalPath, binding); projectedLabels.add(binding.logicalPath);
  }
  const usedProjections = new Set<string>(), emittedInputPaths = new Set<string>();
  const packages = new Map<string, PackageNotice>();
  const supplementIndex = supplements(options.supplements);
  const objects = new Map<string, string>();
  function registerPackage(root: string, info: Record<string, unknown>, label: string): PackageNotice {
    const packageJsonSha256 = sha256File(path.join(root, 'package.json'));
    const existing = packages.get(label);
    if (existing) {
      if (existing.packageJsonSha256 !== packageJsonSha256) { throw new Error('Bundled and vendored package metadata differs'); }
      return existing;
    }
    const notices: NoticeFile[] = noticeCandidates(root).map(file => {
      const sha256 = sha256File(file); const object = `objects/${sha256}.txt`;
      objects.set(object, file);
      return { sourcePath: slash(path.relative(root, file)), object, sha256 };
    });
    const supplemental = supplementIndex.get(JSON.stringify([info.name, info.version]));
    const supplementFile = (file: NoticeFile): NoticeFile => {
      const source = path.join(supplemental!.directory!, file.object);
      if (sha256File(source) !== file.sha256) { throw new Error(`JavaScript supplement hash mismatch: ${file.object}`); }
      objects.set(file.object, source);
      return { ...file, provenance: file.provenance ?? supplemental!.provenance };
    };
    for (const file of supplemental?.files ?? []) { notices.push(supplementFile(file)); }
    let sourceAuthority: NoticeFile | undefined;
    if (supplemental?.authority) {
      sourceAuthority = supplementFile(supplemental.authority);
      const authority = JSON.parse(readFileSync(path.join(supplemental.directory!, sourceAuthority.object), 'utf8'));
      if (authority.name !== info.name || authority.version !== info.version) { throw new Error('JavaScript supplement source version authority mismatch'); }
    }
    const entry: PackageNotice = { name: info.name as string, version: info.version as string, root: label, packageJsonSha256,
      declaredLicense: info.license ?? info.licenses ?? null, inputCount: 0,
      noticeStatus: notices.length ? 'collected-candidates' : 'missing-original', files: notices,
      ...(sourceAuthority ? { sourceAuthority } : {}) };
    packages.set(label, entry); return entry;
  }
  if (options.generatedProfile && !options.generated) { throw new Error('Generated JavaScript profile requires source provenance'); }
  let generated: GeneratedNoticeIndex | undefined;
  if (options.generated) {
    generated = JSON.parse(readFileSync(path.join(options.generated, 'index.json'), 'utf8')) as GeneratedNoticeIndex;
    if (options.generatedProfile) {
      if (!['core', 'client', 'build-tools-esm', 'build-tools-cjs', 'output-esm', 'preview', 'afs-commands', 'pi-durable'].includes(options.generatedProfile)) {
        throw new Error('Unsupported generated JavaScript profile');
      }
      const profile = JSON.parse(readFileSync(path.join(options.generated, `${options.generatedProfile}.json`), 'utf8'));
      if (profile.schemaVersion !== 1 || profile.bunVersion !== generated.bunVersion || profile.file?.sourcePath !== 'generated-prefix.js') {
        throw new Error('Unsupported generated JavaScript profile');
      }
      generated = { ...generated, prefixSha256: profile.prefixSha256, prefixBytes: profile.prefixBytes,
        provenance: { original: generated.provenance, profile: profile.provenance },
        files: [...generated.files.filter(file => file.sourcePath !== 'generated-prefix.js'), profile.file] };
    }
    if (generated.schemaVersion !== 1 || generated.bunVersion !== options.bunVersion ||
      !/^[a-f0-9]{64}$/.test(generated.prefixSha256) || !Number.isSafeInteger(generated.prefixBytes) || generated.prefixBytes < 0 || (generated.prefixBytes === 0 && !options.generatedProfile) ||
      !Array.isArray(generated.files) || !generated.files.length) {
      throw new Error('Unsupported generated JavaScript notice provenance');
    }
    const bytes = readFileSync(options.cli);
    const boundary = bytes.subarray(0, 3).toString() === '// ' ? 0 : bytes.indexOf('\n// ');
    const prefix = bytes.subarray(0, boundary);
    if (boundary < 0 || prefix.length !== generated.prefixBytes || createHash('sha256').update(prefix).digest('hex') !== generated.prefixSha256) {
      throw new Error('Generated JavaScript prefix differs from audited sources');
    }
    for (const file of generated.files) {
      if (!/^[a-f0-9]{64}$/.test(file.sha256) || file.object !== `objects/${file.sha256}.txt`) { throw new Error('Unsafe generated JavaScript notice object'); }
      const source = path.join(options.generated, file.object);
      if (sha256File(source) !== file.sha256) { throw new Error(`Generated JavaScript notice hash mismatch: ${file.object}`); }
      objects.set(file.object, source);
    }
  }
  const externalImports = new Set<string>();
  const inputs: { path: string; sha256: string; bytes: number; bytesInOutput: number; packageRoot?: string }[] = [];
  for (const [raw, input] of Object.entries(metadata.inputs)) {
    const candidate = path.resolve(stageRoot, raw);
    const binding = options.canonicalSources?.files.find(file => file.path === candidate);
    const canonical = binding !== undefined && options.canonicalSources !== undefined
      && path.basename(options.canonicalSources.root) === 'src'
      && realpathSync(options.canonicalSources.root) === options.canonicalSources.root
      && within(options.canonicalSources.root, candidate)
      && /^[a-f0-9]{64}$/.test(binding.sha256);
    if (!canonical && !dependencyRoots.some(root => within(root, candidate)) && !within(stageRoot, candidate)) { throw new Error(`Unexpected bundler input outside staging/dependencies: ${raw}`); }
    const filename = realpathSync(candidate);
    const dependencyRoot = dependencyRoots.find(root => within(root, filename));
    const dependency = dependencyRoot !== undefined;
    if (dependencyRoots.some(root => within(root, candidate)) && !dependency) throw new Error(`Unexpected bundler input outside staging/dependencies: ${raw}`);
    if (!dependency && !within(stageRoot, filename) && !(canonical && filename === candidate)) { throw new Error(`Unexpected bundler input outside staging/dependencies: ${raw}`); }
    if (canonical && sha256File(filename) !== binding!.sha256) throw new Error('Canonical source hash changed');
    if (!Number.isFinite(input.bytes) || input.bytes < 0 || !Array.isArray(input.imports)) { throw new Error(`Invalid bundler input: ${raw}`); }
    let packageRoot: string | undefined;
    if (dependency) {
      const owner = packageOwner(filename, dependencyRoot!);
      packageRoot = dependencyPath(dependencyRoot!, owner.root);
      const entry = registerPackage(owner.root, owner.info, packageRoot);
      entry.inputCount += 1;
    }
    let bytesInOutput = 0;
    for (const output of Object.values(metadata.outputs)) {
      const contribution = output.inputs?.[raw]?.bytesInOutput ?? 0;
      if (!Number.isFinite(contribution) || contribution < 0) { throw new Error(`Invalid output contribution: ${raw}`); }
      bytesInOutput += contribution;
    }
    const actualSha256 = sha256File(filename), projection = projectedInputs.get(candidate);
    if (projection && projection.sha256 !== actualSha256) throw new Error('Projected input bytes changed');
    if (projection) usedProjections.add(candidate);
    const inputPath = projection?.logicalPath ?? (dependency ? dependencyPath(dependencyRoot!, filename) : slash(path.relative(stageRoot, filename)));
    if (emittedInputPaths.has(inputPath)) throw new Error('Projected input path collision');
    emittedInputPaths.add(inputPath);
    inputs.push({
      path: inputPath,
      sha256: actualSha256, bytes: input.bytes, bytesInOutput,
      ...(packageRoot ? { packageRoot } : {}),
    });
    for (const imported of input.imports) {
      if (!imported.external) { continue; }
      let name = imported.path;
      if (path.isAbsolute(name)) {
        const importedRoot = dependencyRoots.find(root => within(root, name));
        if (importedRoot) { name = dependencyPath(importedRoot, name); }
        else if (within(stageRoot, name)) { name = slash(path.relative(stageRoot, name)); }
        else { throw new Error('Unexpected absolute external import outside staging/dependencies'); }
      }
      externalImports.add(name);
    }
  }
  if (usedProjections.size !== projectedInputs.size) throw new Error('Unused explicit input path binding');
  for (const declaredRoot of options.vendoredRoots ?? []) {
    const root = realpathSync(declaredRoot);
    const info = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as Record<string, unknown>;
    if (typeof info.name !== 'string' || !/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(info.name) || typeof info.version !== 'string' || !info.version) {
      throw new Error('Invalid vendored JavaScript package identity');
    }
    const entry = registerPackage(root, info, `node_modules/${info.name}`); entry.vendored = true;
    if (options.requireVendoredOriginals && entry.noticeStatus === 'missing-original') { throw new Error('Vendored JavaScript original notice missing'); }
  }
  const cliSha256 = sha256File(options.cli);
  // The file-level exception must bind an actual input and its retained original terms.
  const cliui = [...packages.values()].find(entry => entry.name === 'cliui' && entry.version === '8.0.1');
  const covered = cliui && inputs.find(input => input.packageRoot === cliui.root
    && input.path === `${cliui.root}/build/lib/string-utils.js`);
  const modification = covered && (() => {
    const sourceNotice = cliui!.files.find(file => file.sha256 === covered.sha256);
    const termsNotice = cliui!.files.find(file => {
      const provenance = file.provenance as { coveredSourcePath?: string; coveredSourceSha256?: string; fileDeclaredLicense?: string } | undefined;
      return file.sourcePath === 'npm fixed upstream LICENSE' && provenance?.fileDeclaredLicense === 'Artistic-2.0'
        && provenance.coveredSourcePath === 'build/lib/string-utils.js' && provenance.coveredSourceSha256 === covered.sha256;
    });
    if (!sourceNotice || !termsNotice) { throw new Error('cliui modification notice requires exact source and original terms'); }
    return { sourceNotice, termsNotice, covered };
  })();
  // Inspect every input before writing. Preserve original bytes, including CRLF;
  // no package license declaration is converted into distribution clearance.
  const objectRoot = options.sharedObjectRoot ?? path.join(options.destination, 'objects');
  if (options.sharedObjectRoot && (!within(stageRoot, path.resolve(objectRoot)) || !within(stageRoot, path.resolve(options.destination)))) { throw new Error('Shared notice object store outside stage'); }
  if (options.sharedObjectRoot) {
    for (const target of [objectRoot, options.destination]) {
      let ancestor = path.resolve(target);
      while (!existsSync(ancestor)) { const parent = path.dirname(ancestor); if (parent === ancestor) { throw new Error('Shared notice object store outside stage'); } ancestor = parent; }
      if (!within(stageRoot, realpathSync(ancestor))) { throw new Error('Shared notice object store outside stage'); }
    }
  }
  mkdirSync(objectRoot, { recursive: true }); mkdirSync(options.destination, { recursive: true });
  if (options.sharedObjectRoot && (!within(stageRoot, realpathSync(objectRoot)) || !within(stageRoot, realpathSync(options.destination)))) { throw new Error('Shared notice object store outside stage'); }
  const outputReferences = new Map<string, string>();
  for (const [object, source] of objects) {
    const output = path.join(objectRoot, path.basename(object));
    let existing: ReturnType<typeof lstatSync> | undefined;
    try { existing = lstatSync(output); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { throw error; } }
    if (existing) { if (existing.isSymbolicLink() || !existing.isFile()) { throw new Error('Unsafe shared notice object'); } if (sha256File(output) !== path.basename(object, '.txt')) { throw new Error('Shared notice object hash mismatch'); } }
    else { cpSync(source, output); }
    if (sha256File(output) !== path.basename(object, '.txt')) { throw new Error(`JavaScript notice changed during copy: ${object}`); }
    outputReferences.set(object, slash(path.relative(options.destination, output)));
  }
  function withOutputReferences<T>(value: T): T {
    return JSON.parse(JSON.stringify(value, (key, entry) => key === 'object' && outputReferences.has(entry) ? outputReferences.get(entry) : entry));
  }
  const modifications = [];
  if (modification) {
    const { sourceNotice, termsNotice, covered } = modification;
    const text = renderCliuiModificationNotice({
      payload: slash(path.relative(options.destination, options.cli)),
      sourceNotice: outputReferences.get(sourceNotice.object)!,
      termsNotice: outputReferences.get(termsNotice.object)!,
    });
    const member = 'MODIFICATIONS.md';
    writeFileSync(path.join(options.destination, member), text);
    modifications.push({ path: member, sha256: createHash('sha256').update(text).digest('hex'), cliSha256,
      coveredSourcePath: covered.path, coveredSourceSha256: covered.sha256,
      sourceNotice: withOutputReferences(sourceNotice), termsNotice: withOutputReferences(termsNotice) });
  }
  writeFileSync(path.join(options.destination, 'index.json'), JSON.stringify({
    schemaVersion: 1, status: 'partial-collection', target: options.target, bunVersion: options.bunVersion,
    cliSha256,
    ...(modifications.length ? { modifications } : {}),
    ...(generated ? { generated: withOutputReferences(generated) } : {}),
    scope: 'All inputs of this portable JS bundle invocation, including zero output contributions; no Bun/Node runtime is shipped. This is not a complete file-level license audit.',
    packages: withOutputReferences([...packages.values()]).sort((a, b) => a.root.localeCompare(b.root)),
    inputs: inputs.sort((a, b) => a.path.localeCompare(b.path)),
    externalImports: [...externalImports].sort(),
  }, null, 2) + '\n');
  return ['index.json', ...outputReferences.values(), ...modifications.map(entry => entry.path)];
}
