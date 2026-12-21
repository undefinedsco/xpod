import { getLoggerFor } from 'global-logger-factory';
import { getIdentityDatabase } from '../identity/drizzle/db';
import { AccountRepository } from '../identity/drizzle/AccountRepository';
import { UsageRepository } from '../storage/quota/UsageRepository';
import type { AccountCapabilities, QuotaService, AccountQuota } from './QuotaService';
import type { EntitlementProvider } from './EntitlementProvider';
import { createEntitlementProviderFromEnv } from './EntitlementProvider';

/**
 * 环境变量默认值
 */
function envNumber(key: string): number | null {
  const val = process.env[key];
  if (val === undefined || val === '') {
    return null;
  }
  const num = Number(val);
  return Number.isFinite(num) && num >= 0 ? num : null;
}

interface DrizzleQuotaServiceOptions {
  identityDbUrl: string;
  entitlementProvider?: EntitlementProvider;
}

/**
 * 统一 QuotaService 实现；同时结构化地满足 `AccountCapabilityService`
 * （不显式 `implements`，以免 Components.js 把它当作组件接口解析）。
 *
 * 查询优先级：本地自定义配额 > 远端 entitlement > 环境变量默认值 > 不限制 (null)
 */
export class DrizzleQuotaService implements QuotaService {
  private readonly logger = getLoggerFor(this);
  private readonly accountRepo: AccountRepository;
  private readonly usageRepo: UsageRepository;
  private readonly entitlementProvider: EntitlementProvider;

  public constructor(options: DrizzleQuotaServiceOptions) {
    const db = getIdentityDatabase(options.identityDbUrl);
    this.accountRepo = new AccountRepository(db);
    this.usageRepo = new UsageRepository(db);
    this.entitlementProvider = options.entitlementProvider ?? createEntitlementProviderFromEnv();
  }

  public async getAccountQuota(accountId: string): Promise<AccountQuota> {
    const usage = await this.usageRepo.getAccountUsage(accountId);
    const entitlement = this.needsRemoteEntitlement(usage)
      ? await this.entitlementProvider.getAccountEntitlement(accountId)
      : undefined;

    return {
      storageLimitBytes: this.resolve(usage?.storageLimitBytes, entitlement?.quota.storageLimitBytes, 'XPOD_DEFAULT_STORAGE_LIMIT_BYTES'),
      bandwidthLimitBps: this.resolve(usage?.bandwidthLimitBps, entitlement?.quota.bandwidthLimitBps, 'XPOD_DEFAULT_BANDWIDTH_LIMIT_BPS'),
      computeLimitSeconds: this.resolve(usage?.computeLimitSeconds, entitlement?.quota.computeLimitSeconds, 'XPOD_DEFAULT_COMPUTE_LIMIT_SECONDS'),
      tokenLimitMonthly: this.resolve(usage?.tokenLimitMonthly, entitlement?.quota.tokenLimitMonthly, 'XPOD_DEFAULT_TOKEN_LIMIT_MONTHLY'),
    };
  }

  /**
   * Local override > remote entitlement > not granted. There is deliberately no
   * environment default: hosted execution is only for explicitly listed accounts.
   */
  public async getAccountCapabilities(accountId: string): Promise<AccountCapabilities> {
    const usage = await this.usageRepo.getAccountUsage(accountId);
    if (typeof usage?.cloudExecution === 'boolean') {
      return { cloudExecution: usage.cloudExecution };
    }
    const entitlement = await this.entitlementProvider.getAccountEntitlement(accountId);
    return { cloudExecution: entitlement?.capabilities?.cloudExecution === true };
  }

  public async setAccountCapabilities(accountId: string, capabilities: { cloudExecution?: boolean | null }): Promise<void> {
    if (capabilities.cloudExecution !== undefined) {
      await this.usageRepo.setAccountCloudExecution(accountId, capabilities.cloudExecution);
    }
  }

  public async setAccountQuota(accountId: string, quota: Partial<AccountQuota>): Promise<void> {
    if (quota.storageLimitBytes !== undefined) {
      await this.usageRepo.setAccountStorageLimit(accountId, quota.storageLimitBytes);
    }
    if (quota.bandwidthLimitBps !== undefined) {
      await this.usageRepo.setAccountBandwidthLimit(accountId, quota.bandwidthLimitBps);
    }
    if (quota.computeLimitSeconds !== undefined) {
      await this.usageRepo.setAccountComputeLimit(accountId, quota.computeLimitSeconds);
    }
    if (quota.tokenLimitMonthly !== undefined) {
      await this.usageRepo.setAccountTokenLimit(accountId, quota.tokenLimitMonthly);
    }
  }

  public async getPodQuota(podId: string): Promise<AccountQuota> {
    const usage = await this.usageRepo.getPodUsage(podId);
    return {
      storageLimitBytes: this.resolve(usage?.storageLimitBytes, undefined, 'XPOD_DEFAULT_STORAGE_LIMIT_BYTES'),
      bandwidthLimitBps: this.resolve(usage?.bandwidthLimitBps, undefined, 'XPOD_DEFAULT_BANDWIDTH_LIMIT_BPS'),
      computeLimitSeconds: this.resolve(usage?.computeLimitSeconds, undefined, 'XPOD_DEFAULT_COMPUTE_LIMIT_SECONDS'),
      tokenLimitMonthly: this.resolve(usage?.tokenLimitMonthly, undefined, 'XPOD_DEFAULT_TOKEN_LIMIT_MONTHLY'),
    };
  }

  public async setPodQuota(podId: string, quota: Partial<AccountQuota>): Promise<void> {
    // Try to get pod info from CSS
    const podInfo = await this.accountRepo.getPodInfo(podId);

    // If pod doesn't exist in CSS, try to get accountId from usage table
    let accountId = podInfo?.accountId;
    if (!accountId) {
      const usage = await this.usageRepo.getPodUsage(podId);
      accountId = usage?.accountId;
    }

    if (!accountId) {
      throw new Error(`Pod ${podId} not found or has no associated account`);
    }

    if (quota.storageLimitBytes !== undefined) {
      await this.usageRepo.setPodStorageLimit(podId, accountId, quota.storageLimitBytes);
    }
    if (quota.bandwidthLimitBps !== undefined) {
      await this.usageRepo.setPodBandwidthLimit(podId, accountId, quota.bandwidthLimitBps);
    }
    if (quota.computeLimitSeconds !== undefined) {
      await this.usageRepo.setPodComputeLimit(podId, accountId, quota.computeLimitSeconds);
    }
    if (quota.tokenLimitMonthly !== undefined) {
      await this.usageRepo.setPodTokenLimit(podId, accountId, quota.tokenLimitMonthly);
    }
  }

  public async clearAccountQuota(accountId: string): Promise<void> {
    await this.setAccountQuota(accountId, {
      storageLimitBytes: null,
      bandwidthLimitBps: null,
      computeLimitSeconds: null,
      tokenLimitMonthly: null,
    });
  }

  public async clearPodQuota(podId: string): Promise<void> {
    await this.setPodQuota(podId, {
      storageLimitBytes: null,
      bandwidthLimitBps: null,
      computeLimitSeconds: null,
      tokenLimitMonthly: null,
    });
  }

  /**
   * 解析配额值：本地自定义配额 > 远端 entitlement > 环境变量默认值 > null (不限制)
   */
  private resolve(dbValue: number | null | undefined, remoteValue: number | null | undefined, envKey: string): number | null {
    // DB 中有明确值（包括 0）
    if (typeof dbValue === 'number') {
      return dbValue;
    }
    if (remoteValue === null || typeof remoteValue === 'number') {
      return remoteValue;
    }
    // 回退到环境变量
    return envNumber(envKey);
  }

  private needsRemoteEntitlement(usage: {
    storageLimitBytes?: number | null;
    bandwidthLimitBps?: number | null;
    computeLimitSeconds?: number | null;
    tokenLimitMonthly?: number | null;
  } | undefined): boolean {
    return ![
      usage?.storageLimitBytes,
      usage?.bandwidthLimitBps,
      usage?.computeLimitSeconds,
      usage?.tokenLimitMonthly,
    ].every((value) => typeof value === 'number');
  }
}
