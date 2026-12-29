import { useEffect } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useAuth } from '../context/AuthContextValue';
import { accountInteractionBase, scopeAccountUrl } from '../utils/account-interaction-url';
import { resolveSameOriginAccountControlUrl } from '../utils/account-control-url';
import {
  consumeReturnTo,
  getReturnToFromLocation,
  peekReturnTo,
  persistReturnTo,
  resolveReturnToSearch,
} from '../utils/returnTo';

/** CSS identity-provider entry. Not the product login controller. */
export function LoginSelectPage() {
  const { controls, isLoggedIn, hasOidcPending, isInitializing } = useAuth();
  const location = useLocation();
  const inInteraction = accountInteractionBase(location.pathname) !== '/.account';
  const queryReturnTo = inInteraction ? null : getReturnToFromLocation(location.search);

  useEffect(() => {
    if (queryReturnTo && !inInteraction) persistReturnTo(queryReturnTo);
  }, [inInteraction, queryReturnTo]);

  const safeReturnTo = isLoggedIn && !hasOidcPending && !isInitializing && !inInteraction
    ? (queryReturnTo ?? peekReturnTo())
    : null;

  useEffect(() => {
    if (!safeReturnTo || isInitializing || hasOidcPending || inInteraction) return;
    const target = queryReturnTo ?? consumeReturnTo();
    if (!target) return;
    consumeReturnTo();
    window.location.assign(scopeAccountUrl(target));
  }, [hasOidcPending, inInteraction, isInitializing, queryReturnTo, safeReturnTo]);

  if (safeReturnTo) {
    return null;
  }

  if (isLoggedIn) {
    return <Navigate to={hasOidcPending ? scopeAccountUrl('/.account/oidc/consent/') : scopeAccountUrl('/.account/account/')} replace />;
  }

  const advertised = controls?.html?.password?.login || controls?.password?.login;
  const resolved = resolveSameOriginAccountControlUrl(advertised);
  const target = resolved ? new URL(resolved) : new URL(scopeAccountUrl('/.account/login/password/'), window.location.origin);
  const safeSearch = inInteraction ? '' : resolveReturnToSearch(location.search);
  const mergedParams = new URLSearchParams(target.search);
  if (safeSearch) {
    mergedParams.set('returnTo', new URLSearchParams(safeSearch).get('returnTo')!);
  }
  const mergedSearch = mergedParams.toString() ? `?${mergedParams.toString()}` : '';
  const destination = target.pathname === scopeAccountUrl('/.account/login/')
    ? `${scopeAccountUrl('/.account/login/password/')}${mergedSearch}`
    : `${target.pathname}${mergedSearch}${target.hash}`;
  return <Navigate to={scopeAccountUrl(destination)} replace />;
}
