import type {
  AiConnectionsProvider,
  AiProviderAuthorizationMethod,
  AiProviderCredentialSummary,
  AiProviderOffering,
} from './ai-connections-client'
import { AI_CONNECTIONS_PROVIDERS } from './client/types'
import { AI_CONNECTIONS_PROVIDER_DIRECTORY } from './provider-directory'

// Built-in provider and offering catalog. This is the single place that names a
// provider or an offering; display layers project from it instead of keeping a
// second copy, which is how the same offering used to appear under two names.

export { AI_CONNECTIONS_PROVIDER_DIRECTORY, providerPresentation } from './provider-directory'

const LOCALIZED_PROVIDER_LABELS: Partial<Record<AiConnectionsProvider, string>> = {
  bailian: '百炼',
  zhipu: '智谱 AI',
};

export const PROVIDER_LABELS = Object.fromEntries(
  AI_CONNECTIONS_PROVIDER_DIRECTORY.map(({ id, name }) => [id, LOCALIZED_PROVIDER_LABELS[id] ?? name]),
) as Record<AiConnectionsProvider, string>;

export const DEFAULT_PROVIDER_OFFERINGS: AiProviderOffering[] = [
  { id: 'api-platform', label: 'API Platform', kind: 'api-platform', lifecycle: 'active', authModes: ['apiKey'] },
];

/**
 * How an offering accepts a key: typed into Xpod's own form (this entry) or
 * minted in the provider's console (the browser-assisted entry below). An
 * offering that declares its actions declares this one too - the catalog names
 * the action by id and the server only decides whether the entry is usable in a
 * given deployment. The wording a user reads is the applet's
 * (`display-wording.ts`), so the same action cannot be named three ways.
 */
export const API_KEY_METHOD: AiProviderAuthorizationMethod = {
  id: 'api-key',
  authMode: 'apiKey',
  lifecycle: 'active',
};

/**
 * The connect entry that opens the provider's own console so the user signs in
 * there and mints a key. Which ways in exist is offering data, so the entry is
 * declared on the offerings that accept a key (`authModes` keeps the mechanical
 * truth, `apiKey`) instead of on a provider-level label, and it points at the
 * `consoleUrl` the offering already carries.
 *
 * Providers without this action use the API Key form directly or a local
 * service. Opening a console does not perform OAuth or connect an account.
 *
 * The id names the action the way its siblings do (browser-login / device-code /
 * local-session-import); the wording follows from the id in the applet, and the
 * legacy 「登录」 was retired because it named the provider rather than the
 * action - which is what let a provider-level string claim a capability no
 * offering declared.
 */
export const BROWSER_LOGIN_METHOD: AiProviderAuthorizationMethod = {
  id: 'browser-login',
  authMode: 'apiKey',
  connectMode: 'browserAssistedApiKey',
  lifecycle: 'active',
};

/** Both ways a key arrives, for an offering whose provider has a console. */
const API_KEY_METHODS: AiProviderAuthorizationMethod[] = [API_KEY_METHOD, BROWSER_LOGIN_METHOD];

export const OPENCODE_GO_USAGE_URL = 'https://opencode.ai/inference/go/v1/usage';

const CUSTOM_DISPLAY_OFFERINGS = [{
  offering: {
    id: 'opencode-go',
    credentialMigrationFrom: ['openai-compatible'],
    label: 'OpenCode Go',
    kind: 'token-plan',
    lifecycle: 'active',
    authModes: ['apiKey'],
    authorizationMethods: [API_KEY_METHOD],
    runtimeProviderIds: ['custom'],
    consoleUrl: 'https://opencode.ai/console/',
    subscriptionUrl: 'https://opencode.ai/console/go',
    endpoints: [{ protocol: 'chatCompletions', baseUrl: 'https://opencode.ai/inference/go/openai/v1' }],
    modelDiscovery: { strategy: 'openaiCompatible', baseUrl: 'https://opencode.ai/inference/go/v1', path: '/models', endpointProtocol: 'chatCompletions' },
    quota: { strategy: 'subscription', url: 'https://opencode.ai/console/go' },
  } satisfies AiProviderOffering,
  legacyEndpoints: ['https://opencode.ai/zen/go/v1'],
}];

/** The catalog identity of an API-key connection on a declared service endpoint. */
export function resolveCustomCredentialDisplayOffering(
  credential: Pick<AiProviderCredentialSummary, 'authMode' | 'compatibility' | 'offeringId'>,
  normalizedEndpoint: string,
): { id: string; label: string } | undefined {
  if (credential.authMode !== 'apiKey' || credential.compatibility === 'anthropic') return;
  const entry = CUSTOM_DISPLAY_OFFERINGS.find(({ offering, legacyEndpoints }) => (
    (credential.offeringId === offering.id || offering.credentialMigrationFrom?.includes(credential.offeringId))
    && (offering.endpoints.some(({ baseUrl }) => baseUrl === normalizedEndpoint) || legacyEndpoints.includes(normalizedEndpoint))
  ));
  if (entry) return { id: entry.offering.id, label: entry.offering.label };
}

export const CUSTOM_DEFAULT_OFFERINGS: AiProviderOffering[] = [
  {
    id: 'openai-compatible',
    label: 'OpenAI Compatible',
    kind: 'api-platform',
    lifecycle: 'active',
    authModes: ['apiKey'],
    runtimeProviderIds: ['custom'],
    consoleUrl: 'https://undefineds.co',
    subscriptionUrl: 'https://undefineds.co',
    // A user-owned endpoint replaces this placeholder; it exists so the
    // descriptor always names a route rather than an empty list.
    endpoints: [{ protocol: 'chatCompletions', baseUrl: 'https://example.invalid/v1' }],
    modelDiscovery: { strategy: 'openaiCompatible', path: '/models', endpointProtocol: 'chatCompletions' },
    quota: { strategy: 'unsupported', url: 'https://undefineds.co' },
  },
  {
    id: 'anthropic-compatible',
    label: 'Anthropic Compatible',
    kind: 'api-platform',
    lifecycle: 'active',
    authModes: ['apiKey'],
    runtimeProviderIds: ['custom'],
    consoleUrl: 'https://undefineds.co',
    subscriptionUrl: 'https://undefineds.co',
    endpoints: [{ protocol: 'anthropic', baseUrl: 'https://example.invalid/v1' }],
    modelDiscovery: { strategy: 'anthropic', path: '/models', endpointProtocol: 'anthropic' },
    quota: { strategy: 'unsupported', url: 'https://undefineds.co' },
  },
  ...CUSTOM_DISPLAY_OFFERINGS.map(({ offering }) => offering),
];

/**
 * OpenAI's public API authority.
 *
 * Both the paid API Platform offering and the dormant subscription offering
 * address it: the published open-source sign-in path uses the public Responses
 * API with the granted token, never the retired first-party ChatGPT backend.
 */
const OPENAI_API_BASE_URL = 'https://api.openai.com/v1';

const KIMI_SUBSCRIPTION_URL = 'https://www.kimi.com/code';
const KIMI_SUBSCRIPTION_CONSOLE_URL = 'https://www.kimi.com/code/console';
const KIMI_USAGE_POLICY_URL = 'https://www.kimi.com/user/agreement';
const KIMI_CODING_BASE_URL = 'https://api.kimi.com/coding/v1';
const KIMI_ANTHROPIC_BASE_URL = 'https://api.kimi.com/coding/';
const MOONSHOT_CONSOLE_URL = 'https://platform.moonshot.cn/console/api-keys';
const MOONSHOT_ACCOUNT_URL = 'https://platform.moonshot.cn/console/account';
const MOONSHOT_USAGE_POLICY_URL = 'https://platform.moonshot.cn/docs/intro';
const MOONSHOT_BASE_URL = 'https://api.moonshot.ai/v1';
const BAILIAN_CONSOLE_URL = 'https://bailian.console.aliyun.com/';
const BAILIAN_USAGE_POLICY_URL = 'https://help.aliyun.com/zh/model-studio/';
const ZHIPU_CONSOLE_URL = 'https://open.bigmodel.cn/usercenter/apikeys';
const ZHIPU_USAGE_POLICY_URL = 'https://open.bigmodel.cn/';
const ZHIPU_API_BASE_URL = 'https://open.bigmodel.cn/api/paas/v4';
const ZHIPU_CODING_BASE_URL = 'https://open.bigmodel.cn/api/coding/paas/v4';

export const PROVIDER_OFFERINGS: Partial<Record<AiConnectionsProvider, AiProviderOffering[]>> = {
  openai: [
    {
      id: 'official-subscription',
      label: 'OpenAI Subscription',
      kind: 'oauth-subscription',
      lifecycle: 'unavailable',
      // The published open-source path is interactive browser OAuth with a
      // per-account issued client and an exact loopback callback. `authModes`
      // says what a granted session would produce (an OAuth credential at Xpod's
      // own custody); the only entry is the browser authorization-code flow.
      // No device-code entry and no host-session import ships for this offering,
      // so a Pod read that never reaches the Gateway capability route still
      // cannot render a path this build is not registered for.
      authModes: ['oauth'],
      authorizationMethods: [{
        id: 'browser-oauth',
        authMode: 'oauth',
        connectMode: 'authorizationCodeOAuth',
        lifecycle: 'unavailable',
      }],
      productLabel: 'OpenAI',
      runtimeProviderIds: ['openai'],
      credentialPrefixHints: [],
      consoleUrl: 'https://chatgpt.com/codex',
      subscriptionUrl: 'https://chatgpt.com/codex',
      // Dormant prospective route only: the granted token reaches the public
      // Responses API (and GET /models) at this authority. The retired ChatGPT
      // backend is not a route this product may advertise or call, and no
      // registration, credential custody or model verification ships here.
      endpoints: [{ protocol: 'responses', baseUrl: OPENAI_API_BASE_URL }],
      modelDiscovery: { strategy: 'unsupported', path: '/models', endpointProtocol: 'responses' },
      quota: { strategy: 'subscription', url: 'https://chatgpt.com/codex' },
      usagePolicyUrl: 'https://openai.com/policies/usage-policies/',
      region: 'global',
    },
    {
      id: 'api-platform',
      label: 'API Platform',
      kind: 'api-platform',
      lifecycle: 'active',
      authModes: ['apiKey'],
      authorizationMethods: API_KEY_METHODS,
      productLabel: 'OpenAI',
      runtimeProviderIds: ['openai'],
      credentialPrefixHints: ['sk-'],
      consoleUrl: 'https://platform.openai.com/api-keys',
      subscriptionUrl: 'https://platform.openai.com/settings/organization/billing/overview',
      endpoints: [
        { protocol: 'responses', baseUrl: OPENAI_API_BASE_URL },
        { protocol: 'chatCompletions', baseUrl: OPENAI_API_BASE_URL },
      ],
      modelDiscovery: { strategy: 'openaiCompatible', path: '/models', endpointProtocol: 'responses' },
      quota: { strategy: 'providerApi', url: 'https://platform.openai.com/usage' },
      usagePolicyUrl: 'https://openai.com/policies/usage-policies/',
      workloads: ['index'],
      region: 'global',
    },
  ],
  anthropic: [
    {
      id: 'official-subscription',
      label: 'Claude Pro / Max',
      kind: 'oauth-subscription',
      lifecycle: 'unavailable',
      authModes: ['oauth'],
      authorizationMethods: [],
      productLabel: 'Claude Code',
      runtimeProviderIds: ['anthropic'],
      credentialPrefixHints: [],
      consoleUrl: 'https://claude.ai/',
      subscriptionUrl: 'https://claude.com/pricing',
      endpoints: [],
      modelDiscovery: { strategy: 'unsupported', path: '/models', endpointProtocol: 'anthropic' },
      quota: { strategy: 'subscription', url: 'https://claude.ai/settings/usage' },
      usagePolicyUrl: 'https://www.anthropic.com/legal/aup',
      region: 'global',
    },
    {
      id: 'api-platform',
      label: 'API Platform',
      kind: 'api-platform',
      lifecycle: 'active',
      authModes: ['apiKey'],
      authorizationMethods: API_KEY_METHODS,
      productLabel: 'Anthropic',
      runtimeProviderIds: ['anthropic'],
      credentialPrefixHints: ['sk-ant-'],
      consoleUrl: 'https://console.anthropic.com/settings/keys',
      subscriptionUrl: 'https://console.anthropic.com/settings/plans',
      endpoints: [{ protocol: 'anthropic', baseUrl: 'https://api.anthropic.com/v1' }],
      modelDiscovery: { strategy: 'anthropic', path: '/models', endpointProtocol: 'anthropic' },
      quota: { strategy: 'console', url: 'https://console.anthropic.com/settings/limits' },
      usagePolicyUrl: 'https://www.anthropic.com/legal/aup',
      region: 'global',
    },
  ],
  kimi: [
    kimiOffering({
      id: 'subscription-key',
      label: 'Token Plan',
      kind: 'token-plan',
      authModes: ['apiKey'],
      productLabel: 'Kimi Coding',
      runtimeProviderIds: ['kimi'],
      credentialPrefixHints: ['sk-kimi-'],
      baseUrl: KIMI_CODING_BASE_URL,
      anthropicBaseUrl: KIMI_ANTHROPIC_BASE_URL,
      quotaStrategy: 'subscription',
      quotaUrl: KIMI_SUBSCRIPTION_URL,
      consoleUrl: KIMI_SUBSCRIPTION_CONSOLE_URL,
      subscriptionUrl: KIMI_SUBSCRIPTION_URL,
      usagePolicyUrl: KIMI_USAGE_POLICY_URL,
      // The coding endpoint rejects developer messages, which the runtime has to
      // know before it sends them.
      supportsDeveloperMessages: false,
    }),
    kimiOffering({
      id: 'api-platform',
      label: 'API Platform',
      kind: 'api-platform',
      authModes: ['apiKey'],
      productLabel: 'Moonshot AI',
      runtimeProviderIds: ['kimi'],
      credentialPrefixHints: ['sk-'],
      baseUrl: MOONSHOT_BASE_URL,
      quotaStrategy: 'console',
      quotaUrl: MOONSHOT_ACCOUNT_URL,
      consoleUrl: MOONSHOT_CONSOLE_URL,
      subscriptionUrl: MOONSHOT_ACCOUNT_URL,
      usagePolicyUrl: MOONSHOT_USAGE_POLICY_URL,
    }),
  ],
  bailian: [
    {
      ...bailianOffering({ id: 'pay-as-you-go', label: 'Pay as You Go', kind: 'api-platform', runtimeProviderIds: ['bailian'], credentialPrefixHints: ['sk-'], region: 'cn', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', anthropicBaseUrl: 'https://dashscope.aliyuncs.com/apps/anthropic', quotaStrategy: 'console', consoleUrl: BAILIAN_CONSOLE_URL, usagePolicyUrl: BAILIAN_USAGE_POLICY_URL }),
      workloads: ['index'],
    },
    bailianOffering({ id: 'token-plan', label: 'Token Plan Personal', kind: 'token-plan', runtimeProviderIds: ['bailian-token-plan'], credentialPrefixHints: ['sk-'], region: 'cn-beijing', baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', anthropicBaseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic', quotaStrategy: 'subscription', consoleUrl: BAILIAN_CONSOLE_URL, usagePolicyUrl: BAILIAN_USAGE_POLICY_URL }),
    bailianOffering({ id: 'token-plan-team', label: 'Token Plan Team', kind: 'token-plan', runtimeProviderIds: ['bailian-token-plan'], credentialPrefixHints: ['sk-'], region: 'cn-beijing', baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', anthropicBaseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic', quotaStrategy: 'subscription', consoleUrl: BAILIAN_CONSOLE_URL, usagePolicyUrl: BAILIAN_USAGE_POLICY_URL }),
    bailianOffering({ id: 'coding-plan', label: 'Coding Plan Pro', kind: 'token-plan', runtimeProviderIds: ['bailian-coding-plan'], credentialPrefixHints: ['sk-sp-'], region: 'cn', baseUrl: 'https://coding.dashscope.aliyuncs.com/v1', anthropicBaseUrl: 'https://coding.dashscope.aliyuncs.com/apps/anthropic', quotaStrategy: 'subscription', consoleUrl: BAILIAN_CONSOLE_URL, usagePolicyUrl: BAILIAN_USAGE_POLICY_URL }),
  ],
  deepseek: [
    {
      id: 'api-platform',
      label: 'API Platform',
      kind: 'api-platform',
      lifecycle: 'active',
      authModes: ['apiKey'],
      productLabel: 'DeepSeek',
      runtimeProviderIds: ['deepseek'],
      credentialPrefixHints: ['sk-'],
      consoleUrl: 'https://platform.deepseek.com/api_keys',
      subscriptionUrl: 'https://platform.deepseek.com/usage',
      endpoints: [{ protocol: 'chatCompletions', baseUrl: 'https://api.deepseek.com/v1' }],
      modelDiscovery: { strategy: 'openaiCompatible', path: '/models', endpointProtocol: 'chatCompletions' },
      quota: { strategy: 'console', url: 'https://platform.deepseek.com/usage' },
      usagePolicyUrl: 'https://cdn.deepseek.com/policies/en-US/deepseek-open-platform-terms-of-use.html',
      region: 'global',
    },
  ],
  ollama: [
    {
      id: 'local',
      label: 'Local Ollama',
      kind: 'local',
      lifecycle: 'active',
      authModes: ['local'],
      productLabel: 'Ollama',
      runtimeProviderIds: ['ollama'],
      credentialPrefixHints: [],
      consoleUrl: 'https://ollama.com',
      subscriptionUrl: 'https://ollama.com',
      endpoints: [{ protocol: 'chatCompletions', baseUrl: 'http://localhost:11434/v1' }],
      modelDiscovery: { strategy: 'openaiCompatible', path: '/models', endpointProtocol: 'chatCompletions' },
      quota: { strategy: 'unsupported', url: 'https://ollama.com' },
      usagePolicyUrl: 'https://ollama.com',
      region: 'local',
    },
  ],
  zhipu: [
    {
      id: 'api-platform',
      label: 'API Platform',
      kind: 'api-platform',
      lifecycle: 'active',
      authModes: ['apiKey'],
      authorizationMethods: API_KEY_METHODS,
      productLabel: '智谱 AI',
      runtimeProviderIds: ['zhipu'],
      credentialPrefixHints: ['id.'],
      consoleUrl: ZHIPU_CONSOLE_URL,
      subscriptionUrl: 'https://open.bigmodel.cn/finance-center/expense-manage',
      endpoints: [{ protocol: 'chatCompletions', baseUrl: ZHIPU_API_BASE_URL, region: 'cn' }],
      modelDiscovery: { strategy: 'openaiCompatible', path: '/models', endpointProtocol: 'chatCompletions' },
      quota: { strategy: 'console', url: 'https://open.bigmodel.cn/finance-center/expense-manage' },
      usagePolicyUrl: ZHIPU_USAGE_POLICY_URL,
      region: 'cn',
    },
    {
      id: 'coding-plan',
      label: 'GLM Coding Plan',
      kind: 'token-plan',
      lifecycle: 'active',
      authModes: ['apiKey'],
      authorizationMethods: API_KEY_METHODS,
      productLabel: '智谱 AI',
      runtimeProviderIds: ['zhipu'],
      credentialPrefixHints: ['id.'],
      consoleUrl: ZHIPU_CONSOLE_URL,
      subscriptionUrl: 'https://bigmodel.cn/glm-coding',
      endpoints: [{ protocol: 'chatCompletions', baseUrl: ZHIPU_CODING_BASE_URL, region: 'cn' }],
      modelDiscovery: { strategy: 'openaiCompatible', path: '/models', endpointProtocol: 'chatCompletions' },
      quota: { strategy: 'subscription', url: 'https://bigmodel.cn/glm-coding' },
      usagePolicyUrl: ZHIPU_USAGE_POLICY_URL,
      region: 'cn',
    },
  ],
};

function kimiOffering(input: {
  id: string;
  label: string;
  kind: NonNullable<AiProviderOffering['kind']>;
  authModes: NonNullable<AiProviderOffering['authModes']>;
  productLabel: string;
  runtimeProviderIds: string[];
  credentialPrefixHints?: string[];
  baseUrl: string;
  anthropicBaseUrl?: string;
  quotaStrategy: string;
  quotaUrl: string;
  consoleUrl?: string;
  subscriptionUrl?: string;
  usagePolicyUrl: string;
  supportsDeveloperMessages?: boolean;
}): AiProviderOffering {
  return {
    id: input.id,
    label: input.label,
    kind: input.kind,
    lifecycle: 'active',
    authModes: input.authModes,
    authorizationMethods: API_KEY_METHODS,
    productLabel: input.productLabel,
    runtimeProviderIds: input.runtimeProviderIds,
    credentialPrefixHints: input.credentialPrefixHints,
    consoleUrl: input.consoleUrl,
    subscriptionUrl: input.subscriptionUrl,
    endpoints: offeringEndpoints(input.baseUrl, input.anthropicBaseUrl, 'cn', input.supportsDeveloperMessages),
    modelDiscovery: { strategy: 'openaiCompatible', path: '/models', endpointProtocol: 'chatCompletions' },
    quota: { strategy: input.quotaStrategy, url: input.quotaUrl },
    usagePolicyUrl: input.usagePolicyUrl,
    region: 'cn',
  };
}

function bailianOffering(input: {
  id: string;
  label: string;
  kind: NonNullable<AiProviderOffering['kind']>;
  runtimeProviderIds: string[];
  credentialPrefixHints: string[];
  region: string;
  baseUrl: string;
  anthropicBaseUrl?: string;
  quotaStrategy: string;
  consoleUrl: string;
  usagePolicyUrl: string;
}): AiProviderOffering {
  return {
    id: input.id,
    label: input.label,
    lifecycle: 'active',
    productLabel: 'Alibaba Bailian',
    kind: input.kind,
    authModes: ['apiKey'],
    authorizationMethods: API_KEY_METHODS,
    runtimeProviderIds: input.runtimeProviderIds,
    credentialPrefixHints: input.credentialPrefixHints,
    consoleUrl: input.consoleUrl,
    subscriptionUrl: input.consoleUrl,
    endpoints: offeringEndpoints(input.baseUrl, input.anthropicBaseUrl, input.region),
    modelDiscovery: { strategy: 'openaiCompatible', path: '/models', endpointProtocol: 'chatCompletions' },
    quota: { strategy: input.quotaStrategy, url: input.consoleUrl },
    usagePolicyUrl: input.usagePolicyUrl,
    region: input.region,
  };
}

function offeringEndpoints(
  chatCompletionsBaseUrl: string,
  anthropicBaseUrl: string | undefined,
  region: string,
  supportsDeveloperMessages?: boolean,
): NonNullable<AiProviderOffering['endpoints']> {
  return [
    {
      protocol: 'chatCompletions',
      baseUrl: chatCompletionsBaseUrl,
      region,
      ...(supportsDeveloperMessages === undefined ? {} : { supportsDeveloperMessages }),
    },
    ...(anthropicBaseUrl ? [{ protocol: 'anthropic', baseUrl: anthropicBaseUrl, region }] : []),
  ];
}

/**
 * Built-in offerings of one provider as the catalogue publishes them.
 *
 * There is deliberately no per-build or per-deployment variant: an offering's
 * entries and lifecycle are catalog content, and a caller cannot synthesize an
 * active subscription (or a device-code/import entry) by passing a flag. What a
 * deployment may actually start is the Gateway declaration's decision, not a
 * projection of this function.
 */
export function providerOfferings(provider: AiConnectionsProvider): AiProviderOffering[] {
  return builtinOfferings(provider).map((offering) => ({ ...offering }));
}

/**
 * Provider documents the AI Connection service is granted access to: the
 * provider container document plus one document per built-in offering, named
 * `<provider>-<offeringId>` by the Pod layout.
 *
 * This is the single program-side authority for that list. The Gateway's
 * service-access descriptor and this package's descriptor validator both read
 * it, so the granted surface and the validator cannot drift from the catalogue
 * or from each other. Adding an offering to the catalogue adds its document
 * here, which is exactly the program capability the service is allowed to
 * reach.
 */
export const AI_CONNECTIONS_PROVIDER_DOCUMENT_IDS: readonly string[] =
  AI_CONNECTIONS_PROVIDERS.flatMap((provider) => [
    provider,
    ...builtinOfferings(provider).map((offering) => `${provider}-${offering.id}`),
  ])

/**
 * Built-in offerings of one provider as the catalogue declares them. `custom`
 * keeps its placeholder offerings in their own table because its endpoints are
 * intentionally invalid; every other provider declares its own list above.
 * This mirrors the Gateway's `ProviderRegistry.offeringsForProduct`.
 */
function builtinOfferings(provider: AiConnectionsProvider): readonly AiProviderOffering[] {
  if (provider === 'custom') return CUSTOM_DEFAULT_OFFERINGS
  return PROVIDER_OFFERINGS[provider] ?? DEFAULT_PROVIDER_OFFERINGS
}

export function customCompatibilityValue(value: unknown, offeringId?: string): 'openai' | 'anthropic' {
  if (value === 'anthropic' || offeringId === 'anthropic-compatible') return 'anthropic';
  return 'openai';
}

export function defaultOfferingFor(provider: AiConnectionsProvider, authMode: AiProviderCredentialSummary['authMode']): string {
  if (provider === 'openai' && (authMode === 'local' || authMode === 'oauth' || authMode === 'deviceCode')) {
    return 'official-subscription';
  }
  if (provider === 'kimi' && (authMode === 'oauth' || authMode === 'deviceCode')) {
    return 'subscription-key';
  }
  if (provider === 'bailian') return 'pay-as-you-go';
  if (provider === 'ollama') return 'local';
  if (provider === 'custom') return 'openai-compatible';
  return 'api-platform';
}

export function offeringBaseUrl(provider: AiConnectionsProvider, offeringId?: string): string | undefined {
  const offering = providerOfferings(provider).find((candidate) =>
    candidate.id === (offeringId ?? defaultOfferingFor(provider, 'apiKey')));
  if (!offering) return undefined;
  const discoveryProtocol = offering.modelDiscovery?.endpointProtocol;
  return offering.endpoints?.find((endpoint) => endpoint.protocol === discoveryProtocol)?.baseUrl
    ?? offering.endpoints?.[0]?.baseUrl;
}

/**
 * The offering id a credential records.
 *
 * An offering id is catalog content, so this stores the catalog's own id
 * (`token-plan`, `coding-plan`, `pay-as-you-go`, …) lower-cased. The bootstrap
 * naming turned two Bailian ids into document-name variants; those are folded
 * back so the attribute never carries a storage-layout artefact.
 *
 * It lives in the capability package rather than in the Pod adapter that first
 * needed it: the adapter, the collection runtime and the read emulation in tests
 * all have to agree on this column, and a second copy would drift on the first
 * catalog change (AGENTS.md: 目录内容跟能力走, 不得保留第二份副本).
 */
export function storedOfferingIdFor(
  provider: AiConnectionsProvider,
  offeringId: string,
): string {
  const normalized = offeringId.trim().toLowerCase();
  if (provider === 'bailian') {
    if (normalized === 'token-plan-personal') return 'token-plan';
    if (normalized === 'coding-plan-pro') return 'coding-plan';
  }
  return normalized;
}

/**
 * The offering-derived part of a credential row's `metadata`.
 *
 * MIGRATION WINDOW: the offering is written both as the credential's
 * `udfs:offeringId` attribute and inside the `metadata` JSON.
 * `@undefineds.co/models` releases before the one that declares `offeringId`
 * persist neither (drizzle-solid drops values whose key is not a declared
 * column), so a bundle built against such a release would lose it. Drop the
 * `metadata` copy once every consumer is built against the declaring release and
 * no reader needs the fallback in `credentialOfferingIdFromRow`.
 *
 * Shared for the same reason as {@link storedOfferingIdFor}: a credential's row
 * has exactly one shape, and the collection would read its own confirmation as a
 * change if the writer and the projection disagreed on it.
 */
export function credentialOfferingMetadata(input: {
  offeringId: string;
  baseUrl?: string;
  priority?: number;
  enabled?: boolean;
  health?: string;
}): Record<string, unknown> {
  return {
    offeringId: input.offeringId,
    priority: input.priority ?? 100,
    enabled: input.enabled ?? true,
    health: input.health ?? 'unknown',
    ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
  };
}

/** Offering transitions are opt-in catalog content, never inferred from endpoint URLs. */
export function canChangeCredentialOffering(provider: AiConnectionsProvider, from: string, to: string): boolean {
  const target = builtinOfferings(provider).find((offering) => offering.id === to);
  return Boolean(target?.authModes?.includes('apiKey') && (from === to || target.credentialMigrationFrom?.includes(from)));
}

/**
 * Endpoint a declared transition is allowed to keep.
 *
 * A migration preserves the stored secret, so it may only happen where the stored
 * credential already addresses exactly the target offering's own authority and path.
 * A row pointing at some other gateway would otherwise send an existing key to a
 * different host (or a narrower path) while merely being relabelled.
 */
export function credentialMigrationEndpoint(
  provider: AiConnectionsProvider,
  from: string,
  to: string,
): string | undefined {
  if (!canChangeCredentialOffering(provider, from, to)) return undefined;
  const target = builtinOfferings(provider).find((offering) => offering.id === to);
  if (!target) return undefined;
  const protocol = target.modelDiscovery?.endpointProtocol;
  return target.endpoints?.find((endpoint) => endpoint.protocol === protocol)?.baseUrl
    ?? target.endpoints?.[0]?.baseUrl;
}

/**
 * Whether a stored endpoint is the declared target's own canonical endpoint.
 *
 * Comparison is on the effective HTTP authority plus path with a single trailing
 * slash trimmed, so `/v1` and `/v1/` are the same endpoint but a different host,
 * port, scheme, query or deeper path is not.
 */
export function isCredentialMigrationEndpoint(
  endpoint: string | undefined,
  expected: string | undefined,
): boolean {
  const left = normalizeEndpointForComparison(endpoint);
  const right = normalizeEndpointForComparison(expected);
  return left !== undefined && left === right;
}

function normalizeEndpointForComparison(value: string | undefined): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return undefined;
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password || url.search || url.hash) {
    return undefined;
  }
  const path = url.pathname.replace(/\/+$/u, '');
  return `${url.origin}${path}`.toLowerCase();
}
