import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';

/** Carry exact local override archives only when the checked module actually installs them. */
export function retainLocalResolutions(
  repoRoot: string, stageRoot: string, input: Record<string, string>,
): { resolutions: Record<string, string>; embedded: Record<string, Buffer> } {
  const resolutions: Record<string, string> = {};
  const embedded: Record<string, Buffer> = {};
  for (const [name, specifier] of Object.entries(input)) {
    if (!specifier.startsWith('file:')) { resolutions[name] = specifier; continue; }
    if (!existsSync(path.join(stageRoot, 'node_modules', name, 'package.json'))) continue;
    if (!/^file:\.\/vendor\/[a-z0-9][a-z0-9._-]*\.tgz$/i.test(specifier)) throw new Error('Local resolution must name a canonical vendor tarball');
    const relative = specifier.slice('file:./'.length);
    const source = path.join(repoRoot, relative);
    if (lstatSync(source).isSymbolicLink() || path.relative(realpathSync(repoRoot), realpathSync(source)).split(path.sep).join('/') !== relative) {
      throw new Error('Local resolution archive escapes its repository');
    }
    const destination = path.join(stageRoot, relative);
    mkdirSync(path.dirname(destination), { recursive: true });
    const bytes = readFileSync(source);
    if (existsSync(destination) && !readFileSync(destination).equals(bytes)) throw new Error('Local resolution archive conflicts with staged bytes');
    if (!existsSync(destination)) copyFileSync(source, destination);
    embedded[relative] = bytes;
    resolutions[name] = specifier;
  }
  return { resolutions, embedded };
}
