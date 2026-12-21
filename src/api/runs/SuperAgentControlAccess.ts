import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openRunRelay, type RunRelayOptions } from './RunRelay';
import { SUPERVISOR_CONTROL_RELATIVE_PATH } from './SuperAgentControl';

/** The `xpod` command's way to the Pod for one SuperAgent Run. Workers never get one. */
export interface SuperAgentControlAccess {
  /** This Run's loopback relay. The sandboxed command sends its Pod requests here. */
  readonly gatewayUrl: string;
  /** Private file with the token only that relay accepts. */
  readonly credentialFile: string;
  close(): Promise<void>;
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
  // Only one Run is active per storage directory, so anything here was left by a crash.
  // A fresh name keeps an orphaned agent's sandbox away from the next Run's file.
  const parent = path.join(options.storageDir, 'run-control');
  await rm(parent, { recursive: true, force: true });
  await mkdir(parent, { mode: 0o700 });
  const directory = await mkdtemp(path.join(parent, 'run-'));
  const credentialFile = path.join(directory, 'credential');

  const relay = await openRunRelay({
    issue, signal, fetch,
    route: (method, url) => isControlRoute(method, url, podPath) ? url : undefined,
    refusal: 'Only the Pod requests of the xpod SuperAgent commands are available to a Run',
    maxRequestBytes: MAX_REQUEST_BYTES,
  });
  const close = async (): Promise<void> => {
    await relay.close();
    await rm(directory, { recursive: true, force: true });
  };
  try {
    await writeFile(credentialFile, relay.token, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    await close();
    throw error;
  }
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
