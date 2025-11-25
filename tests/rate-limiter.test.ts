import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { openDatabase } from '../src/db.ts';
import { RateLimitError } from '../src/errors.ts';
import { TokenBucketRateLimiter } from '../src/services/rate-limiter.ts';
import { TenantService } from '../src/services/tenant-service.ts';

describe('TokenBucketRateLimiter', () => {
  it('enforces burst capacity and refills smoothly over time', () => {
    const db = openDatabase(':memory:');
    const tenants = new TenantService(db);
    const limiter = new TokenBucketRateLimiter(db);

    const tenant = tenants.create({
      name: 'BurstCo',
      plan: 'free',
      ratePerMinute: 60, // 1 token per second
      burstCapacity: 3,
      monthlyQuota: 1000,
    });

    const t0 = 10_000_000;
    assert.equal(limiter.consume(tenant, 1, t0).remaining, 2);
    assert.equal(limiter.consume(tenant, 1, t0).remaining, 1);
    assert.equal(limiter.consume(tenant, 1, t0).remaining, 0);

    assert.throws(() => limiter.consume(tenant, 1, t0), (err: unknown) => {
      assert.ok(err instanceof RateLimitError);
      assert.equal(err.headers?.['x-ratelimit-remaining'], '0');
      assert.equal(err.headers?.['retry-after'], '1');
      return true;
    });

    // After 2 seconds, 2 tokens have refilled
    const afterRefill = limiter.consume(tenant, 1, t0 + 2000);
    assert.equal(afterRefill.allowed, true);
    assert.equal(afterRefill.remaining, 1);
    db.close();
  });
});
