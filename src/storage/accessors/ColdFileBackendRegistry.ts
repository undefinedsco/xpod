import { createBaiduNetdiskObjects } from './BaiduNetdiskObjects';
import { ColdDiskObjects } from './ColdDiskObjects';
import type { ColdFileObjectSource, ColdFileObjects } from './ColdFileObjects';
import { GoogleDriveObjects, googleDriveToken } from './GoogleDriveObjects';
import { createWebDavColdFileObjects } from './WebDavColdFileObjects';

export interface ColdFileBackendContext {
  coldDiskPath?: string;
  objectSource?: ColdFileObjectSource;
  env?: NodeJS.ProcessEnv;
}

export interface ColdFileBackendProvider {
  readonly id: string;
  /** External destinations are mutually exclusive; fallback providers only apply when none is configured. */
  readonly isFallback?: boolean;
  isConfigured(context: ColdFileBackendContext): boolean;
  create(context: ColdFileBackendContext): ColdFileObjects | undefined;
}

export interface ResolvedColdFileBackend {
  readonly id: string;
  readonly objects?: ColdFileObjects;
}

const providers: ColdFileBackendProvider[] = [
  {
    id: 'disk',
    isConfigured: ({ coldDiskPath }) => Boolean(coldDiskPath),
    create: ({ coldDiskPath }) => new ColdDiskObjects(coldDiskPath!),
  },
  {
    id: 'gdrive',
    isConfigured: ({ env = process.env }) => Boolean(env.XPOD_GOOGLE_DRIVE_CREDENTIALS),
    create: ({ env = process.env }) => new GoogleDriveObjects(googleDriveToken(env.XPOD_GOOGLE_DRIVE_CREDENTIALS!)),
  },
  {
    id: 'baidu-netdisk',
    isConfigured: ({ env = process.env }) => Boolean(env.XPOD_BAIDU_NETDISK_CREDENTIALS),
    create: ({ env = process.env }) => createBaiduNetdiskObjects(env.XPOD_BAIDU_NETDISK_CREDENTIALS!),
  },
  {
    id: 'webdav',
    isConfigured: ({ env = process.env }) => Boolean(env.XPOD_WEBDAV_CREDENTIALS),
    create: ({ env = process.env }) => createWebDavColdFileObjects(env.XPOD_WEBDAV_CREDENTIALS!),
  },
  {
    id: 's3',
    isFallback: true,
    isConfigured: ({ objectSource }) => typeof objectSource?.coldFileObjects === 'function',
    create: ({ objectSource }) => objectSource?.coldFileObjects?.(),
  },
];

/** Register a cold storage backend provider (e.g. BaiduNetdiskObjects or WebDavColdFileObjects). */
export function registerColdFileBackend(provider: ColdFileBackendProvider): () => void {
  if (providers.some((entry) => entry.id === provider.id)) {
    throw new Error(`Cold storage backend "${provider.id}" is already registered`);
  }
  providers.push(provider);
  return () => {
    const index = providers.indexOf(provider);
    if (index >= 0) {
      providers.splice(index, 1);
    }
  };
}

/** Resolve the single active cold storage backend from context and environment. */
export function resolveColdFileBackend(context: ColdFileBackendContext): ResolvedColdFileBackend {
  const activeExternal = providers.filter((entry) => !entry.isFallback && entry.isConfigured(context));
  if (activeExternal.length > 1) {
    throw new Error('Configure only one cold storage destination');
  }
  if (activeExternal.length === 1) {
    const selected = activeExternal[0];
    return { id: selected.id, objects: selected.create(context) };
  }
  const fallback = providers.find((entry) => entry.isFallback && entry.isConfigured(context));
  if (fallback) {
    return { id: fallback.id, objects: fallback.create(context) };
  }
  return { id: 's3', objects: undefined };
}
