import type { WorkloadLeaseStore } from './WorkloadAdmission';

export interface WorkloadRedisClient {
  eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown>;
}

// Both keys share a Redis Cluster hash slot. Redis time prevents skew between
// worker and API replica clocks from moving an interactive reservation.
const leaseScript = `
local foreground, index = KEYS[1], KEYS[2]
local purpose, token, op, ttl = ARGV[1], ARGV[2], ARGV[3], tonumber(ARGV[4])
local now = redis.call('TIME')
local timestamp = tonumber(now[1]) * 1000 + math.floor(tonumber(now[2]) / 1000)
redis.call('ZREMRANGEBYSCORE', foreground, '-inf', timestamp)

if purpose == 'interactive' then
  if op == 'release' then
    redis.call('ZREM', foreground, token)
    return 'ready'
  end
  if op == 'renew' and not redis.call('ZSCORE', foreground, token) then return 'denied' end
  redis.call('ZADD', foreground, timestamp + ttl, token)
  redis.call('PEXPIRE', foreground, ttl)
  if redis.call('EXISTS', index) == 1 then return 'waiting' end
  return 'ready'
end

if op == 'enter' then
  if redis.call('ZCARD', foreground) > 0 then return 'denied' end
  if redis.call('SET', index, token, 'PX', ttl, 'NX') then return 'ready' end
  return 'denied'
end
if redis.call('GET', index) ~= token then return 'denied' end
if op == 'release' then
  redis.call('DEL', index)
else
  redis.call('PEXPIRE', index, ttl)
  if redis.call('ZCARD', foreground) > 0 then return 'denied' end
end
return 'ready'
`;

export class RedisWorkloadLeaseStore implements WorkloadLeaseStore {
  public constructor(private readonly client: WorkloadRedisClient, private readonly namespace: string) {}

  public async change(...[key, purpose, token, operation, ttlMs]: Parameters<WorkloadLeaseStore['change']>) {
    const prefix = `${this.namespace}ai-gateway:workload:{${key}}`;
    let timeout: NodeJS.Timeout | undefined;
    try {
      const reply = this.client.eval(leaseScript, 2, `${prefix}:interactive`, `${prefix}:index`, purpose, token, operation, ttlMs);
      const result = await Promise.race([
        reply,
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error('Workload lease request timed out')), 1500);
          timeout.unref();
        }),
      ]);
      if (result === 'ready' || result === 'waiting' || result === 'denied') return result;
      throw new Error('Unexpected workload lease reply');
    } finally {
      clearTimeout(timeout);
    }
  }
}
