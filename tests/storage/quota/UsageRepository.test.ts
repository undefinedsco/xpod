import { describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { executeQuery, getIdentityDatabase } from '../../../src/identity/drizzle/db';
import { UsageRepository } from '../../../src/storage/quota/UsageRepository';

describe('UsageRepository', () => {
  it('stores account and pod metrics as scoped rows in identity_usage', async () => {
    const db = getIdentityDatabase(`sqlite::memory:usage-repository-${Date.now()}`);
    const repo = new UsageRepository(db);

    await repo.incrementUsage('acc-1', 'pod-1', 10, 3, 7);
    await repo.setPodStorageLimit('pod-1', 'acc-1', 1024);
    await repo.setAccountBandwidthLimit('acc-1', 2048);

    const result = await executeQuery<{
      scope_type: string;
      scope_id: string;
      account_id: string;
      storage_bytes: number;
      ingress_bytes: number;
      egress_bytes: number;
      storage_limit_bytes: number | null;
      bandwidth_limit_bps: number | null;
    }>(db, sql`
      SELECT scope_type, scope_id, account_id, storage_bytes, ingress_bytes, egress_bytes, storage_limit_bytes, bandwidth_limit_bps
      FROM identity_usage
      ORDER BY scope_type, scope_id
    `);

    expect(result.rows).toEqual([
      {
        scope_type: 'account',
        scope_id: 'acc-1',
        account_id: 'acc-1',
        storage_bytes: 10,
        ingress_bytes: 3,
        egress_bytes: 7,
        storage_limit_bytes: null,
        bandwidth_limit_bps: 2048,
      },
      {
        scope_type: 'pod',
        scope_id: 'pod-1',
        account_id: 'acc-1',
        storage_bytes: 10,
        ingress_bytes: 3,
        egress_bytes: 7,
        storage_limit_bytes: 1024,
        bandwidth_limit_bps: null,
      },
    ]);

    expect(await repo.getAccountUsage('acc-1')).toMatchObject({
      accountId: 'acc-1',
      storageBytes: 10,
      ingressBytes: 3,
      egressBytes: 7,
      bandwidthLimitBps: 2048,
    });
    expect(await repo.getPodUsage('pod-1')).toMatchObject({
      podId: 'pod-1',
      accountId: 'acc-1',
      storageBytes: 10,
      ingressBytes: 3,
      egressBytes: 7,
      storageLimitBytes: 1024,
    });
  });

  it('tracks API key token usage without losing account and pod totals', async () => {
    const db = getIdentityDatabase(`sqlite::memory:usage-repository-api-key-${Date.now()}`);
    const repo = new UsageRepository(db);

    await repo.incrementTokenUsage('acc-1', 'pod-1', 5);
    await repo.incrementApiKeyTokenUsage('acc-1', 'pod-1', 'gak_1', 10);
    await repo.incrementApiKeyTokenUsage('acc-1', 'pod-1', 'gak_1', 7);
    await repo.incrementApiKeyTokenUsage('acc-1', 'pod-1', 'client-2', 3);

    const result = await executeQuery<{
      scope_type: string;
      scope_id: string;
      account_id: string;
      tokens_used: number;
    }>(db, sql`
      SELECT scope_type, scope_id, account_id, tokens_used
      FROM identity_usage
      ORDER BY scope_type, scope_id
    `);

    expect(result.rows).toEqual([
      {
        scope_type: 'account',
        scope_id: 'acc-1',
        account_id: 'acc-1',
        tokens_used: 25,
      },
      {
        scope_type: 'api-key',
        scope_id: 'client-2',
        account_id: 'acc-1',
        tokens_used: 3,
      },
      {
        scope_type: 'api-key',
        scope_id: 'gak_1',
        account_id: 'acc-1',
        tokens_used: 17,
      },
      {
        scope_type: 'pod',
        scope_id: 'pod-1',
        account_id: 'acc-1',
        tokens_used: 25,
      },
    ]);
    expect(await repo.getAccountUsage('acc-1')).toMatchObject({ tokensUsed: 25 });
    expect(await repo.getPodUsage('pod-1')).toMatchObject({ tokensUsed: 25 });
    expect(await repo.listApiKeyUsagesByAccount('acc-1')).toEqual([
      expect.objectContaining({
        keyId: 'client-2',
        accountId: 'acc-1',
        totalTokens: 3,
        lastUsedAt: expect.any(Date),
      }),
      expect.objectContaining({
        keyId: 'gak_1',
        accountId: 'acc-1',
        totalTokens: 17,
        lastUsedAt: expect.any(Date),
      }),
    ]);
  });

  it('accumulates compute seconds per account and Pod and stores the cloudExecution override', async () => {
    const db = getIdentityDatabase(`sqlite::memory:usage-repository-compute-${Date.now()}`);
    const repo = new UsageRepository(db);

    await repo.incrementComputeUsage('acc-1', 'pod-1', 3);
    await repo.incrementComputeUsage('acc-1', 'pod-2', 4);
    expect((await repo.getAccountUsage('acc-1'))?.computeSeconds).toBe(7);
    expect((await repo.getPodUsage('pod-1'))?.computeSeconds).toBe(3);
    expect((await repo.getPodUsage('pod-2'))?.computeSeconds).toBe(4);

    expect((await repo.getAccountUsage('acc-1'))?.cloudExecution).toBeNull();
    await repo.setAccountCloudExecution('acc-1', true);
    expect((await repo.getAccountUsage('acc-1'))?.cloudExecution).toBe(true);
    await repo.setAccountCloudExecution('acc-1', false);
    expect((await repo.getAccountUsage('acc-1'))?.cloudExecution).toBe(false);
    await repo.setAccountCloudExecution('acc-1', null);
    expect((await repo.getAccountUsage('acc-1'))?.cloudExecution).toBeNull();
    expect((await repo.getAccountUsage('acc-1'))?.computeSeconds).toBe(7);
  });
});
