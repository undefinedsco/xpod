// Worktree TypeScript entry. build:ts emits the same library from the CLI's
// canonical sources so installed JS services need no CLI command package.
export {
  MODULE_VERSION_PATTERN,
  acquireModuleLibrary,
  acquireModuleLibraryFirstUse,
  isLibraryProvisioningStore,
  type LibraryFirstUseOptions,
  type LibraryLease,
  type LibraryModuleStore,
  type LibraryProvisioningStore,
  type LibraryStore,
} from '@undefineds.co/xpod-cli/client';
