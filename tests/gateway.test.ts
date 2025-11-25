import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { createQuotaMeshApp, type QuotaMeshApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';

describe('QuotaMesh Gateway Integration', () => {
  let app: QuotaMeshApp;
  let gatewayUrl: string;
  let upstreamServer: ReturnType<typeof createServer>;
  const adminSecret = 'test_admin_secret';

  before(async () => {
    upstreamServer = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const body = Buffer.concat(chunks).toString('utf8');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          method: req.method,
          path: req.url,
          tenantHeader: req.headers['x-tenant-id'],
          echo: body ? JSON.parse(body) : null,
        }),
      );
    });
    await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', () => resolve()));
    const upstreamAddr = upstreamServer.address() as AddressInfo;

    const config = loadConfig({
      DB_PATH: ':memory:',
      LOG_LEVEL: 'error',
      ADMIN_SECRET: adminSecret,
      UPSTREAM_URL: `http://127.0.0.1:${upstreamAddr.port}`,
      METERING_FLUSH_INTERVAL_MS: '50',
    });
    app = createQuotaMeshApp({ ...config, port: 0 });
    const addr = await app.start();
    gatewayUrl = `http://${addr.host}:${addr.port}`;
  });

  after(async () => {
    await app.stop();
    await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
  });

  it('authenticates tenants, proxies requests, enforces rate limits & quotas, and tracks usage', async () => {
    // 1. Create tenant with tight burst & monthly quota
    const tRes = await fetch(`${gatewayUrl}/admin/tenants`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-admin-secret': adminSecret,
      },
      body: JSON.stringify({
        name: 'StarterLabs',
        plan: 'free',
        ratePerMinute: 60,
        burstCapacity: 2,
        monthlyQuota: 2,
      }),
    });
    assert.equal(tRes.status, 201);
    const { tenant } = (await tRes.json()) as { tenant: { id: string } };

    // 2. Issue scoped API key
    const kRes = await fetch(`${gatewayUrl}/admin/tenants/${tenant.id}/keys`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-admin-secret': adminSecret,
      },
      body: JSON.stringify({ name: 'Gateway Key', scopes: ['proxy:read', 'proxy:write'] }),
    });
    assert.equal(kRes.status, 201);
    const { rawKey } = (await kRes.json()) as { rawKey: string };

    // 3. Proxy POST request -> succeeds with X-Tenant-Id injected upstream and rate headers returned
    const p1 = await fetch(`${gatewayUrl}/proxy/orders?source=web`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': rawKey,
      },
      body: JSON.stringify({ sku: 'pro-seat', qty: 3 }),
    });
    assert.equal(p1.status, 200);
    assert.equal(p1.headers.get('x-ratelimit-limit'), '2');
    assert.equal(p1.headers.get('x-ratelimit-remaining'), '1');
    const p1Body = (await p1.json()) as { path: string; tenantHeader: string; echo: { sku: string } };
    assert.equal(p1Body.path, '/orders?source=web');
    assert.equal(p1Body.tenantHeader, tenant.id);
    assert.equal(p1Body.echo.sku, 'pro-seat');

    // 4. Second request consumes last token and hits monthlyQuota=2
    const p2 = await fetch(`${gatewayUrl}/proxy/orders`, {
      method: 'GET',
      headers: { 'x-api-key': rawKey },
    });
    assert.equal(p2.status, 200);

    // 5. Third request exceeds monthly quota -> 429 MONTHLY_QUOTA_EXCEEDED
    const p3 = await fetch(`${gatewayUrl}/proxy/orders`, {
      method: 'GET',
      headers: { 'x-api-key': rawKey },
    });
    assert.equal(p3.status, 429);
    const p3Body = (await p3.json()) as { error: { code: string } };
    assert.equal(p3Body.error.code, 'MONTHLY_QUOTA_EXCEEDED');

    // 6. Verify usage analytics endpoint
    const usageRes = await fetch(`${gatewayUrl}/admin/tenants/${tenant.id}/usage`, {
      headers: { 'x-admin-secret': adminSecret },
    });
    assert.equal(usageRes.status, 200);
    const { usage } = (await usageRes.json()) as {
      usage: { usedUnits: number; remainingUnits: number; byEndpoint: unknown[] };
    };
    assert.equal(usage.usedUnits, 2);
    assert.equal(usage.remainingUnits, 0);
    assert.equal(usage.byEndpoint.length, 2);
  });
});
