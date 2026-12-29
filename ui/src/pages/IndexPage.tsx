import { useEffect } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useAuth } from '../context/AuthContextValue';
import { accountInteractionBase, scopeAccountUrl } from '../utils/account-interaction-url';
import { consumeReturnTo, getReturnToFromLocation, peekReturnTo } from '../utils/returnTo';
import { WelcomePage } from './WelcomePage';

export function IndexPage() {
  const { isLoggedIn, hasOidcPending, isInitializing } = useAuth();
  const location = useLocation();
  const inInteraction = accountInteractionBase(location.pathname) !== '/.account';
  const safeReturnTo = isLoggedIn && !hasOidcPending && !isInitializing && !inInteraction
    ? (getReturnToFromLocation(location.search) ?? peekReturnTo())
    : null;

  useEffect(() => {
    if (!safeReturnTo || isInitializing || hasOidcPending || inInteraction) return;
    const target = getReturnToFromLocation(location.search) ?? consumeReturnTo();
    if (!target) return;
    consumeReturnTo();
    window.location.assign(scopeAccountUrl(target));
  }, [hasOidcPending, inInteraction, isInitializing, location.search, safeReturnTo]);

  // If logged in and there's an OIDC flow waiting, go to consent
  if (isLoggedIn && hasOidcPending) {
    return <Navigate to={scopeAccountUrl("/.account/oidc/consent/")} replace />;
  }

  if (safeReturnTo) {
    return null;
  }

  // Account authentication alone does not prove this Xpod has a storage
  // binding — and it must not be required to have one. Land on Account
  // management; Pod creation is an explicit action there (设计第二部 §4.1 / U03).
  if (isLoggedIn) {
    return <Navigate to={scopeAccountUrl("/.account/account/")} replace />;
  }

  // Not logged in, show welcome/login page
  return <WelcomePage />;
}
