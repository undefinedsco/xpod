import type { IncomingMessage } from 'node:http';
import { isExecutionHostRequest } from '../../runtime/GatewayAdminProxyAuth';
import type { AuthContext, SolidAuthContext } from './AuthContext';

const executionHostAuthority = Symbol('executionHostAuthority');
type ExecutionHostContext = SolidAuthContext & { readonly [executionHostAuthority]?: boolean };

/** Bind the proven transport to a fresh request context. The authority is never serialized. */
export function withExecutionHostAuthority(
  auth: AuthContext | undefined,
  request: Pick<IncomingMessage, 'socket' | 'headers' | 'method' | 'url'>,
  proxySecret?: string,
): AuthContext | undefined {
  if (auth?.type !== 'solid') return auth;
  const scoped = { ...auth, [executionHostAuthority]: isExecutionHostRequest(request, proxySecret) };
  return scoped;
}

export function hasExecutionHostAuthority(auth: AuthContext | undefined): auth is SolidAuthContext {
  return auth?.type === 'solid' && (auth as ExecutionHostContext)[executionHostAuthority] === true;
}
