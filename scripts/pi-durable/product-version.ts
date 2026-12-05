import semver from 'semver';
import { MODULE_VERSION_PATTERN } from '../../packages/xpod-cli/src/module-catalog';

/** Candidate versions must pass both npm's format and the installed ModuleStore's syntax. */
export function isCandidateVersion(version: string | undefined): version is string {
  return version !== undefined && MODULE_VERSION_PATTERN.test(version) && semver.valid(version) === version;
}
