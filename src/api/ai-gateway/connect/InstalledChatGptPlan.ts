import { lstatSync, mkdirSync } from 'node:fs';
import { installationStorageRoot } from '../../../runtime/installation-storage-root';
import type { ProviderHttpTransport } from '../../service/provider-http-transport';
import type { CredentialVault } from '../credentials/CredentialVault';
import { LocalOAuthRegistrationRepository } from '../credentials/LocalOAuthRegistrationRepository';
import type { PodBaseUrlResolver } from '../pod/PodBaseUrlResolver';
import type { ProviderRegistry } from '../providers/ProviderRegistry';
import { createChatGptPlanAuthorization } from './ChatGptPlanAuthorizationSession';
import { ChatGptPlanConnection } from './ChatGptPlanConnection';
import { CHATGPT_PLAN_INTEGRATION, CHATGPT_PLAN_OFFERING, CHATGPT_PLAN_PROVIDER } from './ChatGptPlanOAuth';
import type { ChatGptPlanOwnerOptions } from './ChatGptPlanOwner';

export interface InstalledChatGptPlan {
  authorization: ReturnType<typeof createChatGptPlanAuthorization>;
  connection: ChatGptPlanConnection;
}

/** The catalogue grant and installation storage boundary both have to exist before wiring a host session. */
export function createInstalledChatGptPlan(options: {
  edition: 'local' | 'cloud';
  databaseUrl: string;
  servedRoot?: string;
  registry: ProviderRegistry;
  podBaseUrlResolver: PodBaseUrlResolver;
  transport: ProviderHttpTransport;
  secretCellVaultFactory?: () => CredentialVault;
}): InstalledChatGptPlan | undefined {
  const { edition, servedRoot, secretCellVaultFactory, registry, transport, podBaseUrlResolver } = options;
  if (edition !== 'local' || !servedRoot || !secretCellVaultFactory) return undefined;
  const admission = registry.admissionForCredential({
    provider: CHATGPT_PLAN_PROVIDER, offeringId: CHATGPT_PLAN_OFFERING,
    authMode: 'authorizationCodeOAuth', deployment: edition,
  });
  if (admission?.decision.status !== 'admitted' || admission.offering.oauthIntegrationId !== CHATGPT_PLAN_INTEGRATION) {
    return undefined;
  }
  const storageDirectory = installationStorageRoot(options.databaseUrl, servedRoot, 'ai-connections');
  if (!storageDirectory) return undefined;

  const custody = {
    podBaseUrlResolver,
    async registrationsFor({ webId, podUrl }) {
      mkdirSync(storageDirectory, { recursive: true, mode: 0o700 });
      const directory = lstatSync(storageDirectory);
      if (!directory.isDirectory() || (process.platform !== 'win32' && (directory.mode & 0o077) !== 0)) {
        throw new Error('The AI connection installation directory must be private');
      }
      return new LocalOAuthRegistrationRepository({
        scope: { storageDirectory, webId, podRoot: podUrl },
        vault: secretCellVaultFactory(),
      });
    },
    releaseRegistrations: (repository: { close?(): void }) => repository.close?.(),
  } satisfies ChatGptPlanOwnerOptions<LocalOAuthRegistrationRepository>;
  return {
    authorization: createChatGptPlanAuthorization({ ...custody, transport }),
    connection: new ChatGptPlanConnection({ ...custody, transport }),
  };
}
