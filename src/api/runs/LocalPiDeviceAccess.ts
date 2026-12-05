import type { AiConnectionsInvocationKeyIssuer } from '../ai-gateway/auth/AiConnectionsInvocationKeyIssuer';
import type { TaskCredentialSource } from '../ai-gateway/pod/OwnerPodAccess';
import { normalizeVerifiedPodRoot, type PodBaseUrlResolver } from '../ai-gateway/pod/PodBaseUrlResolver';
import type { StoreContext } from '../chatkit/store';
import type { RunProjectionScope } from './RunProjectionOutbox';

export interface LocalDevicePodAccess {
  scope: RunProjectionScope;
  grant: { credentialRef: string; version: number };
  taskCredentials: Pick<TaskCredentialSource, 'forRef'>;
  resolvePod: PodBaseUrlResolver;
}

/** Refresh the exact locally granted authority. Rotation requires a new verified binding. */
export function createLocalDevicePodContext(input: LocalDevicePodAccess) {
  const { webId, podIri } = input.scope;
  const root = normalizeVerifiedPodRoot(podIri);
  const { credentialRef, version } = input.grant;
  return async (signal: AbortSignal): Promise<StoreContext | undefined> => {
    signal.throwIfAborted();
    const verified = await input.resolvePod(webId, root);
    signal.throwIfAborted();
    if (!verified || normalizeVerifiedPodRoot(verified) !== root) return undefined;
    const lease = await input.taskCredentials.forRef({ ownerWebId: webId, credentialRef, version });
    signal.throwIfAborted();
    if (!lease || lease.credentialRef !== credentialRef || lease.version !== version) return undefined;
    return {
      userId: webId,
      auth: {
        type: 'solid', webId, authorizedPodUrl: root, viaApiKey: true,
        clientId: lease.clientId, clientSecret: lease.clientSecret,
      },
      taskCredential: { credentialRef, version },
    };
  };
}

export function createLocalPiDeviceAccess(input: LocalDevicePodAccess & {
  invocationKeys: Pick<AiConnectionsInvocationKeyIssuer, 'issue'> &
    Partial<Pick<AiConnectionsInvocationKeyIssuer, 'issueForLocalExecution'>>;
}) {
  const resolvePodContext = createLocalDevicePodContext(input);
  return {
    resolvePodContext,
    async resolveInvocation(signal: AbortSignal, sessionId?: string) {
      const context = await resolvePodContext(signal);
      if (!context) return undefined;
      const invocation = await (sessionId && input.invocationKeys.issueForLocalExecution
        ? input.invocationKeys.issueForLocalExecution(context, input.grant, sessionId)
        : input.invocationKeys.issue(context));
      signal.throwIfAborted();
      return invocation;
    },
  };
}
