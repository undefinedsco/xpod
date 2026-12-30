import { boolean, object, string } from 'yup';
import { getLoggerFor } from 'global-logger-factory';
import {
  BadRequestHttpError,
  FoundHttpError,
  JsonInteractionHandler,
  assertAccountId,
  assertOidcInteraction,
  finishInteraction,
  forgetWebId,
  parseSchema,
  validateWithError,
} from '@solid/community-server';
import type {
  Json,
  JsonInteractionHandlerInput,
  JsonRepresentation,
  JsonView,
  ProviderFactory,
} from '@solid/community-server';
import type {
  OwnedWebIdEntry,
  PodOwnershipResolver,
  PodOwnershipTarget,
} from './PodOwnershipResolver';
import { ProvisionCodeCodec } from '../../provision/ProvisionCodeCodec';
import type { Provider } from 'oidc-provider';
import { isRememberedClientId, RememberedClientGrantStore } from './RememberedClientGrantStore';

const inSchema = object({
  webId: string().required().test('exact-webid', 'WebID must not contain surrounding whitespace or control characters',
    (value) => typeof value === 'string' && value === value.trim() && !/[\r\n\t]/u.test(value)),
  remember: boolean().default(false),
});

export interface ScopedPickWebIdHandlerOptions {
  ownershipResolver: PodOwnershipResolver;
  providerFactory: ProviderFactory;
  storageBaseUrl?: string;
  provisionBaseUrl?: string;
  rememberedClientGrantStore?: RememberedClientGrantStore;
}

type WebIdEntry = OwnedWebIdEntry & Record<string, Json | undefined>;

/**
 * CSS-compatible WebID picker scoped to the current storage provider.
 *
 * The handler owns only the OIDC interaction flow. WebID account links and
 * Pod placement are resolved behind the injected PodOwnershipResolver so the
 * consent path does not know which database or storage implementation backs
 * CSS identity data.
 */
export class ScopedPickWebIdHandler extends JsonInteractionHandler implements JsonView {
  private readonly logger = getLoggerFor(this);
  private readonly ownershipResolver: PodOwnershipResolver;
  private readonly providerFactory: ProviderFactory;
  private readonly storageBaseUrl?: string;
  private readonly provisionBaseUrl?: string;
  private readonly rememberedClientGrantStore?: RememberedClientGrantStore;

  public constructor(options: ScopedPickWebIdHandlerOptions) {
    super();
    this.ownershipResolver = options.ownershipResolver;
    this.providerFactory = options.providerFactory;
    this.storageBaseUrl = normalizeOptionalUrl(options.storageBaseUrl);
    this.provisionBaseUrl = normalizeOptionalUrl(options.provisionBaseUrl);
    this.rememberedClientGrantStore = options.rememberedClientGrantStore;
  }

  public async getView({ accountId, oidcInteraction }: JsonInteractionHandlerInput): Promise<JsonRepresentation> {
    assertAccountId(accountId);
    const provider = await this.providerFactory.getProvider();
    const description = parseSchema(inSchema);
    const target = await this.resolveTargetStorage(provider, oidcInteraction);
    const { entries, accountWebIds } = await this.resolveScopedEntries(accountId, target);
    const resumeWebId = await this.findResumeWebId(provider, oidcInteraction, entries);

    return {
      json: {
        ...description,
        webIds: entries.map((entry) => entry.webId),
        entries,
        storageRoot: target.storageUrl,
        accountWebIds,
        ...(resumeWebId ? { resumeWebId } : {}),
      },
    };
  }

  private async findResumeWebId(
    provider: Provider,
    interaction: JsonInteractionHandlerInput['oidcInteraction'],
    entries: WebIdEntry[],
  ): Promise<string | undefined> {
    const clientId = interaction?.params.client_id;
    if (!isRememberedClientId(clientId) || interaction?.prompt?.name !== 'login' ||
      interaction.params.max_age !== undefined) {
      return undefined;
    }
    const reasons = interaction.prompt.reasons;
    // Other login checks require user input; resubmitting the same WebID cannot
    // satisfy them and would repeatedly return to the same login interaction.
    if (!Array.isArray(reasons) || reasons.length !== 1 || reasons[0] !== 'no_session') {
      return undefined;
    }
    const prompt = interaction.params.prompt;
    if (prompt !== undefined && (typeof prompt !== 'string' || /(?:^|\s)(?:login|select_account)(?:\s|$)/u.test(prompt))) {
      return undefined;
    }
    const webIds = [...new Set(entries.map((entry) => entry.webId))];
    if (webIds.length !== 1) {
      return undefined;
    }
    // This only offers a login choice. OIDC still evaluates consent prompts and
    // missing scopes after the client submits that choice and resumes the flow.
    const grant = await this.rememberedClientGrantStore?.find(provider, webIds[0], clientId);
    return grant ? webIds[0] : undefined;
  }

  public async handle({ oidcInteraction, accountId, json }: JsonInteractionHandlerInput): Promise<never> {
    assertOidcInteraction(oidcInteraction);
    assertAccountId(accountId);
    const { webId, remember } = await validateWithError(inSchema, json);
    const provider = await this.providerFactory.getProvider();
    const target = await this.resolveTargetStorage(provider, oidcInteraction);
    const { entries } = await this.resolveScopedEntries(accountId, target);

    if (!entries.some((entry) => entry.webId === webId)) {
      this.logger.warn('Rejected an unverified WebID selection; ownership could not be established');
      throw new BadRequestHttpError('WebID does not belong to this storage provider.');
    }

    await this.clearSelectedWebId(provider, oidcInteraction);
    const location = await finishInteraction(oidcInteraction, {
      login: {
        accountId: webId,
        remember,
      },
    }, true);
    throw new FoundHttpError(location);
  }

  private async clearSelectedWebId(
    provider: Provider,
    interaction: NonNullable<JsonInteractionHandlerInput['oidcInteraction']>,
  ): Promise<void> {
    const clientId = interaction.params.client_id;
    const accountId = interaction.session?.accountId;
    const remembered = accountId && isRememberedClientId(clientId) && interaction.grantId
      ? await this.rememberedClientGrantStore?.find(provider, accountId, clientId)
      : undefined;
    if (!remembered || remembered.jti !== interaction.grantId) {
      await forgetWebId(provider, interaction);
      return;
    }

    // Preserve only explicitly remembered consent. Detach every current grant
    // reference so oidc-provider can establish the selected WebID's own grant.
    const session = await provider.Session.find(interaction.session!.cookie);
    if (session) {
      delete session.accountId;
      delete session.authorizationFor(clientId as string).grantId;
      await session.persist();
    }
    delete interaction.grantId;
    delete interaction.result?.consent;
    delete interaction.lastSubmission?.consent;
  }

  private async resolveScopedEntries(
    accountId: string,
    target: PodOwnershipTarget,
  ): Promise<{ entries: WebIdEntry[]; accountWebIds: 'none' | 'present' | 'unknown' }> {
    try {
      const candidateWebIds = await this.ownershipResolver.listAccountWebIds(accountId);
      if (!Array.isArray(candidateWebIds)) {
        this.logger.warn('Pod ownership resolver returned no candidate WebIDs; refusing unverified choices');
        return { entries: [], accountWebIds: 'unknown' };
      }

      const entries = await this.ownershipResolver.resolveOwnedWebIds({
        accountId,
        candidateWebIds,
        target,
      });
      if (!Array.isArray(entries)) {
        this.logger.warn('Pod ownership resolver returned no owned WebIDs; refusing unverified choices');
        return { entries: [], accountWebIds: 'unknown' };
      }

      return {
        entries: entries.filter(isOwnedWebIdEntry),
        accountWebIds: candidateWebIds.length > 0 ? 'present' : 'none',
      };
    } catch {
      // Resolver implementations may wrap database or remote failures. Do
      // not expose those details (which can include credentials) to OIDC.
      this.logger.warn('Pod ownership resolver failed; refusing unverified WebIDs');
      return { entries: [], accountWebIds: 'unknown' };
    }
  }

  private async resolveTargetStorage(
    provider: { issuer: string },
    oidcInteraction?: JsonInteractionHandlerInput['oidcInteraction'],
  ): Promise<PodOwnershipTarget> {
    const provisionCode = extractProvisionCode(oidcInteraction);
    if (!provisionCode) {
      return { storageUrl: ensureTrailingSlash(this.storageBaseUrl ?? provider.issuer) };
    }

    const payload = new ProvisionCodeCodec(this.provisionBaseUrl ?? provider.issuer).decode(provisionCode);
    if (!payload) {
      throw new BadRequestHttpError('Invalid or expired provisionCode.');
    }

    const storageUrl = payload.spDomain
      ? `https://${payload.spDomain}`
      : payload.spUrl;
    // CSS holds the Account lock during GET and POST. ProvisionPodStore already
    // persists verified remote Pod owners: consume those durable bindings here
    // instead of rechecking an offline Local node while holding the lock.
    return { storageUrl: ensureTrailingSlash(storageUrl) };
  }
}

function isOwnedWebIdEntry(value: OwnedWebIdEntry): value is WebIdEntry {
  return Boolean(value)
    && typeof value.webId === 'string'
    && value.webId.length > 0
    && value.webId === value.webId.trim()
    && !/[\r\n\t]/u.test(value.webId)
    && typeof value.storageUrl === 'string'
    && value.storageUrl.length > 0
    && (value.storageMode === 'cloud' || value.storageMode === 'local' || value.storageMode === 'custom');
}

function ensureTrailingSlash(url: string): string {
  return url.replace(/\/+$/u, '') + '/';
}

function normalizeOptionalUrl(url: string | undefined): string | undefined {
  const trimmed = url?.trim();
  return trimmed ? trimmed : undefined;
}

function extractProvisionCode(oidcInteraction: JsonInteractionHandlerInput['oidcInteraction']): string | undefined {
  const params = oidcInteraction?.params as Record<string, unknown> | undefined;
  const value = params?.provisionCode;
  if (typeof value === 'string' && value.trim().length > 0) {
    return value.trim();
  }

  // Inrupt deliberately exposes only standard login options. Carry the
  // current Local provisioning scope in the registered redirect URI so the
  // Cloud IdP can resolve the exact Local storage provider during consent.
  const redirectUri = params?.redirect_uri;
  if (typeof redirectUri !== 'string') {
    return undefined;
  }
  try {
    const provisionCode = new URL(redirectUri).searchParams.get('provisionCode')?.trim();
    return provisionCode || undefined;
  } catch {
    return undefined;
  }
}
