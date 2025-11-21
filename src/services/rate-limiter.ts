import type { DatabaseSync } from 'node:sqlite';
import { RateLimitError } from '../errors.ts';
import type { TenantRecord } from './tenant-service.ts';

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAfterSec: number;
  headers: Record<string, string>;
}

export class TokenBucketRateLimiter {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  consume(tenant: TenantRecord, cost: number = 1, nowMs: number = Date.now()): RateLimitDecision {
    const capacity = tenant.burstCapacity;
    const refillRatePerMs = tenant.ratePerMinute / 60_000;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const bucket = this.db
        .prepare(`SELECT tokens, last_refill_ms FROM rate_buckets WHERE tenant_id = ?`)
        .get(tenant.id) as { tokens: number; last_refill_ms: number } | undefined;

      const currentTokens = bucket
        ? Math.min(capacity, bucket.tokens + Math.max(0, nowMs - bucket.last_refill_ms) * refillRatePerMs)
        : capacity;

      if (currentTokens < cost) {
        const deficit = cost - currentTokens;
        const waitMs = Math.ceil(deficit / refillRatePerMs);
        const retryAfterSec = Math.max(1, Math.ceil(waitMs / 1000));

        this.db
          .prepare(
            `INSERT INTO rate_buckets (tenant_id, tokens, last_refill_ms)
             VALUES (?, ?, ?)
             ON CONFLICT(tenant_id) DO UPDATE SET
               tokens = excluded.tokens,
               last_refill_ms = excluded.last_refill_ms`,
          )
          .run(tenant.id, currentTokens, nowMs);
        this.db.exec('COMMIT');

        const headers = {
          'x-ratelimit-limit': String(capacity),
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset': String(retryAfterSec),
          'retry-after': String(retryAfterSec),
        };
        throw new RateLimitError(`Rate limit exceeded for tenant "${tenant.id}"`, headers);
      }

      const nextTokens = currentTokens - cost;
      const timeToFullSec = Math.ceil((capacity - nextTokens) / refillRatePerMs / 1000);

      this.db
        .prepare(
          `INSERT INTO rate_buckets (tenant_id, tokens, last_refill_ms)
           VALUES (?, ?, ?)
           ON CONFLICT(tenant_id) DO UPDATE SET
             tokens = excluded.tokens,
             last_refill_ms = excluded.last_refill_ms`,
        )
        .run(tenant.id, nextTokens, nowMs);
      this.db.exec('COMMIT');

      const remaining = Math.floor(nextTokens);
      return {
        allowed: true,
        limit: capacity,
        remaining,
        resetAfterSec: Math.max(0, timeToFullSec),
        headers: {
          'x-ratelimit-limit': String(capacity),
          'x-ratelimit-remaining': String(remaining),
          'x-ratelimit-reset': String(Math.max(0, timeToFullSec)),
        },
      };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // already committed or rolled back
      }
      throw err;
    }
  }
}
