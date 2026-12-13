import { GatewayProtocolError } from '../errors';
import { ProviderHttpTransport } from '../../service/provider-http-transport';
import { AnthropicRuntimeAdapter } from './AnthropicRuntimeAdapter';
import { BailianRuntimeAdapter } from './BailianRuntimeAdapter';
import { DeepSeekRuntimeAdapter } from './DeepSeekRuntimeAdapter';
import { KimiRuntimeAdapter } from './KimiRuntimeAdapter';
import { OpenAiRuntimeAdapter } from './OpenAiRuntimeAdapter';
import { CustomRuntimeAdapter } from './CustomRuntimeAdapter';
import { PiCompatibleChatRuntimeAdapter } from './PiCompatibleChatRuntimeAdapter';
import {
  createDefaultProviderRegistry,
  normalizeProviderId,
  type ProviderDescriptor,
  type ProviderRegistry,
} from './ProviderRegistry';
import type { ProviderRuntimeAdapter } from './ProviderRuntimeAdapter';

export interface ProviderRuntimeRegistryOptions {
  registry?: ProviderRegistry;
  /** Server-installed adapters for declared providers with a special upstream protocol. */
  additionalAdapters?: readonly ProviderRuntimeAdapter[];
  transport?: ProviderHttpTransport;
  /** Operator endpoints use their own transport trust policy. */
  deploymentTransport?: ProviderHttpTransport;
  /**
   * Whether a credential may supply its own base URL. Only a Local deployment
   * may; Cloud resolves every provider against the catalog endpoint.
   */
  allowCredentialBaseUrl?: boolean;
}

export class ProviderRuntimeRegistry {
  private readonly adapters = new Map<string, ProviderRuntimeAdapter>();

  public constructor(options: ProviderRuntimeRegistryOptions = {}) {
    const registry = options.registry ?? createDefaultProviderRegistry();
    const transport = options.transport ?? new ProviderHttpTransport();
    // Discovery replaces registry descriptors after these singleton adapters are created.
    const resolveModel = (provider: string, model: string) => registry.requireProvider(provider)
      .models.find((candidate) => candidate.id === model);
    const compatibleRuntime = (descriptor: ProviderDescriptor, supportsImages = descriptor.capabilities.imageInput) =>
      new PiCompatibleChatRuntimeAdapter({
        transport: descriptor.deploymentManaged ? options.deploymentTransport ?? transport : transport,
        resolveModel,
        provider: descriptor.id,
        descriptor,
        defaultBaseUrl: descriptor.defaultBaseUrl,
        safeBaseUrls: descriptor.safeBaseUrls,
        supportsImages,
        supportsDeveloperMessages: true,
        preserveCompatibleMessageFields: true,
        reasoningEffortMapper: () => undefined,
      });
    this.adapters.set('openai', new OpenAiRuntimeAdapter({
      transport,
      provider: registry.requireProvider('openai'),
    }));
    this.adapters.set('anthropic', new AnthropicRuntimeAdapter({ transport }));
    this.adapters.set('kimi', new KimiRuntimeAdapter({
      transport,
      resolveModel,
      provider: registry.requireProvider('kimi'),
    }));
    this.adapters.set('bailian', new BailianRuntimeAdapter({ transport }));
    this.adapters.set('deepseek', new DeepSeekRuntimeAdapter({
      transport,
      resolveModel,
      provider: registry.requireProvider('deepseek'),
    }));
    this.adapters.set('zhipu', compatibleRuntime(registry.requireProvider('zhipu')));
    this.adapters.set('ollama', compatibleRuntime(registry.requireProvider('ollama'), false));
    const custom = registry.requireProvider('custom');
    this.adapters.set('custom', new CustomRuntimeAdapter({
      transport,
      descriptor: custom,
      allowCredentialBaseUrl: options.allowCredentialBaseUrl,
    }));
    for (const descriptor of registry.listProviders()) {
      if (descriptor.runtimeProtocol !== 'openai-compatible') continue;
      this.adapters.set(descriptor.id, compatibleRuntime(descriptor));
    }
    for (const adapter of options.additionalAdapters ?? []) {
      const provider = normalizeProviderId(adapter.provider);
      if (!registry.getProvider(provider)) {
        throw new Error(`Missing provider descriptor for runtime adapter: ${provider}`);
      }
      if (this.adapters.has(provider)) {
        throw new Error(`Duplicate provider runtime adapter: ${provider}`);
      }
      this.adapters.set(provider, adapter);
    }
  }

  public get(provider: string): ProviderRuntimeAdapter {
    const adapter = this.adapters.get(normalizeProviderId(provider));
    if (!adapter) {
      throw new GatewayProtocolError('Unknown provider runtime adapter', {
        code: 'invalid_request',
        status: 400,
        details: { provider },
      });
    }
    return adapter;
  }

  public list(): ProviderRuntimeAdapter[] {
    return Array.from(this.adapters.values());
  }
}
