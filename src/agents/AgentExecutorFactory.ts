/**
 * Agent Executor Factory
 *
 * 从 Pod 读取凭证和 Provider 配置，创建对应的进程内 Agent 执行器。
 *
 * 支持的执行器类型：
 * - codebuddy: CodeBuddy Agent SDK
 *
 * Claude 没有进程内 SDK 执行器：它只能由经过审核的官方 Claude ACP 适配器执行
 * （src/api/runs/createReviewedAcpInstallation.ts）。`claude` 仍是 Pod .meta 与
 * Run runner 引用的已接受标识，但本工厂对它 fail closed，不会启动任何进程。
 *
 * 使用流程：
 * 1. 从 Pod 读取 Provider 配置
 * 2. 从 Pod 读取对应的 Credential
 * 3. 根据 runtimeKind 创建对应的执行器实例
 */

import { getLoggerFor } from 'global-logger-factory';
import { drizzle, eq, and } from '@undefineds.co/drizzle-solid';
import { selectAIConfigCredential } from '@undefineds.co/models';
import type {
  IAgentExecutor,
  ExecutorType,
  AiCredential,
  ProviderConfig,
  BaseExecutorOptions,
} from './types';
import { Provider } from '../ai/schema/provider';
import { Model } from '../ai/schema/model';
import { Credential } from '../credential/schema/tables';
import { ServiceType, CredentialStatus } from '../credential/schema/types';

// 执行器实现（仅 CodeBuddy 提供完整的进程内 Agent SDK）
import { CodeBuddyExecutor } from './CodeBuddyExecutor';

const schema = {
  provider: Provider,
  credential: Credential,
  model: Model,
};

/**
 * 本工厂能够实例化的执行器类型。
 *
 * 这不是产品接受的全部执行器标识：`claude` 仍被 Pod .meta 与 Run runner
 * 接受，但它只由经过审核的 ACP 适配器执行。
 */
export type SdkExecutorType = Extract<ExecutorType, 'codebuddy'>;

/**
 * 支持的执行器类型
 */
export const SUPPORTED_EXECUTOR_TYPES: readonly SdkExecutorType[] = ['codebuddy'];

/**
 * Agent Executor Factory
 *
 * 负责从 Pod 读取配置并创建执行器实例。
 */
export class AgentExecutorFactory {
  private readonly logger = getLoggerFor(this);

  private async resolveModelId(db: any, modelRef: string | null | undefined): Promise<string | undefined> {
    if (!modelRef) {
      return undefined;
    }

    const model = await db.findByIri(Model, modelRef);
    return model?.id ?? undefined;
  }

  /**
   * 检查执行器类型是否能由本工厂实例化
   */
  public isSupported(executorType: string): executorType is SdkExecutorType {
    return SUPPORTED_EXECUTOR_TYPES.includes(executorType as SdkExecutorType);
  }

  /**
   * 从 Pod 创建执行器
   *
   * @param podBaseUrl Pod 根 URL
   * @param providerId 供应商 ID
   * @param runtimeKind 运行时类型；无进程内 SDK 实现的类型返回 null
   * @param authenticatedFetch 带认证的 fetch 函数
   * @param webId 用户 WebID（可选）
   * @returns 执行器实例，如果未找到配置则返回 null
   */
  public async create(
    podBaseUrl: string,
    providerId: string,
    runtimeKind: ExecutorType,
    authenticatedFetch: typeof fetch,
    webId?: string,
  ): Promise<IAgentExecutor | null> {
    try {
      const session = {
        info: { isLoggedIn: true, webId },
        fetch: authenticatedFetch,
      };
      const db: any = drizzle(session, { schema });

      // 1. 读取供应商配置
      const provider = await db.findById(Provider, providerId);

      if (!provider) {
        this.logger.debug(`Provider not found: ${providerId}`);
        return null;
      }

      if (provider.enabled !== 'true') {
        this.logger.debug(`Provider is disabled: ${providerId}`);
        return null;
      }

      // Claude 等类型没有进程内 SDK 执行器，保持 fail closed，不回退到直接启动。
      if (!this.isSupported(runtimeKind)) {
        this.logger.debug(`No in-process SDK executor for runtime kind: ${runtimeKind}`);
        return null;
      }

      const credentials = await db.query.credential.findMany({
        where: and(
          eq(Credential.service, ServiceType.AI),
          eq(Credential.status, CredentialStatus.ACTIVE),
        ),
      });
      const providers = await db.query.provider.findMany();
      const selection = selectAIConfigCredential(providerId, credentials, providers);

      if (!selection) {
        this.logger.debug(`No active credential found for provider: ${providerId}`);
        return null;
      }

      // 3. 构建凭证对象
      const aiCredential: AiCredential = {
        providerId: selection.providerId,
        apiKey: selection.apiKey,
        baseUrl: selection.baseUrl,
        proxyUrl: selection.proxyUrl,
        projectId: (selection.credential as any).projectId ?? undefined,
        organizationId: (selection.credential as any).organizationId ?? undefined,
      };

      // 4. 构建供应商配置
      const defaultModel = await this.resolveModelId(db, provider.defaultModel ?? provider.hasModel);
      const providerConfig: ProviderConfig = {
        id: provider.id,
        displayName: provider.displayName ?? provider.id,
        executorType: runtimeKind,
        baseUrl: provider.baseUrl ?? undefined,
        defaultModel,
        enabled: provider.enabled === 'true',
      };

      // 5. 创建执行器
      return this.createExecutor(runtimeKind, {
        providerId,
        credential: aiCredential,
        providerConfig,
      });
    } catch (error) {
      this.logger.error(`Failed to create executor for provider ${providerId}:`, error);
      return null;
    }
  }

  /**
   * 列出所有可用的供应商
   */
  public async listProviders(
    podBaseUrl: string,
    authenticatedFetch: typeof fetch,
    runtimeKind: ExecutorType,
    webId?: string,
  ): Promise<ProviderConfig[]> {
    try {
      const session = {
        info: { isLoggedIn: true, webId },
        fetch: authenticatedFetch,
      };
      const db: any = drizzle(session, { schema });

      const providers = await db.query.provider.findMany();

      return Promise.all(providers.map(async (p: typeof providers[number]) => ({
        id: p.id,
        displayName: p.displayName ?? p.id,
        executorType: runtimeKind,
        baseUrl: p.baseUrl ?? undefined,
        defaultModel: await this.resolveModelId(db, p.defaultModel ?? p.hasModel),
        enabled: p.enabled === 'true',
      })));
    } catch (error) {
      this.logger.error('Failed to list providers:', error);
      return [];
    }
  }

  /**
   * 列出所有启用的供应商
   */
  public async listEnabledProviders(
    podBaseUrl: string,
    authenticatedFetch: typeof fetch,
    runtimeKind: ExecutorType,
    webId?: string,
  ): Promise<ProviderConfig[]> {
    const providers = await this.listProviders(podBaseUrl, authenticatedFetch, runtimeKind, webId);
    return providers.filter((p) => p.enabled);
  }

  /**
   * 列出所有支持的供应商（runtimeKind 受支持且已启用）
   */
  public async listSupportedProviders(
    podBaseUrl: string,
    authenticatedFetch: typeof fetch,
    runtimeKind: ExecutorType,
    webId?: string,
  ): Promise<ProviderConfig[]> {
    if (!this.isSupported(runtimeKind)) {
      return [];
    }

    return this.listEnabledProviders(podBaseUrl, authenticatedFetch, runtimeKind, webId);
  }

  /**
   * 根据 executorType 创建执行器
   */
  public createExecutor(executorType: SdkExecutorType, options: BaseExecutorOptions): IAgentExecutor {
    switch (executorType) {
      case 'codebuddy':
        return new CodeBuddyExecutor(options);

      default:
        throw new Error(
          `Unsupported executor type: ${String(executorType)}. ` +
          `Only 'codebuddy' has an in-process Agent SDK executor; Claude runs only through the reviewed ACP adapter.`
        );
    }
  }
}

/**
 * 默认工厂实例
 */
export const agentExecutorFactory = new AgentExecutorFactory();
