import { GatewayProtocolError } from '../errors';
import type { GatewayEvent } from '../types';
import {
  BaseProviderRuntimeAdapter,
  type ProviderRuntimeAdapterOptions,
  type ProviderRuntimeExecuteInput,
} from './ProviderRuntimeAdapter';
import { createDefaultProviderRegistry, type ProviderOfferingDescriptor } from './ProviderRegistry';
import { PiCompatibleChatRuntimeAdapter } from './PiCompatibleChatRuntimeAdapter';
import { PiAnthropicMessagesRuntimeAdapter } from './PiAnthropicMessagesRuntimeAdapter';

const BAILIAN_STANDARD_BASE_URL = offeringBaseUrl('pay-as-you-go', 'chatCompletions');
const BAILIAN_CODING_PLAN_BASE_URL = offeringBaseUrl('coding-plan', 'anthropic');
const BAILIAN_TOKEN_PLAN_BASE_URL = offeringBaseUrl('token-plan', 'chatCompletions');
const DEFAULT_ENDPOINT_REGION = 'cn';
const BAILIAN_REGIONAL_HOSTS: ReadonlyMap<string, string> = new Map([
  [DEFAULT_ENDPOINT_REGION, 'dashscope.aliyuncs.com'],
  ['cn-beijing', 'dashscope.aliyuncs.com'],
  ['intl', 'dashscope-intl.aliyuncs.com'],
]);
const WORKSPACE_ID_PATTERN = /^ws_[A-Za-z0-9_]{3,64}$/u;
const CODING_PLAN_KEY_PATTERN = /^sk-sp-[A-Za-z0-9_-]+$/u;

export class BailianRuntimeAdapter extends BaseProviderRuntimeAdapter {
  public readonly provider = 'bailian';
  private readonly chat: PiCompatibleChatRuntimeAdapter;
  private readonly messages: PiAnthropicMessagesRuntimeAdapter;

  public constructor(options: ProviderRuntimeAdapterOptions = {}) {
    super(options);
    this.chat = new PiCompatibleChatRuntimeAdapter({
      transport: this.transport,
      maxOutputTokensDefault: this.maxOutputTokensDefault,
      provider: this.provider,
      defaultBaseUrl: BAILIAN_STANDARD_BASE_URL,
      safeBaseUrls: [BAILIAN_STANDARD_BASE_URL],
      // Only executeChatCompletions supplies the endpoint after the outer
      // offering or workspace allowlist has approved it.
      allowCredentialBaseUrl: true,
      supportsImages: true,
      supportsDeveloperMessages: true,
      preserveCompatibleMessageFields: true,
      reasoningEffortMapper: () => undefined,
      chatBodyTransform: (body, { request }) => request.reasoning?.effort
        ? { ...body, reasoning_effort: request.reasoning.effort }
        : body,
    });
    // The Coding Plan endpoint speaks Anthropic Messages under `/apps/anthropic`,
    // so the migrated Messages runtime owns its encoding and parsing too.
    this.messages = new PiAnthropicMessagesRuntimeAdapter({
      transport: this.transport,
      maxOutputTokensDefault: this.maxOutputTokensDefault,
      provider: this.provider,
      defaultBaseUrl: BAILIAN_CODING_PLAN_BASE_URL,
      safeBaseUrls: [BAILIAN_CODING_PLAN_BASE_URL],
      allowCredentialBaseUrl: true,
    });
  }

  public async *execute(input: ProviderRuntimeExecuteInput): AsyncIterable<GatewayEvent> {
    const keyType = input.credential?.keyType ?? 'dashscope';
    if (keyType === 'codingPlan') {
      yield* this.executeCodingPlan(input);
      return;
    }
    if (keyType === 'tokenPlan') {
      yield* this.executeTokenPlan(input);
      return;
    }
    if (keyType !== 'dashscope' && keyType !== 'apiKey') {
      throw new GatewayProtocolError('Unsupported Bailian credential key type', {
        code: 'invalid_request',
        status: 400,
        details: { provider: this.provider, keyType },
      });
    }
    if (input.apiKey.startsWith('sk-sp-')) {
      throw new GatewayProtocolError('Bailian Coding Plan keys must use the Coding Plan endpoint', {
        code: 'invalid_request',
        status: 400,
        details: { provider: this.provider, keyType: 'codingPlan' },
      });
    }
    yield* this.executeChatCompletions(input, this.resolveStandardBaseUrl(input));
  }

  private async *executeTokenPlan(input: ProviderRuntimeExecuteInput): AsyncIterable<GatewayEvent> {
    const baseUrl = this.resolveBaseUrl({
      configuredBaseUrl: input.credential?.baseUrl,
      defaultBaseUrl: BAILIAN_TOKEN_PLAN_BASE_URL,
      safeBaseUrls: [BAILIAN_TOKEN_PLAN_BASE_URL],
    });
    yield* this.executeChatCompletions(input, baseUrl);
  }

  private async *executeCodingPlan(input: ProviderRuntimeExecuteInput): AsyncIterable<GatewayEvent> {
    if (!CODING_PLAN_KEY_PATTERN.test(input.apiKey)) {
      throw new GatewayProtocolError('Bailian Coding Plan credentials require an sk-sp key', {
        code: 'invalid_request',
        status: 400,
        details: {
          provider: this.provider,
          keyType: 'codingPlan',
        },
      });
    }
    if (!input.request.model.includes('coder')) {
      throw new GatewayProtocolError('Bailian Coding Plan credentials can only use Coding Plan models', {
        code: 'invalid_request',
        status: 400,
        details: {
          provider: this.provider,
          keyType: 'codingPlan',
          model: input.request.model,
        },
      });
    }
    yield* this.messages.execute({
      ...input,
      credential: {
        ...input.credential,
        // Bailian is a public provider host. A Local deployment's credential
        // flag must not widen its private-network policy.
        allowPrivateNetwork: false,
      },
    });
  }

  /**
   * The official pay-as-you-go and Token Plan Chat endpoints share one
   * OpenAI-compatible contract. pi-ai owns encoding and SSE parsing; this
   * adapter owns endpoint and credential policy.
   */
  private async *executeChatCompletions(
    input: ProviderRuntimeExecuteInput,
    baseUrl: string,
  ): AsyncIterable<GatewayEvent> {
    yield* this.chat.execute({
      ...input,
      credential: {
        ...input.credential,
        baseUrl,
        // Bailian endpoints are public provider hosts. A Local deployment may
        // set this credential flag globally; it must not widen Bailian's
        // private-network policy.
        allowPrivateNetwork: false,
      },
    });
  }

  private resolveStandardBaseUrl(input: ProviderRuntimeExecuteInput): string {
    const region = input.credential?.region;
    const workspaceId = input.credential?.workspaceId;
    if (workspaceId) {
      // A workspace route needs an allow-listed region. The catalog's `cn` label
      // is a valid China host, so `region: 'cn'` plus a workspaceId also works.
      const host = region ? BAILIAN_REGIONAL_HOSTS.get(region) : undefined;
      if (!host || !WORKSPACE_ID_PATTERN.test(workspaceId)) {
        throw new GatewayProtocolError('Invalid Bailian region or workspaceId', {
          code: 'invalid_request',
          status: 400,
          details: { provider: this.provider },
        });
      }
      return `https://${host}/api/v1/workspaces/${workspaceId}/compatible-mode/v1`;
    }
    if (region && region !== DEFAULT_ENDPOINT_REGION) {
      // A workspace-selecting label is meaningless without its workspace, and an
      // unknown label must never reach a derived host.
      throw new GatewayProtocolError(
        BAILIAN_REGIONAL_HOSTS.get(region)
          ? 'Bailian regional endpoints require both region and workspaceId'
          : 'Invalid Bailian region',
        {
          code: 'invalid_request',
          status: 400,
          details: { provider: this.provider },
        },
      );
    }

    // `cn` is the endpoint label the shared offering catalog publishes for
    // pay-as-you-go. Without a workspaceId it is descriptive only; the base URL
    // allowlist still decides the destination.
    return this.resolveBaseUrl({
      configuredBaseUrl: input.credential?.baseUrl,
      defaultBaseUrl: BAILIAN_STANDARD_BASE_URL,
      safeBaseUrls: [BAILIAN_STANDARD_BASE_URL],
    });
  }
}

function offeringBaseUrl(offeringId: string, protocol: 'anthropic' | 'chatCompletions'): string {
  const product = createDefaultProviderRegistry().requireProduct('bailian');
  const offering = product.offerings.find((item: ProviderOfferingDescriptor) => item.id === offeringId);
  const endpoint = offering?.endpoints.find((item) => item.protocol === protocol);
  if (!endpoint) {
    throw new Error(`Missing Bailian ${offeringId} ${protocol} endpoint`);
  }
  return endpoint.baseUrl;
}
