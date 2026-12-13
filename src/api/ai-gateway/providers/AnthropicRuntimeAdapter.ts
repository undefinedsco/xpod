import type { GatewayEvent } from '../types';
import type { ProviderRuntimeAdapterOptions, ProviderRuntimeExecuteInput } from './ProviderRuntimeAdapter';
import {
  PiAnthropicMessagesRuntimeAdapter,
  type PiAnthropicMessagesRuntimeAdapterOptions,
} from './PiAnthropicMessagesRuntimeAdapter';
import type { ProviderHttpTransport } from '../../service/provider-http-transport';

const ANTHROPIC_BASE_URL = 'https://api.anthropic.com/v1';

export interface AnthropicRuntimeAdapterOptions extends ProviderRuntimeAdapterOptions {
  provider?: string;
  defaultBaseUrl?: string;
  safeBaseUrls?: string[];
  allowCredentialBaseUrl?: boolean;
  transport?: ProviderHttpTransport;
}

/**
 * Anthropic Messages API-key runtime. The pi-ai Messages provider owns the
 * SDK request and the SSE state machine; this class remains the provider-facing
 * name so the runtime registry and the custom-protocol probe keep one adapter.
 */
export class AnthropicRuntimeAdapter extends PiAnthropicMessagesRuntimeAdapter {
  public constructor(options: AnthropicRuntimeAdapterOptions = {}) {
    const resolved: PiAnthropicMessagesRuntimeAdapterOptions = {
      ...options,
      provider: options.provider ?? 'anthropic',
      defaultBaseUrl: options.defaultBaseUrl ?? ANTHROPIC_BASE_URL,
      safeBaseUrls: options.safeBaseUrls ?? [ANTHROPIC_BASE_URL],
      allowCredentialBaseUrl: options.allowCredentialBaseUrl ?? false,
    };
    super(resolved);
  }

  public override async *execute(input: ProviderRuntimeExecuteInput): AsyncIterable<GatewayEvent> {
    yield* super.execute(input);
  }
}
