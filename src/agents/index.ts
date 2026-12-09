/**
 * Agents 模块导出
 *
 * 统一的 AI Agent 执行框架。
 *
 * 支持的 AI 供应商（有完整 Agent SDK）：
 * - CodeBuddy: @tencent-ai/agent-sdk
 *
 * Claude 不再提供内置 SDK 执行器；Claude 只能经由经过审核的官方 Claude ACP
 * 适配器接入（见 src/api/runs/createReviewedAcpInstallation.ts）。
 *
 * 所有执行器都实现 IAgentExecutor 接口，通过 AgentExecutorFactory 从 Pod 读取凭证创建。
 */

// 类型定义
export type {
  ExecutorType,
  AuthType,
  AiCredential,
  ProviderConfig,
  AuthInfo,
  ExecutorConfig,
  ExecuteResult,
  ExecuteMessage,
  ChatMessage,
  IAgentExecutor,
  BaseExecutorOptions,
  CodeBuddyConfig,
  CodeBuddyOptions,
} from './types';

// 执行器工厂
export { AgentExecutorFactory, agentExecutorFactory, SUPPORTED_EXECUTOR_TYPES } from './AgentExecutorFactory';

// 执行器实现（仅支持有完整 Agent SDK 的供应商）
export { CodeBuddyExecutor, CodeBuddyAuthError, createCodeBuddyExecutor } from './CodeBuddyExecutor';

// 抽象基类
export { BaseAgentExecutor } from './BaseAgentExecutor';

// Schema
export { Provider, ProviderRelations, RuntimeKind } from './schema/tables';

// Agent Config (per-agent AGENTS.md + .meta)
export { parseAgentInstructions, extractMarkdownBody, AgentMetaSchema, resolveAgentConfig } from './config';
export type {
  AgentMcpServerDef,
  AgentMetaRecord,
  ResolvedAgentConfig,
} from './config';
