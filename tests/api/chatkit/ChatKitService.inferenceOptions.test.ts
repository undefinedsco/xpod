import { describe, expect, it } from 'vitest';
import {
  applyInferenceOptionsToRuntimeConfig,
  normalizeChatKitThinkingLevel,
} from '../../../src/api/chatkit/service';
import type { AgentRuntimeConfig } from '../../../src/api/runs/AgentRuntimeTypes';

describe('ChatKitService inference_options forwarding', () => {
  const baseConfig: AgentRuntimeConfig = {
    workspace: 'file:///tmp/demo',
    runner: { protocol: 'pi', type: 'pi' },
    agentConfig: {
      id: 'secretary',
      model: 'linx-lite',
    } as AgentRuntimeConfig['agentConfig'],
  };

  it('normalizes reasoning_effort values into Pi thinkingLevel', () => {
    expect(normalizeChatKitThinkingLevel('none')).toBe('off');
    expect(normalizeChatKitThinkingLevel('off')).toBe('off');
    expect(normalizeChatKitThinkingLevel('minimal')).toBe('minimal');
    expect(normalizeChatKitThinkingLevel('low')).toBe('low');
    expect(normalizeChatKitThinkingLevel('medium')).toBe('medium');
    expect(normalizeChatKitThinkingLevel('high')).toBe('high');
    expect(normalizeChatKitThinkingLevel('xhigh')).toBe('xhigh');
    expect(normalizeChatKitThinkingLevel('auto')).toBeUndefined();
    expect(normalizeChatKitThinkingLevel(undefined)).toBeUndefined();
  });

  it('merges requested model and reasoning_effort into runtimeConfig.agentConfig', () => {
    const updated = applyInferenceOptionsToRuntimeConfig(baseConfig, {
      model: 'linx',
      reasoning_effort: 'high',
    });
    expect((updated.agentConfig as any).model).toBe('linx');
    expect((updated.agentConfig as any).thinkingLevel).toBe('high');
    expect((updated.agentConfig as any).id).toBe('secretary');
  });

  it('maps reasoning_effort=none to thinkingLevel=off without clobbering existing fields', () => {
    const updated = applyInferenceOptionsToRuntimeConfig(baseConfig, {
      reasoning_effort: 'none',
    });
    expect((updated.agentConfig as any).model).toBe('linx-lite');
    expect((updated.agentConfig as any).thinkingLevel).toBe('off');
  });

  it('returns the original runtimeConfig when no valid inference options are provided', () => {
    expect(applyInferenceOptionsToRuntimeConfig(baseConfig, {})).toBe(baseConfig);
    expect(applyInferenceOptionsToRuntimeConfig(baseConfig, undefined)).toBe(baseConfig);
  });
});
