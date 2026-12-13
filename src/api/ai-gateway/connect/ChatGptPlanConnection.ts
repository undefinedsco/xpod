import type { ProviderHttpTransport } from '../../service/provider-http-transport';
import type { AiProviderCredentialSummary } from './index';
import {
  executionHostModelSelectionRef,
  type ExecutionHostCredentialPool, type ExecutionHostCredentialScope,
} from '../credentials/ExecutionHostConnection';
import {
  isLocalOAuthRegistrationId, type LocalOAuthRegistrationRepository, type LocalOAuthRegistrationSummary,
} from '../credentials/LocalOAuthRegistrationRepository';
import { GatewayProtocolError } from '../errors';
import { OpenAiCompatibleModelsAdapter, type DiscoveredProviderModel } from '../models/ProviderModelsAdapter';
import {
  CHATGPT_PLAN_ISSUER, CHATGPT_PLAN_RESOURCE, CHATGPT_PLAN_SCOPE, CHATGPT_PLAN_TOKEN_ENDPOINT,
  CHATGPT_PLAN_PROVIDER, CHATGPT_PLAN_OFFERING,
  chatGptPlanTokens, isIssuedChatGptClient, verifyChatGptPlanSubject,
} from './ChatGptPlanOAuth';
import { hasChatGptPlanOwnerContext, withChatGptPlanOwner, type ChatGptPlanOwnerInput, type ChatGptPlanOwnerOptions } from './ChatGptPlanOwner';

type RegistrationStore = Pick<LocalOAuthRegistrationRepository, 'getHostId' | 'list' | 'openEligibleCredential' | 'renew' | 'revoke'>;

interface ChatGptPlanConnectionOptions extends ChatGptPlanOwnerOptions<RegistrationStore> {
  transport: ProviderHttpTransport;
  now?: () => Date;
}

interface SelectedRegistration extends ChatGptPlanOwnerInput {
  registrationId: string;
  signal?: AbortSignal;
}

const MODEL_CATALOG_TTL_MS = 5 * 60_000;
const MAX_MODEL_CATALOGS = 128;

/** Shared host-local custody for the selected connection's model and inference operations. */
export class ChatGptPlanConnection implements ExecutionHostCredentialPool {
  public readonly provider = CHATGPT_PLAN_PROVIDER;
  public readonly offeringId = CHATGPT_PLAN_OFFERING;
  public readonly recognizes = isLocalOAuthRegistrationId;
  private readonly models: OpenAiCompatibleModelsAdapter;
  private readonly now: () => Date;
  private readonly catalogs = new Map<string, {
    revision: number; expiresAt: number; models: DiscoveredProviderModel[];
  }>();

  public constructor(private readonly options: ChatGptPlanConnectionOptions) {
    this.models = new OpenAiCompatibleModelsAdapter({
      protocol: 'chatgpt-plan-models', transport: options.transport,
    });
    this.now = options.now ?? (() => new Date());
  }

  public readonly resolve: ExecutionHostCredentialPool['resolve'] = async (input) => {
    if (!hasChatGptPlanOwnerContext(input)) return undefined;
    const binding = await withChatGptPlanOwner(input, this.options, (owner) => {
      const registration = this.findRegistration(owner.registrations, input.credentialId);
      return registration && {
        registration,
        modelSelectionRef: executionHostModelSelectionRef({ ...owner, connectionId: registration.registrationId }),
      };
    });
    if (!binding) return undefined;
    const { registration, modelSelectionRef } = binding;
    const selection = { ...input, registrationId: registration.registrationId };
    return {
      id: registration.registrationId,
      provider: CHATGPT_PLAN_PROVIDER,
      offeringId: CHATGPT_PLAN_OFFERING,
      authMode: 'authorizationCodeOAuth',
      enabled: registrationCanUseInference(registration),
      modelSelectionRef,
      discoverModels: (signal, options) => options?.allowCached
        ? this.readCurrentModels({ ...selection, signal })
        : this.discoverModels({ ...selection, signal }),
      openAccess: async (signal) => {
        const { accessToken } = await this.openAccess({ ...selection, signal });
        return { accessToken, serverPolicy: 'chatgpt-plan-responses' };
      },
    };
  };

  public async list(input: ExecutionHostCredentialScope): Promise<AiProviderCredentialSummary[]> {
    if (!hasChatGptPlanOwnerContext(input)) return [];
    return withChatGptPlanOwner(input, this.options, ({ registrations, webId, podUrl, hostId }) => registrations.list()
      .filter((row) => row.status === 'active' && isChatGptPlanRegistration(row))
      .map((row) => ({
        ...this.publicSummary(row),
        modelSelectionRef: executionHostModelSelectionRef({
          webId, podUrl, hostId, connectionId: row.registrationId,
        }),
      })));
  }

  public async revoke(input: ExecutionHostCredentialScope & { credentialId: string }): Promise<AiProviderCredentialSummary | undefined> {
    if (!hasChatGptPlanOwnerContext(input)) return undefined;
    return withChatGptPlanOwner(input, this.options, ({ registrations }) => {
      const registration = this.findRegistration(registrations, input.credentialId);
      if (!registration) return undefined;
      const result = registrations.revoke({
        registrationId: registration.registrationId, expectedRevision: registration.revision,
      });
      if (result.status === 'stale') {
        throw new GatewayProtocolError('The selected connection was updated during revocation', {
          code: 'credential_unavailable', status: 409,
        });
      }
      if (result.status !== 'revoked') return undefined;
      this.catalogs.delete(registration.registrationId);
      return this.publicSummary(result.registration);
    });
  }

  private publicSummary(registration: LocalOAuthRegistrationSummary): AiProviderCredentialSummary {
    const expired = Date.parse(registration.expiresAt) <= this.now().getTime();
    return {
      id: registration.registrationId,
      provider: CHATGPT_PLAN_PROVIDER,
      offeringId: CHATGPT_PLAN_OFFERING,
      authMode: 'oauth',
      label: registration.accountLabel ?? registration.email,
      enabled: registration.status === 'active',
      priority: 100,
      health: registration.reauthRequired || (expired && !registration.renewable) ? 'expired' : 'unknown',
      expiresAt: registration.expiresAt,
      version: registration.revision,
      custody: 'execution-host',
      actions: ['test', 'revoke', 'reauthorize'],
    };
  }

  private async readCurrentModels(input: SelectedRegistration): Promise<DiscoveredProviderModel[]> {
    input.signal?.throwIfAborted();
    const registration = await withChatGptPlanOwner(input, this.options, ({ registrations }) =>
      this.findRegistration(registrations, input.registrationId));
    if (!registration || !registrationCanUseInference(registration)) throw connectionUnavailable();
    const cached = this.catalogs.get(input.registrationId);
    if (cached && cached.revision === registration.revision && cached.expiresAt > this.now().getTime()) {
      return structuredClone(cached.models);
    }
    return this.discoverModels(input);
  }

  public async discoverModels(input: SelectedRegistration): Promise<DiscoveredProviderModel[]> {
    const { accessToken, revision } = await this.openAccess(input);
    const models = await this.models.fetchPlanModels(accessToken, input.signal);
    this.catalogs.delete(input.registrationId);
    if (this.catalogs.size >= MAX_MODEL_CATALOGS) {
      const oldest = this.catalogs.keys().next().value;
      if (oldest !== undefined) this.catalogs.delete(oldest);
    }
    this.catalogs.set(input.registrationId, {
      revision, models: structuredClone(models), expiresAt: this.now().getTime() + MODEL_CATALOG_TTL_MS,
    });
    return models;
  }

  /** Only backend runtime callers may open this token. Other tokens remain in the vault. */
  public async openAccess(input: SelectedRegistration): Promise<{ accessToken: string; revision: number }> {
    input.signal?.throwIfAborted();
    return withChatGptPlanOwner(input, this.options, async ({ registrations }) => {
      const registration = this.findRegistration(registrations, input.registrationId);
      if (!registration) throw connectionUnavailable();

      const selector = { registrationId: registration.registrationId };
      let eligible = await registrations.openEligibleCredential(selector);
      if (eligible.status === 'expired') {
        input.signal?.throwIfAborted();
        const outcome = await registrations.renew({
          ...selector, expectedRevision: registration.revision,
          exchange: (refreshToken) => this.refresh(registration, refreshToken, input.signal),
        });
        if (outcome.status === 'renewal_deferred') {
          const seconds = Math.max(1, Math.ceil((Date.parse(outcome.earliestRefreshAt) - this.now().getTime()) / 1000));
          throw new GatewayProtocolError('The selected ChatGPT plan connection cannot renew yet', {
            code: 'credential_unavailable', status: 429, details: { retryAfter: String(seconds) },
          });
        }
        // A competing process may have finished with a newer version while we
        // waited. Reload this exact connection, without starting another exchange.
        eligible = await registrations.openEligibleCredential(selector);
        if (eligible.status === 'expired' && outcome.status === 'renewal_pending') {
          throw new GatewayProtocolError('The selected ChatGPT plan connection is renewing', {
            code: 'credential_unavailable', status: 503,
          });
        }
      }
      input.signal?.throwIfAborted();
      if (eligible.status !== 'opened') throw connectionUnavailable();
      const { credential } = eligible;
      if (!credential.grantedScopes.includes(CHATGPT_PLAN_SCOPE)) throw connectionUnavailable();
      return { accessToken: credential.accessToken, revision: credential.registration.revision };
    });
  }

  private findRegistration(registrations: RegistrationStore, id: string): LocalOAuthRegistrationSummary | undefined {
    return registrations.list().find((row) => row.registrationId === id && isChatGptPlanRegistration(row));
  }

  private async refresh(registration: LocalOAuthRegistrationSummary, refreshToken: string, signal?: AbortSignal) {
    const response = await this.options.transport.request({
      url: CHATGPT_PLAN_TOKEN_ENDPOINT, method: 'POST', signal, redirect: 'error', allowPrivateNetwork: false,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token', refresh_token: refreshToken,
        client_id: registration.clientId, resource: CHATGPT_PLAN_RESOURCE,
      }),
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new Error('ChatGPT plan refresh was not completed');
    }
    const body: unknown = await response.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('ChatGPT plan token response is invalid');
    const tokens = chatGptPlanTokens(body as Record<string, unknown>, this.now());
    if (tokens.idToken && await verifyChatGptPlanSubject(this.options.transport, tokens.idToken, registration.clientId) !== registration.subject) {
      throw new Error('ChatGPT plan refresh identity changed');
    }
    return { ...tokens, inferenceGrant: CHATGPT_PLAN_SCOPE };
  }
}

function isChatGptPlanRegistration(registration: LocalOAuthRegistrationSummary): boolean {
  return registration.issuer === CHATGPT_PLAN_ISSUER && isIssuedChatGptClient(registration.clientId);
}

function registrationCanUseInference(registration: LocalOAuthRegistrationSummary): boolean {
  return registration.status === 'active' && !registration.reauthRequired && registration.inferenceEligible;
}

function connectionUnavailable(): GatewayProtocolError {
  return new GatewayProtocolError('The selected host-local ChatGPT plan connection is unavailable', {
    code: 'credential_unavailable', status: 403,
  });
}
