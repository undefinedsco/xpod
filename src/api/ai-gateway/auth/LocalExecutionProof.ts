import type { AuthContext } from '../../auth/AuthContext';

export const LOCAL_EXECUTION_PROOF_HEADER = 'x-xpod-execution-proof';
export const LOCAL_EXECUTION_PROOF_SCOPE = 'execution:prove';

export interface LocalExecutionGrant {
  credentialRef: string;
  version: number;
}

export interface LocalExecutionProofInput {
  webId: string;
  podUrl: string;
  sessionId: string;
  proof: string;
}

/** The header supplies a proof to verify, never an authenticated grant by itself. */
export function localExecutionProofInput(auth: AuthContext | undefined, owner: string) {
  if (auth?.type !== 'solid' || auth.webId !== owner || !auth.viaApiKey ||
      auth.viaGatewayApiKey || auth.internalInvocation ||
      !auth.clientId || !auth.clientSecret || !auth.requestedPodUrl ||
      !auth.localExecutionProof || !auth.localExecutionSession) {
    return undefined;
  }
  return {
    webId: owner, clientId: auth.clientId, clientSecret: auth.clientSecret,
    podUrl: auth.requestedPodUrl, proof: auth.localExecutionProof, sessionId: auth.localExecutionSession,
  };
}
