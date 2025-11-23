import type { IncomingMessage } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import type { GatewayConfig } from '../config.ts';
import { safeEqualStrings } from '../crypto.ts';
import { UnauthorizedError } from '../errors.ts';
import type { KeyService } from '../services/key-service.ts';
import type { MeteringService } from '../services/metering-service.ts';
import type { ProxyService } from '../services/proxy-service.ts';
import type { TokenBucketRateLimiter } from '../services/rate-limiter.ts';
import type { TenantService } from '../services/tenant-service.ts';
import type { Router } from './router.ts';

export interface RouteDependencies {
  db: DatabaseSync;
  config: GatewayConfig;
  tenants: TenantService;
  keys: KeyService;
  rateLimiter: TokenBucketRateLimiter;
  metering: MeteringService;
  proxy: ProxyService;
}

function assertAdmin(req: IncomingMessage, expectedSecret: string): void {
  const provided = req.headers['x-admin-secret'];
  const token = Array.isArray(provided) ? provided[0] : provided;
  if (!token || !safeEqualStrings(token, expectedSecret)) {
    throw new UnauthorizedError('Invalid or missing X-Admin-Secret');
  }
}

function extractApiKey(req: IncomingMessage): string {
  const headerKey = req.headers['x-api-key'];
  if (typeof headerKey === 'string' && headerKey.trim()) {
    return headerKey.trim();
  }
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  return '';
}

function resolveRequiredScope(method: string): string {
  return method === 'GET' || method === 'HEAD' ? 'proxy:read' : 'proxy:write';
}

export function registerRoutes(router: Router, deps: RouteDependencies): void {
  router.on('GET', '/health', ({ sendJson }) => {
    deps.db.prepare('SELECT 1').get();
    sendJson(200, {
      status: 'ok',
      service: 'quotamesh',
      upstreamCircuit: deps.proxy.circuitBreaker.getState(),
      timestamp: new Date().toISOString(),
    });
  });

  router.on('GET', '/metrics', ({ res }) => {
    deps.metering.flush();
    const tenantRows = deps.db
      .prepare(`SELECT plan, COUNT(*) AS cnt FROM tenants GROUP BY plan`)
      .all() as Array<{ plan: string; cnt: number }>;

    const usageRows = deps.db
      .prepare(
        `SELECT t.id AS tenant_id, COALESCE(SUM(u.billable_units), 0) AS total_units
         FROM tenants t
         LEFT JOIN usage_events u ON u.tenant_id = t.id
         GROUP BY t.id`,
      )
      .all() as Array<{ tenant_id: string; total_units: number }>;

    const lines = [
      '# HELP quotamesh_tenants_total Tenants grouped by plan tier',
      '# TYPE quotamesh_tenants_total gauge',
      ...tenantRows.map((r) => `quotamesh_tenants_total{plan="${r.plan}"} ${r.cnt}`),
      '# HELP quotamesh_usage_units_total Total recorded billable units per tenant',
      '# TYPE quotamesh_usage_units_total counter',
      ...usageRows.map((r) => `quotamesh_usage_units_total{tenant_id="${r.tenant_id}"} ${r.total_units}`),
    ];

    const body = `${lines.join('\n')}\n`;
    res.writeHead(200, {
      'content-type': 'text/plain; version=0.0.4; charset=utf-8',
      'content-length': Buffer.byteLength(body),
    });
    res.end(body);
  });

  router.on('POST', '/admin/tenants', async ({ req, readJson, sendJson }) => {
    assertAdmin(req, deps.config.adminSecret);
    const body = await readJson<{
      name?: string;
      plan?: string;
      ratePerMinute?: number;
      burstCapacity?: number;
      monthlyQuota?: number;
    }>();
    const tenant = deps.tenants.create({
      name: body.name ?? '',
      plan: body.plan,
      ratePerMinute: body.ratePerMinute,
      burstCapacity: body.burstCapacity,
      monthlyQuota: body.monthlyQuota,
    });
    sendJson(201, { tenant });
  });

  router.on('GET', '/admin/tenants/:id', ({ req, params, sendJson }) => {
    assertAdmin(req, deps.config.adminSecret);
    sendJson(200, { tenant: deps.tenants.getById(params.id!) });
  });

  router.on('PATCH', '/admin/tenants/:id/plan', async ({ req, params, readJson, sendJson }) => {
    assertAdmin(req, deps.config.adminSecret);
    const body = await readJson<{
      plan?: string;
      ratePerMinute?: number;
      burstCapacity?: number;
      monthlyQuota?: number;
    }>();
    const tenant = deps.tenants.updatePlan(params.id!, {
      plan: body.plan ?? '',
      ratePerMinute: body.ratePerMinute,
      burstCapacity: body.burstCapacity,
      monthlyQuota: body.monthlyQuota,
    });
    sendJson(200, { tenant });
  });

  router.on('POST', '/admin/tenants/:id/keys', async ({ req, params, readJson, sendJson }) => {
    assertAdmin(req, deps.config.adminSecret);
    const body = await readJson<{ name?: string; scopes?: string[]; expiresInMs?: number }>();
    const issued = deps.keys.issueKey({
      tenantId: params.id!,
      name: body.name ?? '',
      scopes: body.scopes ?? ['proxy:read', 'proxy:write'],
      expiresInMs: body.expiresInMs,
    });
    sendJson(201, issued);
  });

  router.on('POST', '/admin/keys/:id/rotate', async ({ req, params, sendJson }) => {
    assertAdmin(req, deps.config.adminSecret);
    const rotated = deps.keys.rotateKey(params.id!);
    sendJson(200, rotated);
  });

  router.on('DELETE', '/admin/keys/:id', ({ req, params, sendJson }) => {
    assertAdmin(req, deps.config.adminSecret);
    deps.keys.revokeKey(params.id!);
    sendJson(200, { revoked: true, id: params.id });
  });

  router.on('GET', '/admin/tenants/:id/usage', ({ req, params, url, sendJson }) => {
    assertAdmin(req, deps.config.adminSecret);
    const month = url.searchParams.get('month') ?? undefined;
    const summary = deps.metering.getSummary(params.id!, month);
    sendJson(200, { usage: summary });
  });

  router.on('*', '/proxy/*', async ({ req, res, url, params, requestId }) => {
    const method = (req.method ?? 'GET').toUpperCase();
    const rawKey = extractApiKey(req);
    const requiredScope = resolveRequiredScope(method);
    const principal = deps.keys.authenticate(rawKey, requiredScope);

    deps.metering.assertWithinMonthlyQuota(principal.tenant);
    const rateDecision = deps.rateLimiter.consume(principal.tenant, 1);

    const targetPath = `${params['*'] ?? '/'}${url.search}`;
    await deps.proxy.forward(req, res, targetPath, requestId, principal, rateDecision);
  });
}
