import { createHash } from 'node:crypto';
import { OwnerPodAccess, type TaskCredentialSource } from '../ai-gateway/pod/OwnerPodAccess';
import { normalizeVerifiedPodRoot, type PodBaseUrlResolver } from '../ai-gateway/pod/PodBaseUrlResolver';
import { SolidSessionFactory } from '../auth/SolidSessionFactory';
import { TASK_CREDENTIAL_REF_PREFIX } from '../tasks/TaskCredentialStore';

/** The login's grant is not rotated in place: another login is another binding. */
export const AGENT_WORKER_GRANT_VERSION = 1;

/** The owner's existing CLI login. Its secret is read again for every use and is never stored by the worker. */
export interface AgentWorkerLogin {
  issuer: string;
  webId: string;
  podIri: string;
  readCredential(): { clientId: string; clientSecret: string } | undefined;
}

export function agentWorkerCredentialRef(login: Pick<AgentWorkerLogin, 'issuer' | 'webId'>): string {
  return TASK_CREDENTIAL_REF_PREFIX + createHash('sha256').update(`${login.issuer}\0${login.webId}`).digest('hex').slice(0, 32);
}

export interface AgentWorkerPodAccess {
  podIri: string;
  taskCredentials: TaskCredentialSource;
  resolvePod: PodBaseUrlResolver;
  /** A fetch signed in as the owner for this Pod, or undefined once the login stops working. */
  podFetch(): Promise<typeof fetch | undefined>;
}

/** The one place the worker's login becomes access to the owner's Pod. */
export function createAgentWorkerPodAccess(login: AgentWorkerLogin): AgentWorkerPodAccess & { podAccess: OwnerPodAccess } {
  const podIri = normalizeVerifiedPodRoot(login.podIri);
  const credentialRef = agentWorkerCredentialRef(login);
  const lease = (webId: string) => {
    const credential = webId === login.webId ? login.readCredential() : undefined;
    return credential && { ...credential, credentialRef, version: AGENT_WORKER_GRANT_VERSION };
  };
  const taskCredentials: TaskCredentialSource = {
    activeFor: async ownerWebId => lease(ownerWebId),
    forRef: async ({ credentialRef: requested, ownerWebId, version }) =>
      requested === credentialRef && (version === undefined || version === AGENT_WORKER_GRANT_VERSION) ? lease(ownerWebId) : undefined,
  };
  const resolvePod: PodBaseUrlResolver = async (webId, requested) =>
    webId === login.webId && (requested === undefined || normalizeVerifiedPodRoot(requested) === podIri) ? podIri : undefined;
  const podAccess = new OwnerPodAccess({
    sessions: new SolidSessionFactory({ tokenEndpoint: new URL('.oidc/token', login.issuer).href, publicBaseUrl: login.issuer }),
    taskCredentials,
  });
  return {
    podIri, taskCredentials, resolvePod, podAccess,
    podFetch: () => podAccess.getPodFetch(login.webId, {
      podBaseUrl: podIri, taskCredential: { credentialRef, version: AGENT_WORKER_GRANT_VERSION },
    }),
  };
}
