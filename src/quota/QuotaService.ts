/**
 * 统一配额模型
 *
 * 支持四种资源：存储、带宽、计算、Token
 */

export interface AccountQuota {
  storageLimitBytes: number | null;
  bandwidthLimitBps: number | null;
  computeLimitSeconds: number | null;
  tokenLimitMonthly: number | null;
}

/**
 * Declarative capability bits an account may hold. Absent means not granted:
 * capabilities are opt-in, there is no environment-wide default.
 */
export interface AccountCapabilities {
  /** May run work on the deployment's hosted (cloud) execution device. */
  cloudExecution: boolean;
}

/**
 * Same precedence as quota: local override > remote entitlement > not granted.
 */
export interface AccountCapabilityService {
  getAccountCapabilities(accountId: string): Promise<AccountCapabilities>;
  /** `null` clears the local override so the remote entitlement decides again. */
  setAccountCapabilities(accountId: string, capabilities: { cloudExecution?: boolean | null }): Promise<void>;
}

export interface QuotaService {
  getAccountQuota(accountId: string): Promise<AccountQuota>;
  setAccountQuota(accountId: string, quota: Partial<AccountQuota>): Promise<void>;
  getPodQuota(podId: string): Promise<AccountQuota>;
  setPodQuota(podId: string, quota: Partial<AccountQuota>): Promise<void>;
  clearAccountQuota(accountId: string): Promise<void>;
  clearPodQuota(podId: string): Promise<void>;
}
