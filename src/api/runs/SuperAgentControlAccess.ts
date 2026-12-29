import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openRunRelay, type RunRelayOptions } from './RunRelay';
import { SUPERVISOR_CONTROL_RELATIVE_PATH } from './SuperAgentControl';
import { startSuperAgentControllerRenewal } from './SuperAgentControllerRenewal';

/** The `xpod` command's way to the Pod for one SuperAgent Run. Workers never get one. */
export interface SuperAgentControlAccess {
  /** This Run's loopback relay. The sandboxed command sends its Pod requests here. */
  readonly gatewayUrl: string;
  /** Private file with the token only that relay accepts. */
  readonly credentialFile: string;
  close(): Promise<void>;
}

/**
 * Drop the control files of Runs a crash ended without `close()`.
 *
 * Only the owner of `storageDir` calls this, right after it took the storage
 * lock and before any of its Runs opened access: nothing in it can be live, and
 * an orphaned agent loses the file it could still read.
 */
export async function dropAbandonedSuperAgentControl(storageDir: string): Promise<void> {
  await rm(controlDirectory(storageDir), { recursive: true, force: true });
}

function controlDirectory(storageDir: string): string {
  return path.join(storageDir, 'run-control');
}

/** The Gateway's own limit for these requests. */
const MAX_REQUEST_BYTES = 256 * 1024;
const REPORTS_PATH = /^\.data\/(?:[a-zA-Z0-9._-]+\/)*reports\.ttl$/u;

/**
 * Open the control relay of one confirmed SuperAgent Run.
 *
 * The credential file lives in device storage the agent can read but not write,
 * so nothing the agent leaves behind can redirect what the host writes.
 */
export async function openSuperAgentControlAccess(options: Pick<RunRelayOptions, 'issue' | 'signal' | 'fetch'> & {
  podUrl: string;
  /** Private, device-owned and locked by the one device that runs this scope. */
  storageDir: string;
}): Promise<SuperAgentControlAccess> {
  const { podUrl, issue, signal, fetch } = options;
  const podPath = new URL(podUrl).pathname;
  // Several Runs of one storage directory can be active at once, so each gets its
  // own fresh directory and never touches another's. What a crash left behind is
  // dropped by the storage owner when it takes the directory over.
  const parent = controlDirectory(options.storageDir);
  await mkdir(parent, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error;
  });
  // Never follow a link: the owner made this directory, and only it can write here.
  const existing = await lstat(parent);
  if (!existing.isDirectory() || (existing.mode & 0o077) !== 0) throw new Error('The SuperAgent control directory was replaced');
  const directory = await mkdtemp(path.join(parent, 'run-'));
  const credentialFile = path.join(directory, 'credential');

  const relay = await openRunRelay({
    issue, signal, fetch,
    route: (method, url) => isControlRoute(method, url, podPath) ? url : undefined,
    refusal: 'Only the Pod requests of the xpod SuperAgent commands are available to a Run',
    maxRequestBytes: MAX_REQUEST_BYTES,
  });
  let renewal: ReturnType<typeof startSuperAgentControllerRenewal> | undefined;
  const close = async (): Promise<void> => {
    await renewal?.close();
    await relay.close();
    await rm(directory, { recursive: true, force: true });
  };
  try {
    await writeFile(credentialFile, relay.token, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    await close();
    throw error;
  }
  renewal = startSuperAgentControllerRenewal({ relay, podPath, signal });
  return { gatewayUrl: relay.origin, credentialFile, close };
}

/** `xpod rdf sparql`, `task dispatch|cancel`, `report submit` and `superagent *`. */
function isControlRoute(method: string, url: string, podPath: string): boolean {
  // The Gateway must see exactly the path checked here: no query, dot segment or encoded separator.
  if (!url.startsWith(podPath) || new URL(url, 'http://127.0.0.1').pathname !== url || /%2f|%5c/iu.test(url)) return false;
  const target = url.slice(podPath.length);
  if (method === 'POST') return target === SUPERVISOR_CONTROL_RELATIVE_PATH || target.endsWith('/-/sparql');
  return method === 'PATCH' && (target === '.data/task/index.ttl' || REPORTS_PATH.test(target));
}
