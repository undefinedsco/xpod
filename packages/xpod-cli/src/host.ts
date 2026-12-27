/** Programmatic host API without the explicit SDK Session compatibility export. */
export * from '@undefineds.co/xpod-client';
export * from './lib/auth-helper';
export * from './lib/launcher';
export * from './lib/output';
export * from './lib/prompt';
export * from './commands/auth';
export * from './commands/login';
export * from './commands/pod';
export * from './commands/device';
export * from './commands/resource';
export * from './commands/superagent-control';
export * from './commands/rdf';
export * from './commands/task';
export * from './commands/report';
export * from './commands/runner';
export * from './commands/sessions';
export * from './lib/host-sessions';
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
