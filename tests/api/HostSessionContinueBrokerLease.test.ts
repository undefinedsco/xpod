import { describe, expect, it } from 'vitest';
import { HostSessionContinueBroker } from '../../src/api/service/HostSessionContinueBroker';

describe('HostSessionContinueBroker running lease (queue-until-idle)', () => {
  it('keeps a claimed job alive beyond the queued TTL, while unclaimed jobs still expire', async () => {
    const broker = new HostSessionContinueBroker({ jobTtlMs: 40, runningJobTtlMs: 10_000 });
    try {
      const base = { ownerWebId: 'https://pod.example/a#me', podUrl: 'https://pod.example/a/', targetDeviceId: 'dev', activeWithinSeconds: 30 };
      const request = { harnessId: 'claude-code', nativeSessionId: 'x', prompt: 'p', mode: 'resume' } as never;
      const claimedJob = broker.enqueueJob({ ...base, request });
      const claim = await broker.waitForNextJob({ deviceId: 'dev', ownerWebId: base.ownerWebId, waitMs: 200 });
      expect(claim?.jobId).toBe(claimedJob.jobId);
      const unclaimed = broker.enqueueJob({ ...base, targetDeviceId: 'other', request });

      await new Promise((r) => setTimeout(r, 120));
      expect(broker.getJobStatus(claimedJob.jobId, base.ownerWebId)?.status).toBe('running');
      expect(['expired', undefined]).toContain(broker.getJobStatus(unclaimed.jobId, base.ownerWebId)?.status);
    } finally {
      broker.close();
    }
  });
});
