/**
 * Agent Executors 单元测试
 *
 * 测试进程内 SDK 执行器与工厂的基本结构、接口实现和继承关系。
 * - CodeBuddyExecutor (使用 @tencent-ai/agent-sdk)
 *
 * Claude 不再有进程内 SDK 执行器：它只由经过审核的官方 Claude ACP 适配器执行，
 * 因此这里只断言工厂对它 fail closed、不会创建任何执行器。
 *
 * 注意：OpenAI 和 Gemini 没有完整的 Agent SDK，已移除支持。
 */

import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';

// Mock CodeBuddy Agent SDK
vi.mock('@tencent-ai/agent-sdk', () => ({
  query: vi.fn().mockImplementation(({ prompt }: { prompt: string }) => {
    const generator = (async function* () {
      yield {
        type: 'system',
        subtype: 'init',
        tools: ['Read', 'Write', 'Bash'],
        model: 'claude-sonnet-4-20250514',
        apiKeySource: 'env',
      };
      yield {
        type: 'assistant',
        message: {
          content: [{ type: 'text', text: `CodeBuddy response to: ${prompt}` }],
          usage: { input_tokens: 100, output_tokens: 50 },
        },
      };
      yield {
        type: 'result',
        subtype: 'success',
        result: `CodeBuddy completed: ${prompt}`,
        usage: { input_tokens: 100, output_tokens: 50 },
        duration_ms: 1000,
      };
    })();

    // 添加 accountInfo 方法
    (generator as any).accountInfo = vi.fn().mockResolvedValue({
      email: 'test@example.com',
      organization: 'Test Org',
      apiKeySource: 'env',
    });

    return generator;
  }),
}));

import type { ExecutorConfig, BaseExecutorOptions, AiCredential } from '../../src/agents/types';

// 动态导入以确保 mock 生效
let CodeBuddyExecutor: any, createCodeBuddyExecutor: any;
let BaseAgentExecutor: any;
let AgentExecutorFactory: any, SUPPORTED_EXECUTOR_TYPES: any;
let agentsIndex: any;

beforeAll(async () => {
  ({ CodeBuddyExecutor, createCodeBuddyExecutor } = await import('../../src/agents/CodeBuddyExecutor'));
  ({ BaseAgentExecutor } = await import('../../src/agents/BaseAgentExecutor'));
  ({ AgentExecutorFactory, SUPPORTED_EXECUTOR_TYPES } = await import('../../src/agents/AgentExecutorFactory'));
  agentsIndex = await import('../../src/agents/index');
});

describe('Supported Executor Types', () => {
  it('should only instantiate codebuddy in the SDK factory', () => {
    expect(SUPPORTED_EXECUTOR_TYPES).toEqual(['codebuddy']);
  });

  it('should not export a direct Claude SDK executor', () => {
    expect(agentsIndex.ClaudeExecutor).toBeUndefined();
    expect(agentsIndex.createClaudeExecutor).toBeUndefined();
    expect(agentsIndex.ClaudeAuthenticationError).toBeUndefined();
  });
});

describe('Executor Inheritance', () => {
  it('CodeBuddyExecutor should extend BaseAgentExecutor', () => {
    const executor = new CodeBuddyExecutor();
    expect(executor).toBeInstanceOf(BaseAgentExecutor);
  });
});

describe('Executor Optional Constructor', () => {
  it('CodeBuddyExecutor should support no-arg constructor', () => {
    const executor = new CodeBuddyExecutor();
    expect(executor.executorType).toBe('codebuddy');
    expect(executor.providerId).toBe('default');
  });
});

describe('Executor With Options Constructor', () => {
  const credential: AiCredential = {
    providerId: 'test-provider',
    apiKey: 'test-api-key',
  };

  const options: BaseExecutorOptions = {
    providerId: 'custom-provider',
    credential,
  };

  it('CodeBuddyExecutor should accept options', () => {
    const executor = new CodeBuddyExecutor(options);
    expect(executor.providerId).toBe('custom-provider');
  });
});

describe('Create Functions with Optional Args', () => {
  it('createCodeBuddyExecutor should work without args', () => {
    const executor = createCodeBuddyExecutor();
    expect(executor).toBeInstanceOf(CodeBuddyExecutor);
  });
});

describe('CodeBuddyExecutor', () => {
  let executor: InstanceType<typeof CodeBuddyExecutor>;

  const testConfig: ExecutorConfig = {
    name: 'test-codebuddy',
    systemPrompt: 'You are a test agent.',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    executor = new CodeBuddyExecutor();
  });

  it('should have correct executorType', () => {
    expect(executor.executorType).toBe('codebuddy');
  });

  it('should return correct auth type', () => {
    expect(executor.getAuthType()).toBe('oidc'); // 没有 apiKey 时默认 oidc
  });

  it('should return api-key auth type when credential has apiKey', () => {
    const executorWithKey = new CodeBuddyExecutor({
      providerId: 'test',
      credential: { providerId: 'test', apiKey: 'test-key' },
    });
    expect(executorWithKey.getAuthType()).toBe('api-key');
  });

  it('should execute and yield messages', async () => {
    const messages: any[] = [];
    for await (const msg of executor.execute(testConfig, 'Hello')) {
      messages.push(msg);
    }

    expect(messages.length).toBeGreaterThan(0);
    const doneMsg = messages.find((m) => m.type === 'done');
    expect(doneMsg).toBeDefined();
    expect(doneMsg.result.success).toBe(true);
  });

  it('should executeAndWait and return result', async () => {
    const result = await executor.executeAndWait(testConfig, 'Test message');
    expect(result.success).toBe(true);
  });

  it('should check authentication', async () => {
    const authInfo = await executor.checkAuthentication();
    expect(authInfo.authenticated).toBe(true);
    expect(authInfo.executorType).toBe('codebuddy');
  });
});

describe('AgentExecutorFactory', () => {
  let factory: InstanceType<typeof AgentExecutorFactory>;

  beforeEach(() => {
    factory = new AgentExecutorFactory();
  });

  it('should check if executor type is supported', () => {
    expect(factory.isSupported('codebuddy')).toBe(true);
    // Claude is an accepted product executor id, but only the reviewed ACP
    // adapter executes it; the SDK factory must not claim it.
    expect(factory.isSupported('claude')).toBe(false);
    expect(factory.isSupported('openai')).toBe(false);
    expect(factory.isSupported('gemini')).toBe(false);
    expect(factory.isSupported('unknown')).toBe(false);
  });

  it('should create CodeBuddyExecutor', () => {
    const executor = factory.createExecutor('codebuddy', {
      providerId: 'cb',
      credential: { providerId: 'cb', apiKey: 'key' },
    });
    expect(executor.executorType).toBe('codebuddy');
  });

  it('should refuse to create a Claude executor', () => {
    expect(() => {
      factory.createExecutor('claude' as any, {
        providerId: 'xpod',
        credential: { providerId: 'anthropic', apiKey: 'key' },
      });
    }).toThrow('Unsupported executor type');
  });

  it('should throw for unsupported executor type (openai)', () => {
    expect(() => {
      factory.createExecutor('openai' as any, {
        providerId: 'openai',
        credential: { providerId: 'openai', apiKey: 'key' },
      });
    }).toThrow('Unsupported executor type');
  });

  it('should throw for unsupported executor type (gemini)', () => {
    expect(() => {
      factory.createExecutor('gemini' as any, {
        providerId: 'gemini',
        credential: { providerId: 'gemini', apiKey: 'key' },
      });
    }).toThrow('Unsupported executor type');
  });

  it('should throw for unknown executor type', () => {
    expect(() => {
      factory.createExecutor('unknown' as any, {
        providerId: 'test',
        credential: { providerId: 'test', apiKey: 'key' },
      });
    }).toThrow('Unsupported executor type');
  });
});

describe('Usage Statistics', () => {
  const testConfig: ExecutorConfig = {
    name: 'test',
    systemPrompt: 'Test',
  };

  it('CodeBuddyExecutor should return usage stats', async () => {
    const executor = new CodeBuddyExecutor();
    const result = await executor.executeAndWait(testConfig, 'Test');

    expect(result.usage).toBeDefined();
    expect(result.usage?.promptTokens).toBe(100);
    expect(result.usage?.completionTokens).toBe(50);
    expect(result.usage?.durationMs).toBeGreaterThan(0);
  });
});
