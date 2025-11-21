import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { NotFoundError, ValidationError } from '../errors.ts';

export type PlanTier = 'free' | 'pro' | 'enterprise';

export interface PlanDefaults {
  ratePerMinute: number;
  burstCapacity: number;
  monthlyQuota: number;
}

export const PLAN_DEFAULTS: Record<PlanTier, PlanDefaults> = {
  free: { ratePerMinute: 60, burstCapacity: 15, monthlyQuota: 10_000 },
  pro: { ratePerMinute: 600, burstCapacity: 120, monthlyQuota: 500_000 },
  enterprise: { ratePerMinute: 6000, burstCapacity: 1000, monthlyQuota: 10_000_000 },
};

export interface TenantRecord {
  id: string;
  name: string;
  plan: PlanTier;
  ratePerMinute: number;
  burstCapacity: number;
  monthlyQuota: number;
  active: boolean;
  createdAt: number;
  updatedAt: number;
}

interface TenantRow {
  id: string;
  name: string;
  plan: PlanTier;
  rate_per_minute: number;
  burst_capacity: number;
  monthly_quota: number;
  active: number;
  created_at: number;
  updated_at: number;
}

function isPlanTier(value: string): value is PlanTier {
  return value === 'free' || value === 'pro' || value === 'enterprise';
}

function toRecord(row: TenantRow): TenantRecord {
  return {
    id: row.id,
    name: row.name,
    plan: row.plan,
    ratePerMinute: row.rate_per_minute,
    burstCapacity: row.burst_capacity,
    monthlyQuota: row.monthly_quota,
    active: row.active === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class TenantService {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  create(input: {
    name: string;
    plan?: string;
    ratePerMinute?: number;
    burstCapacity?: number;
    monthlyQuota?: number;
  }): TenantRecord {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name) {
      throw new ValidationError('Tenant name is required');
    }
    const planRaw = (input.plan ?? 'free').toLowerCase();
    if (!isPlanTier(planRaw)) {
      throw new ValidationError('plan must be one of: free, pro, enterprise');
    }
    const defaults = PLAN_DEFAULTS[planRaw];
    const ratePerMinute = input.ratePerMinute ?? defaults.ratePerMinute;
    const burstCapacity = input.burstCapacity ?? defaults.burstCapacity;
    const monthlyQuota = input.monthlyQuota ?? defaults.monthlyQuota;

    if (ratePerMinute <= 0 || burstCapacity <= 0 || monthlyQuota <= 0) {
      throw new ValidationError('ratePerMinute, burstCapacity, and monthlyQuota must be positive');
    }

    const id = `ten_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const now = Date.now();

    this.db
      .prepare(
        `INSERT INTO tenants (
          id, name, plan, rate_per_minute, burst_capacity, monthly_quota, active, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      )
      .run(id, name, planRaw, ratePerMinute, burstCapacity, monthlyQuota, now, now);

    return this.getById(id);
  }

  getById(id: string): TenantRecord {
    const row = this.db
      .prepare(`SELECT * FROM tenants WHERE id = ?`)
      .get(id) as unknown as TenantRow | undefined;
    if (!row) {
      throw new NotFoundError(`Tenant "${id}" not found`);
    }
    return toRecord(row);
  }

  updatePlan(
    id: string,
    input: { plan: string; ratePerMinute?: number; burstCapacity?: number; monthlyQuota?: number },
  ): TenantRecord {
    this.getById(id);
    const planRaw = input.plan.toLowerCase();
    if (!isPlanTier(planRaw)) {
      throw new ValidationError('plan must be one of: free, pro, enterprise');
    }
    const defaults = PLAN_DEFAULTS[planRaw];
    const ratePerMinute = input.ratePerMinute ?? defaults.ratePerMinute;
    const burstCapacity = input.burstCapacity ?? defaults.burstCapacity;
    const monthlyQuota = input.monthlyQuota ?? defaults.monthlyQuota;
    const now = Date.now();

    this.db
      .prepare(
        `UPDATE tenants
         SET plan = ?, rate_per_minute = ?, burst_capacity = ?, monthly_quota = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(planRaw, ratePerMinute, burstCapacity, monthlyQuota, now, id);

    return this.getById(id);
  }
}
