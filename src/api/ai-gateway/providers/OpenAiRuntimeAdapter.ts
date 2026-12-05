import {
  BaseProviderRuntimeAdapter,
  type ProviderRuntimeAdapterOptions,
  type ProviderRuntimeExecuteInput,
} from './ProviderRuntimeAdapter';
import { PiOpenAiResponsesRuntimeAdapter } from './PiOpenAiResponsesRuntimeAdapter';
import type { ProviderDescriptor } from './ProviderRegistry';
import type { GatewayEvent } from '../types';

const OPENAI_BASE_URL = 'https://api.openai.com/v1';

export interface OpenAiRuntimeAdapterOptions extends ProviderRuntimeAdapterOptions {
  provider?: ProviderDescriptor;
}

/** The common OpenAI entry. Routing decides admission and binds any host-owned plan policy before dispatch. */
export class OpenAiRuntimeAdapter extends BaseProviderRuntimeAdapter {
  public readonly provider = 'openai';
  private readonly responsesAdapter: PiOpenAiResponsesRuntimeAdapter;

  public constructor(options: OpenAiRuntimeAdapterOptions = {}) {
    super(options);
    this.responsesAdapter = new PiOpenAiResponsesRuntimeAdapter({
      ...options,
      defaultBaseUrl: options.provider?.defaultBaseUrl ?? OPENAI_BASE_URL,
      safeBaseUrls: options.provider?.safeBaseUrls ?? [OPENAI_BASE_URL],
    });
  }

  public execute(input: ProviderRuntimeExecuteInput): AsyncIterable<GatewayEvent> {
    return this.responsesAdapter.execute(input);
  }
}
