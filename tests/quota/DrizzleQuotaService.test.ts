import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccountEntitlement, EntitlementProvider } from '../../src/quota/EntitlementProvider';
import { DrizzleQuotaService } from '../../src/quota/DrizzleQuotaService';

const usageRepoInstances: Array<{
  getAccountUsage: ReturnType<typeof vi.fn>;
  getPodUsage: ReturnType<typeof vi.fn>;
  setAccountStorageLimit: ReturnType<typeof vi.fn>;
  setAccountBandwidthLimit: ReturnType<typeof vi.fn>;
  setAccountComputeLimit: ReturnType<typeof vi.fn>;
  setAccountTokenLimit: ReturnType<typeof vi.fn>;
  setPodStorageLimit: ReturnType<typeof vi.fn>;
  setPodBandwidthLimit: ReturnType<typeof vi.fn>;
  setPodComputeLimit: ReturnType<typeof vi.fn>;
  setPodTokenLimit: ReturnType<typeof vi.fn>;
  setAccountCloudExecution: ReturnType<typeof vi.fn>;
}> = [];

const accountRepoInstances: Array<{
  getPodInfo: ReturnType<typeof vi.fn>;
}> = [];

vi.mock('../../src/identity/drizzle/db', () => ({
  getIdentityDatabase: vi.fn(() => ({})),
}));

vi.mock('../../src/storage/quota/UsageRepository', () => ({
  UsageRepository: vi.fn().mockImplementation(() => {
    const instance = {
      getAccountUsage: vi.fn(),
      getPodUsage: vi.fn(),
      setAccountStorageLimit: vi.fn(),
      setAccountBandwidthLimit: vi.fn(),
      setAccountComputeLimit: vi.fn(),
      setAccountTokenLimit: vi.fn(),
      setPodStorageLimit: vi.fn(),
      setPodBandwidthLimit: vi.fn(),
      setPodComputeLimit: vi.fn(),
      setPodTokenLimit: vi.fn(),
      setAccountCloudExecution: vi.fn(),
    };
    usageRepoInstances.push(instance);
    return instance;
  }),
}));

vi.mock('../../src/identity/drizzle/AccountRepository', () => ({
  AccountRepository: vi.fn().mockImplementation(() => {
    const instance = {
      getPodInfo: vi.fn(),
    };
    accountRepoInstances.push(instance);
    return instance;
  }),
}));

function last<T>(list: T[]): T {
  if (list.length === 0) {
    throw new Error('依赖未初始化');
  }
  return list[list.length - 1];
}

function createEntitlementProvider(): EntitlementProvider & {
  getAccountEntitlement: ReturnType<typeof vi.fn<[accountId: string], Promise<AccountEntitlement | undefined>>>;
} {
  return {
    getAccountEntitlement: vi.fn(async (_accountId: string): Promise<AccountEntitlement | undefined> => undefined),
  };
}

describe('DrizzleQuotaService', () => {
  beforeEach(() => {
    usageRepoInstances.splice(0, usageRepoInstances.length);
    accountRepoInstances.splice(0, accountRepoInstances.length);
    delete process.env.XPOD_DEFAULT_STORAGE_LIMIT_BYTES;
    delete process.env.XPOD_DEFAULT_BANDWIDTH_LIMIT_BPS;
    delete process.env.XPOD_DEFAULT_COMPUTE_LIMIT_SECONDS;
    delete process.env.XPOD_DEFAULT_TOKEN_LIMIT_MONTHLY;
  });

  it('账户未配置本地配额时回退到 entitlement', async () => {
    process.env.XPOD_DEFAULT_STORAGE_LIMIT_BYTES = '100';
    const entitlementProvider = createEntitlementProvider();
    const service = new DrizzleQuotaService({
      identityDbUrl: 'postgres://localhost/test',
      entitlementProvider,
    });
    const usageRepo = last(usageRepoInstances);

    usageRepo.getAccountUsage.mockResolvedValueOnce(undefined);
    entitlementProvider.getAccountEntitlement.mockResolvedValueOnce({
      accountId: 'acc-1',
      quota: {
        storageLimitBytes: 2048,
        bandwidthLimitBps: 4096,
      },
    });

    const quota = await service.getAccountQuota('acc-1');
    expect(quota.storageLimitBytes).toBe(2048);
    expect(quota.bandwidthLimitBps).toBe(4096);
    expect(quota.computeLimitSeconds).toBeNull();
    expect(quota.tokenLimitMonthly).toBeNull();
  });

  it('本地账户配额覆盖 entitlement，同步保留缺失字段的远端值', async () => {
    const entitlementProvider = createEntitlementProvider();
    const service = new DrizzleQuotaService({
      identityDbUrl: 'postgres://localhost/test',
      entitlementProvider,
    });
    const usageRepo = last(usageRepoInstances);

    usageRepo.getAccountUsage.mockResolvedValueOnce({
      accountId: 'acc-2',
      storageBytes: 0,
      ingressBytes: 0,
      egressBytes: 0,
      storageLimitBytes: 512,
      bandwidthLimitBps: null,
      computeSeconds: 0,
      tokensUsed: 0,
      computeLimitSeconds: 60,
      tokenLimitMonthly: null,
    });
    entitlementProvider.getAccountEntitlement.mockResolvedValueOnce({
      accountId: 'acc-2',
      quota: {
        storageLimitBytes: 2048,
        bandwidthLimitBps: 8192,
        computeLimitSeconds: 600,
        tokenLimitMonthly: 99_999,
      },
    });

    const quota = await service.getAccountQuota('acc-2');
    expect(quota).toEqual({
      storageLimitBytes: 512,
      bandwidthLimitBps: 8192,
      computeLimitSeconds: 60,
      tokenLimitMonthly: 99_999,
    });
  });

  it('本地四类配额都已设置时不再拉远端 entitlement', async () => {
    const entitlementProvider = createEntitlementProvider();
    const service = new DrizzleQuotaService({
      identityDbUrl: 'postgres://localhost/test',
      entitlementProvider,
    });
    const usageRepo = last(usageRepoInstances);

    usageRepo.getAccountUsage.mockResolvedValueOnce({
      accountId: 'acc-3',
      storageBytes: 0,
      ingressBytes: 0,
      egressBytes: 0,
      storageLimitBytes: 1,
      bandwidthLimitBps: 2,
      computeSeconds: 0,
      tokensUsed: 0,
      computeLimitSeconds: 3,
      tokenLimitMonthly: 4,
    });

    const quota = await service.getAccountQuota('acc-3');
    expect(quota).toEqual({
      storageLimitBytes: 1,
      bandwidthLimitBps: 2,
      computeLimitSeconds: 3,
      tokenLimitMonthly: 4,
    });
    expect(entitlementProvider.getAccountEntitlement).not.toHaveBeenCalled();
  });

  it('设置 Pod 配额时使用 Pod 所属 accountId', async () => {
    const entitlementProvider = createEntitlementProvider();
    const service = new DrizzleQuotaService({
      identityDbUrl: 'postgres://localhost/test',
      entitlementProvider,
    });
    const accountRepo = last(accountRepoInstances);
    const usageRepo = last(usageRepoInstances);

    accountRepo.getPodInfo.mockResolvedValueOnce({
      accountId: 'acc-1',
      baseUrl: 'https://node-1.example/alice/',
    });

    await service.setPodQuota('pod-1', {
      storageLimitBytes: 2048,
      bandwidthLimitBps: 4096,
    });

    expect(usageRepo.setPodStorageLimit).toHaveBeenCalledWith('pod-1', 'acc-1', 2048);
    expect(usageRepo.setPodBandwidthLimit).toHaveBeenCalledWith('pod-1', 'acc-1', 4096);
  });

  it('无法确定 Pod 所属 accountId 时拒绝写入占位 usage owner', async () => {
    const entitlementProvider = createEntitlementProvider();
    const service = new DrizzleQuotaService({
      identityDbUrl: 'postgres://localhost/test',
      entitlementProvider,
    });
    const accountRepo = last(accountRepoInstances);
    const usageRepo = last(usageRepoInstances);

    accountRepo.getPodInfo.mockResolvedValueOnce(undefined);
    usageRepo.getPodUsage.mockResolvedValueOnce(undefined);

    await expect(service.setPodQuota('pod-missing', {
      storageLimitBytes: 2048,
    })).rejects.toThrow('Pod pod-missing not found or has no associated account');
    expect(usageRepo.setPodStorageLimit).not.toHaveBeenCalled();
  });

  it('cloudExecution: 本地覆盖 > entitlement > 默认不开放，且没有环境变量默认值', async () => {
    process.env.XPOD_DEFAULT_COMPUTE_LIMIT_SECONDS = '100';
    const entitlementProvider = createEntitlementProvider();
    const service = new DrizzleQuotaService({ identityDbUrl: 'postgres://localhost/test', entitlementProvider });
    const usageRepo = last(usageRepoInstances);

    usageRepo.getAccountUsage.mockResolvedValueOnce(undefined);
    await expect(service.getAccountCapabilities('acc-1')).resolves.toEqual({ cloudExecution: false });

    usageRepo.getAccountUsage.mockResolvedValueOnce({ cloudExecution: null });
    entitlementProvider.getAccountEntitlement.mockResolvedValueOnce({ accountId: 'acc-1', quota: {}, capabilities: { cloudExecution: true } });
    await expect(service.getAccountCapabilities('acc-1')).resolves.toEqual({ cloudExecution: true });

    usageRepo.getAccountUsage.mockResolvedValueOnce({ cloudExecution: false });
    entitlementProvider.getAccountEntitlement.mockResolvedValueOnce({ accountId: 'acc-1', quota: {}, capabilities: { cloudExecution: true } });
    await expect(service.getAccountCapabilities('acc-1')).resolves.toEqual({ cloudExecution: false });

    usageRepo.getAccountUsage.mockResolvedValueOnce({ cloudExecution: true });
    await expect(service.getAccountCapabilities('acc-1')).resolves.toEqual({ cloudExecution: true });
  });
});
