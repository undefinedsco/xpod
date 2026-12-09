import { readFileSync } from 'node:fs';
import {
  PodConnectedCredentialRepository,
  type OAuthRefreshClaimTarget,
} from '../../src/api/ai-gateway/connect';
import { createInterfaceKeyPodAccess } from './podInterfaceKeyAccess';

async function main(): Promise<void> {
  const input = JSON.parse(readFileSync(0, 'utf8')) as {
    credentials: Parameters<typeof createInterfaceKeyPodAccess>[0];
    podUrl: string;
    target: Omit<OAuthRefreshClaimTarget, 'auth'>;
  };
  const { podAccess, auth } = await createInterfaceKeyPodAccess(input.credentials);
  const repository = new PodConnectedCredentialRepository({
    podAccess,
    podBaseUrlResolver: async () => input.podUrl,
  });
  const claimed = await repository.claimOAuthRefresh!({ ...input.target, auth });
  process.stdout.write(`fixture-refresh-claim=${claimed ? 'won' : 'denied'}\n`);
}

void main().catch(() => {
  // Test credentials and exceptions stay inside the child process.
  process.exitCode = 1;
});
