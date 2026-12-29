import type { AuthMode } from '../authorization/AuthMode';

const REQUEST_SCOPED_AUTH_MANAGER_CONFIG =
  'https://linkedsoftwaredependencies.org/bundles/npm/@undefineds.co/xpod/^0.0.0/config/authorization/request-scoped-manager.json';

export function cssAuthModeConfigImports(authMode: AuthMode): string[] {
  switch (authMode) {
    case 'acl':
      return [
        'css:config/ldp/authorization/webacl.json',
        'css:config/util/auxiliary/acl.json',
        REQUEST_SCOPED_AUTH_MANAGER_CONFIG,
      ];
    case 'allow-all':
      return [
        'css:config/ldp/authorization/allow-all.json',
        'css:config/util/auxiliary/empty.json',
      ];
    case 'acp':
    default:
      return [
        'css:config/ldp/authorization/acp.json',
        'css:config/util/auxiliary/acr.json',
        REQUEST_SCOPED_AUTH_MANAGER_CONFIG,
      ];
  }
}

