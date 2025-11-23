import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { GatewayConfig } from '../config.ts';
import { QuotaExceededError } from '../errors.ts';
import type { Logger } from '../logger.ts';
import type { TenantRecord, TenantService } from './tenant-service.ts';

export interface UsageEventInput {
  tenantId: string;
  apiKeyId: string;
  method: string;
  path: string;
  statusCode: number;
  latencyMs: number;
  billableUnits?: number;
  recordedAt?: number;
}

export interface TenantUsageSummary {
  tenantId: string;
  plan: string;
  periodMonth: string;
  monthlyQuota: number;
  usedUnits: number;
  remainingUnits: number;
  utilizationPercent: number;
  projectedOverageUnits: number;
  avgLatencyMs: number;
  byEndpoint: Array<{ method: string; path: string; requests: number; units: number }>;
}

export function getPeriodMonth(timestampMs: number = Date.now()): string {
  return new Date(timestampMs).toISOString().slice(0, 7);
}

export class MeteringService {
  private readonly db: DatabaseSync;
  private readonly config: GatewayConfig;
  private readonly logger: Logger;
  private readonly tenants: TenantService;
  private readonly pendingBuffer: Array<Required<UsageEventInput> & { id: string; periodMonth: string }> = [];
  private timer: NodeJS.Timeout | null = null;

  constructor(
    db: DatabaseSync,
    config: GatewayConfig,
    logger: Logger,
    tenants: TenantService,
  ) {
    this.db = db;
    this.config = config;
    this.logger = logger;
    this.tenants = tenants;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      try {
        this.flush();
      } catch (err) {
        this.logger.error('Metering flush failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }, this.config.meteringFlushIntervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.flush();
  }

  assertWithinMonthlyQuota(tenant: TenantRecord, nowMs: number = Date.now()): void {
    const periodMonth = getPeriodMonth(nowMs);
    const used = this.getUsedUnits(tenant.id, periodMonth);
    if (used >= tenant.monthlyQuota) {
      throw new QuotaExceededError(
        `Monthly quota of ${tenant.monthlyQuota} units exceeded for period ${periodMonth}`,
      );
    }
  }

  record(input: UsageEventInput): void {
    const recordedAt = input.recordedAt ?? Date.now();
    const billableUnits = input.billableUnits ?? 1;
    this.pendingBuffer.push({
      id: `usg_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
      tenantId: input.tenantId,
      apiKeyId: input.apiKeyId,
      method: input.method,
      path: input.path,
      statusCode: input.statusCode,
      latencyMs: input.latencyMs,
      billableUnits,
      recordedAt,
      periodMonth: getPeriodMonth(recordedAt),
    });

    if (this.pendingBuffer.length >= 100) {
      this.flush();
    }
  }

  flush(): number {
    if (this.pendingBuffer.length === 0) return 0;
    const batch = this.pendingBuffer.splice(0, this.pendingBuffer.length);

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const insertEvent = this.db.prepare(
        `INSERT INTO usage_events (
          id, tenant_id, api_key_id, method, path, status_code, latency_ms,
          billable_units, period_month, recorded_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      const upsertCounter = this.db.prepare(
        `INSERT INTO monthly_usage_counters (tenant_id, period_month, total_units)
         VALUES (?, ?, ?)
         ON CONFLICT(tenant_id, period_month) DO UPDATE SET
           total_units = total_units + excluded.total_units`,
      );

      for (const item of batch) {
        insertEvent.run(
          item.id,
          item.tenantId,
          item.apiKeyId,
          item.method,
          item.path,
          item.statusCode,
          item.latencyMs,
          item.billableUnits,
          item.periodMonth,
          item.recordedAt,
        );
        upsertCounter.run(item.tenantId, item.periodMonth, item.billableUnits);
      }

      this.db.exec('COMMIT');
      return batch.length;
    } catch (err) {
      this.db.exec('ROLLBACK');
      this.pendingBuffer.unshift(...batch);
      throw err;
    }
  }

  getSummary(tenantId: string, periodMonth: string = getPeriodMonth()): TenantUsageSummary {
    this.flush();
    const tenant = this.tenants.getById(tenantId);
    const usedUnits = this.getUsedUnits(tenantId, periodMonth);
    const remainingUnits = Math.max(0, tenant.monthlyQuota - usedUnits);
    const utilizationPercent = Number(((usedUnits / tenant.monthlyQuota) * 100).toFixed(2));
    const projectedOverageUnits = Math.max(0, usedUnits - tenant.monthlyQuota);

    const avgRow = this.db
      .prepare(
        `SELECT COALESCE(AVG(latency_ms), 0) AS avg_latency
         FROM usage_events WHERE tenant_id = ? AND period_month = ?`,
      )
      .get(tenantId, periodMonth) as { avg_latency: number };

    const byEndpoint = this.db
      .prepare(
        `SELECT method, path, COUNT(*) AS requests, SUM(billable_units) AS units
         FROM usage_events
         WHERE tenant_id = ? AND period_month = ?
         GROUP BY method, path
         ORDER BY units DESC
         LIMIT 25`,
      )
      .all(tenantId, periodMonth) as Array<{
      method: string;
      path: string;
      requests: number;
      units: number;
    }>;

    return {
      tenantId,
      plan: tenant.plan,
      periodMonth,
      monthlyQuota: tenant.monthlyQuota,
      usedUnits,
      remainingUnits,
      utilizationPercent,
      projectedOverageUnits,
      avgLatencyMs: Math.round(avgRow.avg_latency),
      byEndpoint,
    };
  }

  private getUsedUnits(tenantId: string, periodMonth: string): number {
    const row = this.db
      .prepare(
        `SELECT total_units FROM monthly_usage_counters
         WHERE tenant_id = ? AND period_month = ?`,
      )
      .get(tenantId, periodMonth) as { total_units: number } | undefined;

    const buffered = this.pendingBuffer
      .filter((item) => item.tenantId === tenantId && item.periodMonth === periodMonth)
      .reduce((sum, item) => sum + item.billableUnits, 0);

    return (row?.total_units ?? 0) + buffered;
  }
}
