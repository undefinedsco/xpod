import type { AuthContext } from '../../auth/AuthContext';
import { hasExecutionHostAuthority } from '../../auth/ExecutionHostAuthority';
import { GatewayProtocolError } from '../errors';
import { resolveOwnerPodBaseUrl, type PodBaseUrlResolver } from '../pod/PodBaseUrlResolver';

export interface ChatGptPlanOwnerInput {
  webId: string;
  deployment: string;
  auth?: AuthContext;
}

export interface ChatGptPlanOwnerOptions<Store extends { getHostId(): string }> {
  podBaseUrlResolver: PodBaseUrlResolver;
  registrationsFor(owner: { webId: string; podUrl: string }): Promise<Store & { close?(): void }>;
  releaseRegistrations?(registrations: Store & { close?(): void }): void;
}

export interface ChatGptPlanOwner<Store> {
  webId: string;
  podUrl: string;
  registrations: Store;
  hostId: string;
}

export function hasChatGptPlanOwnerContext({ deployment, webId, auth }: ChatGptPlanOwnerInput): boolean {
  return deployment === 'local' && hasExecutionHostAuthority(auth) && auth.webId === webId
    && !auth.viaApiKey && !auth.viaGatewayApiKey && !auth.internalInvocation;
}

/** The verified host and owned Pod are both required before opening the local registration store. */
export async function withChatGptPlanOwner<Store extends { getHostId(): string }, Result>(
  input: ChatGptPlanOwnerInput, options: ChatGptPlanOwnerOptions<Store>,
  operation: (owner: ChatGptPlanOwner<Store>) => Result | Promise<Result>,
): Promise<Result> {
  if (!hasChatGptPlanOwnerContext(input)) {
    throw new GatewayProtocolError('ChatGPT plan authorization requires a local owner session', {
      code: 'service_access_missing', status: 403,
    });
  }
  const { webId, auth } = input;
  const podUrl = await resolveOwnerPodBaseUrl(webId, options.podBaseUrlResolver, auth);
  const registrations = await options.registrationsFor({ webId, podUrl });
  try {
    const hostId = registrations.getHostId();
    if (!hostId) throw new Error('ChatGPT plan authorization scope could not be verified');
    return await operation({ webId, podUrl, registrations, hostId });
  } finally {
    options.releaseRegistrations?.(registrations);
  }
}
