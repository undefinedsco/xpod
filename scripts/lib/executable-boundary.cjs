'use strict';

/**
 * Declared-library executable boundary.
 *
 * A package that publishes a programmatic surface (Node `main` / `exports` /
 * root `index.js`) and ALSO declares executables (`bin`) is a library package
 * with convenience commands. Service products load the library, never the
 * commands, so those command entrypoints and the files reachable only from
 * them are not runtime payload.
 *
 * The rule is program-derived, never name-based:
 *   - library entries = the package's own Node resolution surface;
 *   - executable entries = every declared `bin` target plus every JavaScript
 *     file that starts with a `#!` interpreter line (the compile/launcher
 *     entrypoints a command-bearing package also ships);
 *   - a file is executable-only when it is reachable from an executable entry
 *     and NOT reachable from any library entry (relative import/export,
 *     literal `import()`/`require()`/`createRequire()(...)`).
 *
 * Retained material always wins:
 *   - packages without a `bin` declaration are not command-bearing and are
 *     returned untouched;
 *   - a package with no library entry is command-only and is returned untouched
 *     (its `bin` is the product; dropping it would leave a broken dependency);
 *   - native/wasm members, license/notice/readme terms, and declaration files
 *     are never removed on their own (a declaration is dropped only as the
 *     companion of an executable that was itself removed);
 *   - a declaration that is itself a declared library entry (for example the
 *     `./rpc-entry` export) is library material even though it starts with a
 *     shebang, so the supported RPC surface is kept while the interactive
 *     launchers are not.
 *
 * A declaration file (`.d.ts` / `.d.mts` / `.d.cts`) is type material, never a
 * launcher, even when a published build copy kept the source's `#!` line.
 *
 * A string that merely names a declared executable entry is not a load. The
 * exported `RpcClient` falls back to a package-relative `dist/cli.js` path when
 * its caller passes no `cliPath`; that default is a process-launch string, not
 * an import, and Xpod has no RpcClient callsite. Real module loads (relative
 * import/export, literal `import()`/`require()`/`createRequire()(...)`) are
 * already module-graph edges, so a literal mention alone must not resurrect
 * command material; those mentions are recorded in `ignoredReferences`.
 * A relative literal is resolved against the directory of the file that holds
 * it, so a sibling `./cli.js` in `dist/extensions/mcp/` never names the
 * package-level `dist/cli.js` command. The same retention keeps a non-entry
 * helper that a retained API names.
 *
 * The caller records the removed bytes and the rewritten manifest in its own
 * provenance, so the product inventory stays exact rather than "cleaned up".
 */

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const ts = require('typescript');

const POLICY = 'declared-library-executable-boundary-v1';
const DOCUMENTATION = 'scripts/lib/executable-boundary.cjs';
const JAVASCRIPT = /\.(?:js|mjs|cjs)$/u;
const JAVASCRIPT_OR_TYPESCRIPT = /\.(?:js|mjs|cjs|jsx|ts|mts|cts|tsx)$/u;
const TERMS = /^(?:licen[cs]e|copying|copyright|notice|readme)(?:[._-]|$)/iu;
const NATIVE = /\.(?:node|wasm|so|dylib|dll|exe|bin)$/iu;
const DECLARATION = /\.d\.[cm]?ts$/u;
const RESOLUTION = ['', '.js', '.mjs', '.cjs', '.json', '/index.js', '/index.mjs', '/index.cjs'];
const SKIP_DIRECTORIES = new Set(['node_modules', '.git', '.test-data', '.cache']);

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function listFiles(root, relative = '') {
  const found = [];
  for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
    const next = relative ? relative + '/' + entry.name : entry.name;
    if (entry.isSymbolicLink()) throw new Error('Executable boundary: package material symlink ' + next);
    if (entry.isDirectory()) {
      if (SKIP_DIRECTORIES.has(entry.name)) continue;
      found.push(...listFiles(root, next));
    } else if (entry.isFile()) found.push(next);
    else throw new Error('Executable boundary: nonregular package material ' + next);
  }
  return found.sort();
}

/** Resolve a package-relative declared path, refusing escapes and symlinks. */
function regularFile(root, relative) {
  const absolute = path.resolve(root, relative);
  if (!fs.existsSync(absolute)) return undefined;
  const stat = fs.lstatSync(absolute);
  if (!stat.isFile() || stat.isSymbolicLink()) return undefined;
  const real = fs.realpathSync(absolute);
  const within = path.relative(root, real);
  if (!within || within.startsWith('..') || path.isAbsolute(within)) return undefined;
  return real;
}

function isExecutableScript(file) {
  const handle = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(2);
    return fs.readSync(handle, head, 0, 2, 0) === 2 && head[0] === 0x23 && head[1] === 0x21;
  } finally {
    fs.closeSync(handle);
  }
}

/**
 * Script payload is anything with a JavaScript extension or an interpreter line.
 * An extension-less launcher (a bin target such as `bin/tool`) is real script
 * material, so it can be removed with its closure instead of being retained as
 * opaque bytes while the module it loads disappears.
 */
function isScriptMaterial(root, relative) {
  if (JAVASCRIPT.test(relative)) return true;
  if (NATIVE.test(relative)) return false;
  return isExecutableScript(path.join(root, relative));
}

/** Relative module edges plus every string literal, parsed once per file. */
function scan(file) {
  const text = fs.readFileSync(file, 'utf8');
  if (/\.json$/u.test(file)) {
    // A data file carries no module edges, but its strings can still name a
    // command (a config/spawn table), so they remain promotion evidence.
    const literals = [];
    const walk = value => {
      if (typeof value === 'string') literals.push(value);
      else if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === 'object') Object.values(value).forEach(walk);
    };
    try { walk(JSON.parse(text)); } catch { /* a JSON entry without valid JSON has no literals */ }
    return { specifiers: [], literals: literals.sort() };
  }
  // An extension-less bin target is still a JavaScript module behind a shebang.
  if (!JAVASCRIPT_OR_TYPESCRIPT.test(file) && !(path.extname(file) === '' && isExecutableScript(file))) {
    return { specifiers: [], literals: [] };
  }
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const specifiers = [];
  const literals = new Set();
  const literal = node => (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ? node.text : undefined);
  const createdRequire = expression => ts.isCallExpression(expression) && (
    (ts.isIdentifier(expression.expression) && expression.expression.text === 'createRequire')
    || (ts.isPropertyAccessExpression(expression.expression) && expression.expression.name.text === 'createRequire'));
  const visit = node => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
      && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) specifiers.push(node.moduleSpecifier.text);
    if (ts.isCallExpression(node)) {
      const loader = node.expression.kind === ts.SyntaxKind.ImportKeyword
        || (ts.isIdentifier(node.expression) && node.expression.text === 'require')
        || (ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression)
          && node.expression.expression.text === 'require' && node.expression.name.text === 'resolve')
        || createdRequire(node.expression);
      if (loader && node.arguments.length === 1) {
        const value = literal(node.arguments[0]);
        if (value !== undefined) specifiers.push(value);
      }
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) literals.add(node.text);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { specifiers, literals: [...literals].sort() };
}

function resolveRelative(root, from, specifier) {
  if (!specifier.startsWith('.')) return undefined;
  const base = path.resolve(path.dirname(from), specifier);
  for (const suffix of RESOLUTION) {
    const candidate = base + suffix;
    let stat;
    try { stat = fs.lstatSync(candidate); } catch { continue; }
    if (!stat.isFile() || stat.isSymbolicLink()) continue;
    const real = fs.realpathSync(candidate);
    const within = path.relative(root, real);
    if (!within || within.startsWith('..') || path.isAbsolute(within)) continue;
    return real;
  }
  return undefined;
}

function closure(root, entries, scanOf) {
  const reachable = new Set();
  const queue = [...entries];
  while (queue.length) {
    const file = queue.pop();
    if (reachable.has(file)) continue;
    reachable.add(file);
    for (const specifier of scanOf(file).specifiers) {
      const target = resolveRelative(root, file, specifier);
      if (target && !reachable.has(target)) queue.push(target);
    }
  }
  return reachable;
}

function exportTargets(manifest) {
  const targets = [];
  const walk = (value, key) => {
    if (typeof value === 'string') {
      if (key === 'types' || key === 'typings') return;
      if (!value.includes('*')) targets.push(value);
      return;
    }
    if (Array.isArray(value)) { for (const item of value) walk(item, key); return; }
    if (value && typeof value === 'object') for (const [name, item] of Object.entries(value)) walk(item, name);
  };
  walk(manifest.exports, '');
  return targets;
}

/** Declared programmatic surface; empty means the package is command-only. */
function libraryEntries(root, manifest) {
  const declared = [];
  const push = value => {
    if (typeof value !== 'string') return;
    const file = regularFile(root, value);
    if (file) declared.push(file);
  };
  push(manifest.main);
  for (const target of exportTargets(manifest)) push(target);
  if (!declared.length) push('index.js');
  return [...new Set(declared)].sort();
}

function declaredBins(manifest) {
  if (typeof manifest.bin === 'string') return { [manifest.name.split('/').pop()]: manifest.bin };
  if (manifest.bin && typeof manifest.bin === 'object') return { ...manifest.bin };
  return {};
}

function commandBearing(manifest) {
  return typeof manifest.bin === 'string'
    ? manifest.bin.trim().length > 0
    : Boolean(manifest.bin && typeof manifest.bin === 'object' && Object.keys(manifest.bin).length);
}

function indentOf(bytes) {
  const match = /\r?\n([\t ]+)"/u.exec(bytes.toString('utf8'));
  return match ? match[1] : '  ';
}

/**
 * Locate the top-level members of a JSON object text without re-serializing it.
 * The manifest is third-party original material, so unrelated bytes (key order,
 * spacing, comments-free formatting, trailing newline) must survive untouched.
 */
function topLevelMembers(text) {
  let index = 0;
  const length = text.length;
  // JSON.parse already accepted the text, so only whitespace separates tokens.
  const skip = () => { while (index < length && /\s/u.test(text[index])) index++; };
  const string = () => {
    const start = index;
    index++;
    for (;;) {
      if (text[index] === '\\') { index += 2; continue; }
      if (text[index] === '"') { index++; break; }
      if (index >= length) throw new Error('Executable boundary: unterminated manifest string');
      index++;
    }
    return { start, value: JSON.parse(text.slice(start, index)) };
  };
  const value = () => {
    if (text[index] === '"') { string(); return; }
    if (text[index] === '{' || text[index] === '[') {
      const close = text[index] === '{' ? '}' : ']';
      const open = text[index];
      index++; skip();
      if (text[index] === close) { index++; return; }
      for (;;) {
        skip();
        if (open === '{') { string(); skip(); if (text[index] !== ':') throw new Error('Executable boundary: malformed manifest member'); index++; skip(); }
        value(); skip();
        if (text[index] === ',') { index++; continue; }
        if (text[index] === close) { index++; return; }
        throw new Error('Executable boundary: malformed manifest container');
      }
    }
    while (index < length && !/[,}\]\s]/u.test(text[index])) index++;
  };
  skip();
  if (text[index] !== '{') throw new Error('Executable boundary: manifest must be a JSON object');
  index++; skip();
  const members = [];
  if (text[index] === '}') { index++; return { members, end: index }; }
  for (;;) {
    skip();
    const key = string();
    skip();
    if (text[index] !== ':') throw new Error('Executable boundary: malformed manifest member');
    index++; skip();
    const valueStart = index;
    value();
    members.push({ key: key.value, keyStart: key.start, valueStart, valueEnd: index });
    skip();
    if (text[index] === ',') { index++; continue; }
    if (text[index] === '}') { index++; break; }
    throw new Error('Executable boundary: malformed manifest root');
  }
  return { members, end: index };
}

/**
 * Remove only the executable declarations from `bin`, keeping every other
 * original byte of the manifest. Returns the input buffer unchanged when no
 * declaration is removed.
 */
function transformedManifest(manifest, removedBins, originalBytes) {
  const retained = { ...declaredBins(manifest) };
  for (const name of Object.keys(removedBins)) delete retained[name];
  const expected = { ...manifest };
  if (Object.keys(retained).length === 0) delete expected.bin;
  else expected.bin = retained;
  if (JSON.stringify(manifest.bin) === JSON.stringify(expected.bin)) return originalBytes;
  const text = originalBytes.toString('utf8');
  const scanned = topLevelMembers(text);
  if (text.slice(scanned.end).trim() !== '') throw new Error('Executable boundary: manifest trailing bytes');
  const bins = scanned.members.filter(member => member.key === 'bin');
  if (bins.length !== 1) throw new Error('Executable boundary: manifest must declare bin once');
  const member = bins[0];
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  let staged;
  if (Object.keys(retained).length) {
    const unit = indentOf(originalBytes);
    const pretty = text.slice(member.valueStart, member.valueEnd).includes('\n');
    const rendered = JSON.stringify(retained, null, pretty ? unit : 0).replaceAll('\n', newline + unit);
    staged = text.slice(0, member.valueStart) + (pretty ? rendered : JSON.stringify(retained)) + text.slice(member.valueEnd);
  } else if (scanned.members.length === 1) {
    staged = text.slice(0, text.indexOf('{') + 1) + '}' + text.slice(scanned.end);
  } else {
    // Remove exactly the declaration's own lines; for the final member also drop
    // the separator comma that belonged to it. Every other manifest byte survives.
    const lineStart = text.lastIndexOf('\n', member.keyStart) + 1;
    const newlineAfter = text.indexOf('\n', member.valueEnd);
    const lineEnd = newlineAfter < 0 ? text.length : newlineAfter + 1;
    if (lineStart < 1) throw new Error('Executable boundary: manifest bin line not isolated');
    if (scanned.members.indexOf(member) < scanned.members.length - 1) {
      staged = text.slice(0, lineStart) + text.slice(lineEnd);
    } else {
      const before = text.slice(0, lineStart);
      const separator = /,[ \t]*\n?[ \t]*$/u.exec(before);
      if (!separator) throw new Error('Executable boundary: manifest bin separator missing');
      staged = before.slice(0, separator.index) + text.slice(member.valueEnd);
    }
  }
  const parsed = JSON.parse(staged);
  if (JSON.stringify(parsed) !== JSON.stringify(expected)) throw new Error('Executable boundary: manifest rewrite changed unrelated declarations');
  return Buffer.from(staged);
}

/**
 * A retained literal names a candidate either as a package-relative name
 * (`dist/cli.js`, `worker.js`) or as a module specifier relative to the file
 * that contains it (`./cli.js`, `../worker.js`). Resolving the latter against
 * its own directory keeps a sibling `./cli.js` from naming the package command
 * that merely shares its basename.
 */
function namesPath(literal, relative, from) {
  if (literal.startsWith('.')) {
    return path.posix.normalize(path.posix.join(path.posix.dirname(from), literal)) === relative;
  }
  return literal.replace(/^\/+/u, '') === relative;
}

function analyzeExecutableBoundary(packageRoot) {
  const root = fs.realpathSync(packageRoot);
  const manifestBytes = fs.readFileSync(path.join(root, 'package.json'));
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  if (typeof manifest.name !== 'string' || typeof manifest.version !== 'string') {
    throw new Error('Executable boundary: package identity missing at ' + root);
  }
  const files = listFiles(root);
  const modes = new Map(files.map(relative => [relative, fs.lstatSync(path.join(root, relative)).mode & 0o777]));
  const bins = declaredBins(manifest);
  const library = libraryEntries(root, manifest);
  const result = {
    packageRoot: root,
    policy: POLICY,
    documentation: DOCUMENTATION,
    name: manifest.name,
    version: manifest.version,
    commandBearing: commandBearing(manifest),
    commandOnly: library.length === 0,
    libraryEntries: library.map(file => path.relative(root, file).replaceAll('\\', '/')).sort(),
    executableEntries: [],
    retainedBins: { ...bins },
    removedBins: {},
    excluded: [],
    retained: [],
    // Declared executables that only a process-launch string named. They stay
    // removed; this record is auditable evidence of the distinction, not a
    // reason to ship the launcher.
    ignoredReferences: [],
    manifest: undefined,
  };
  // Nothing is declared executable, so nothing may be removed.
  if (!result.commandBearing) return result;
  if (result.commandOnly) return result;

  const declaredTargets = new Map();
  const executables = new Set();
  for (const [name, target] of Object.entries(bins)) {
    if (typeof target !== 'string' || path.isAbsolute(target)) continue;
    const relative = target.replace(/^\.\//u, '');
    const file = regularFile(root, relative);
    if (!file) continue;
    executables.add(file);
    declaredTargets.set(name, relative);
  }
  for (const relative of files) {
    // A declaration is type material, never a launcher, even when a build copy
    // preserved a shebang line. Treating one as an entry would make its type-only
    // imports look command-exclusive.
    if (DECLARATION.test(relative)) continue;
    if (!JAVASCRIPT_OR_TYPESCRIPT.test(relative)) continue;
    const file = path.join(root, relative);
    if (!isExecutableScript(file)) continue;
    executables.add(fs.realpathSync(file));
  }
  result.executableEntries = [...executables].map(file => path.relative(root, file).replaceAll('\\', '/')).sort();
  if (!executables.size) return result;

  const scans = new Map();
  const scanOf = file => {
    if (!scans.has(file)) scans.set(file, scan(file));
    return scans.get(file);
  };
  const libraryReachable = closure(root, library, scanOf);
  const executableReachable = closure(root, [...executables].sort(), scanOf);

  const retained = new Map([...libraryReachable].map(file => [file, 'library-entry-closure']));
  const candidates = [...executableReachable].filter(file => !retained.has(file));
  const retain = (file, why) => {
    if (retained.has(file)) return false;
    retained.set(file, why);
    for (const inner of closure(root, [file], scanOf)) if (!retained.has(inner)) retained.set(inner, 'closure-of:' + why);
    return true;
  };
  // A retained literal can promote a *helper* candidate (an exported API names a
  // data file or non-entry module), and that promotion can promote further
  // candidates. It cannot promote a declared executable entry: naming a launcher
  // in a spawn fallback is not a module load, and shipping the launcher for it
  // would defeat the boundary.
  const ignored = new Map();
  for (;;) {
    let changed = false;
    for (const file of [...retained.keys()].sort()) {
      const relativeFile = path.relative(root, file).replaceAll('\\', '/');
      if (relativeFile === 'package.json') continue;
      const literals = scanOf(file).literals;
      for (const candidate of candidates) {
        const relative = path.relative(root, candidate).replaceAll('\\', '/');
        if (retained.has(candidate) || !literals.some(literal => namesPath(literal, relative, relativeFile))) continue;
        if (executables.has(candidate)) {
          ignored.set(relative + '\u0000' + relativeFile, { path: relative, referencedBy: relativeFile, kind: 'executable-entry' });
          continue;
        }
        if (retain(candidate, 'referenced-by:' + relativeFile)) changed = true;
      }
    }
    if (!changed) break;
  }
  result.ignoredReferences = [...ignored.values()].sort((a, b) => a.path.localeCompare(b.path) || a.referencedBy.localeCompare(b.referencedBy));
  // Non-removable material is preserved with the original bytes.
  for (const candidate of candidates) {
    if (retained.has(candidate)) continue;
    const relative = path.relative(root, candidate).replaceAll('\\', '/');
    if (relative === 'package.json' || !isScriptMaterial(root, relative) || TERMS.test(path.basename(relative))
      || NATIVE.test(relative) || DECLARATION.test(relative)) retain(candidate, 'non-removable-material');
  }

  const present = new Set(files);
  const removal = new Set(candidates
    .filter(file => !retained.has(file))
    .map(file => path.relative(root, file).replaceAll('\\', '/'))
    .filter(relative => present.has(relative)));
  // A map/declaration companion describes the executable it accompanied.
  for (const relative of [...removal].sort()) {
    const base = relative.replace(JAVASCRIPT, '');
    for (const companion of [relative + '.map', base + '.d.ts', base + '.d.ts.map']) {
      if (!present.has(companion) || removal.has(companion)) continue;
      if (TERMS.test(path.basename(companion)) || NATIVE.test(companion)) continue;
      removal.add(companion);
    }
  }

  result.retained = [...retained.entries()]
    .map(([file, reason]) => ({ path: path.relative(root, file).replaceAll('\\', '/'), reason }))
    .filter(row => !removal.has(row.path))
    .sort((a, b) => a.path.localeCompare(b.path));

  const entrypoints = new Map([...removal].map(relative => [relative, new Set()]));
  for (const entry of [...executables].sort()) {
    const entryRelative = path.relative(root, entry).replaceAll('\\', '/');
    const seen = new Set();
    const queue = [entry];
    while (queue.length) {
      const file = queue.pop();
      if (seen.has(file)) continue;
      seen.add(file);
      const relative = path.relative(root, file).replaceAll('\\', '/');
      if (entrypoints.has(relative)) entrypoints.get(relative).add(entryRelative);
      for (const specifier of scanOf(file).specifiers) {
        const target = resolveRelative(root, file, specifier);
        if (target && !seen.has(target) && !libraryReachable.has(target)) queue.push(target);
      }
    }
  }

  result.excluded = [...removal].sort().map(relative => {
    const absolute = path.join(root, relative);
    const bytes = fs.readFileSync(absolute);
    return {
      path: relative,
      bytes: bytes.length,
      sha256: sha256(bytes),
      mode: modes.get(relative),
      entrypoints: [...(entrypoints.get(relative) ?? [])].sort(),
    };
  });
  for (const [name, target] of declaredTargets) {
    if (!removal.has(target)) continue;
    result.removedBins[name] = target;
    delete result.retainedBins[name];
  }
  const staged = transformedManifest(manifest, result.removedBins, manifestBytes);
  result.manifest = {
    path: 'package.json',
    original: { bytes: manifestBytes.length, sha256: sha256(manifestBytes) },
    staged: { bytes: staged.length, sha256: sha256(staged) },
    transformation: Object.keys(result.removedBins).length
      ? 'bin-declarations-for-removed-executables'
      : 'original-manifest-retained',
  };
  result.manifestBytes = staged;
  return result;
}

/** Every retained bin declaration must resolve to a real regular file. */
function assertBinTargets(stage, packageNames) {
  for (const packageName of packageNames) {
    const root = path.join(stage, 'node_modules', packageName);
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    for (const [name, target] of Object.entries(declaredBins(manifest))) {
      if (typeof target !== 'string' || path.isAbsolute(target)) throw new Error('Invalid package bin declaration: ' + manifest.name);
      const relative = target.replace(/^\.\//u, '');
      if (relative.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('Unsafe package bin target: ' + manifest.name);
      let file = root;
      for (const part of relative.split('/')) {
        file = path.join(file, part);
        if (!fs.existsSync(file)) throw new Error('Package bin target absent for ' + manifest.name + ' -> ' + name);
        if (fs.lstatSync(file).isSymbolicLink()) throw new Error('Package bin target symlink: ' + manifest.name);
      }
      if (!fs.lstatSync(file).isFile()) throw new Error('Package bin target is not regular: ' + manifest.name);
    }
  }
}

/** A runtime SDK stage ships no command material at all. */
function assertNoExecutableMaterial(directory, label = directory) {
  const root = fs.realpathSync(directory);
  if (fs.existsSync(path.join(root, 'node_modules', '.bin'))) throw new Error('Executable material staged for ' + label);
  for (const relative of listFiles(root)) {
    const absolute = path.join(root, relative);
    if (JAVASCRIPT_OR_TYPESCRIPT.test(relative) && isExecutableScript(absolute)) {
      throw new Error('Executable entrypoint staged for ' + label + ': ' + relative);
    }
    if (relative === 'package.json') {
      const manifest = JSON.parse(fs.readFileSync(absolute, 'utf8'));
      if (commandBearing(manifest)) throw new Error('Executable manifest staged for ' + label + ': ' + relative);
    }
  }
}

/** No bundled input may be a file the boundary classified as executable-only. */
function assertNoExecutableInputs(analysis, metafile, label) {
  if (!metafile || typeof metafile.inputs !== 'object' || !metafile.inputs) {
    throw new Error('Executable boundary: esbuild metafile required for ' + label);
  }
  const excluded = new Set(analysis.excluded.map(row => row.path));
  if (!excluded.size) return;
  // esbuild reports inputs relative to its working directory, which is not
  // necessarily the package root, so compare both the cwd-resolved path and the
  // installed `node_modules/<name>/` tail.
  const tail = 'node_modules/' + analysis.name + '/';
  for (const input of Object.keys(metafile.inputs)) {
    const absolute = path.resolve(input);
    const relative = path.relative(analysis.packageRoot, absolute).replaceAll('\\', '/');
    const inside = relative && !relative.startsWith('..') && !path.isAbsolute(relative);
    let matched = inside && excluded.has(relative) ? relative : undefined;
    const normalized = input.replaceAll('\\', '/');
    const index = normalized.lastIndexOf(tail);
    if (matched === undefined && index >= 0) {
      const tailRelative = normalized.slice(index + tail.length);
      if (excluded.has(tailRelative)) matched = tailRelative;
    }
    if (matched !== undefined) throw new Error('Executable boundary: ' + label + ' bundles executable-only input ' + matched);
  }
}

module.exports = {
  POLICY,
  analyzeExecutableBoundary,
  assertBinTargets,
  assertNoExecutableInputs,
  assertNoExecutableMaterial,
};
