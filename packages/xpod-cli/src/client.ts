/** Compatibility client API: canonical runtime plus CLI behavior. */
export * from '@undefineds.co/xpod-client';
export { Session } from '@undefineds.co/xpod-client/session';
export * from './lib/auth-helper';
export * from './lib/launcher';
export * from './lib/output';
export * from './lib/prompt';
export * from './commands/auth';
export * from './commands/login';
export * from './commands/pod';
export * from './commands/resource';
export * from './commands/superagent-control';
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
} from './module-library';
