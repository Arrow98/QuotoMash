# QuotaMesh — Multi-Tenant API Gateway, Rate Limiter & Usage Metering Engine

A zero-dependency Node.js 24 + TypeScript API gateway that solves **multi-tenant authentication**, **zero-downtime API key rotation**, **token-bucket rate limiting**, **monthly quota enforcement**, and **buffered billing metering** with SQLite WAL persistence.

## The Problem It Solves

Multi-tenant SaaS APIs face three recurring backend failures:
1. **Noisy neighbors**: One tenant's traffic spike starves capacity for every other customer.
2. **Brittle credential rotation**: Static API keys cannot be rotated without breaking active customer integrations.
3. **Billing drift & database contention**: Synchronous per-request usage inserts slow down hot paths, while unbuffered counters lose counts on shutdown.

QuotaMesh solves these with atomic SQLite token buckets, grace-period key rotation, upstream circuit breaking, and an async write-behind metering buffer that flushes cleanly on shutdown.

## Architecture

```mermaid
flowchart LR
    Client["Tenant Client\n(X-API-Key / Bearer)"] --> Auth["Key Authenticator\n(SHA-256 + Scope Check)"]
    Auth --> Quota["Monthly Quota Guard\n(429 if exhausted)"]
    Quota --> Limiter["Atomic Token Bucket\n(X-RateLimit-* headers)"]
    Limiter --> CB["Upstream Circuit Breaker"]
    CB -->|"Strip Hop Headers +\nInject X-Tenant-Id"| Upstream["Upstream Backend"]
    Upstream -->|"Latency & Status"| Buffer["Buffered Usage Meter\n(Batch Flush + Graceful Drain)"]
    Buffer --> DB[("SQLite WAL\nusage_events / monthly_usage_counters")]
```

## Key Engineering Highlights

- **Scoped & Rotatable API Keys**: Keys follow `qm_live_<prefix>_<secret>`, stored solely as SHA-256 hashes. `POST /admin/keys/:id/rotate` issues a replacement while assigning an `expires_at` grace window to the previous key.
- **Atomic Token-Bucket Rate Limiter**: Implemented inside `BEGIN IMMEDIATE` SQLite transactions with continuous refill (`rate_per_minute / 60_000`) and standard `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`, and `Retry-After` headers.
- **Write-Behind Usage Metering**: Records every proxied call in an in-memory buffer flushed periodically (and on `SIGINT`/`SIGTERM`), updating both granular `usage_events` and materialized `monthly_usage_counters`.
- **Upstream Protection**: Strips hop-by-hop headers, strips client credentials before forwarding, injects `X-Tenant-Id`, `X-Tenant-Plan`, and `X-Request-Id`, and protects upstream services with a circuit breaker.
- **Observability**: Structured JSON logs with `AsyncLocalStorage` request IDs, `/health`, and Prometheus `/metrics`.

## Quickstart

Requires **Node.js >= 24.0.0**.

```bash
# Start gateway
npm start

# Run full unit & integration suite
npm test
```

### Example Workflow

```bash
# 1. Create a tenant
curl -X POST http://127.0.0.1:4020/admin/tenants \
  -H "content-type: application/json" \
  -H "x-admin-secret: qm_admin_dev_secret_change_me" \
  -d '{"name":"Acme Corp","plan":"pro"}'

# 2. Issue a scoped API key
curl -X POST http://127.0.0.1:4020/admin/tenants/ten_xxx/keys \
  -H "content-type: application/json" \
  -H "x-admin-secret: qm_admin_dev_secret_change_me" \
  -d '{"name":"Production Key","scopes":["proxy:read","proxy:write"]}'

# 3. Call upstream through the gateway
curl http://127.0.0.1:4020/proxy/v1/items \
  -H "x-api-key: qm_live_..."

# 4. Inspect tenant usage & endpoint breakdown
curl http://127.0.0.1:4020/admin/tenants/ten_xxx/usage \
  -H "x-admin-secret: qm_admin_dev_secret_change_me"
```

## API Reference

| Method | Path | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/health` | Public | Readiness check & upstream circuit state |
| `GET` | `/metrics` | Public | Prometheus tenant & usage counters |
| `POST` | `/admin/tenants` | Admin | Provision tenant with plan tier & limits |
| `GET` | `/admin/tenants/:id` | Admin | Fetch tenant configuration |
| `PATCH` | `/admin/tenants/:id/plan` | Admin | Upgrade/downgrade tenant plan & limits |
| `POST` | `/admin/tenants/:id/keys` | Admin | Issue scoped API key |
| `POST` | `/admin/keys/:id/rotate` | Admin | Rotate key with grace-period expiration |
| `DELETE` | `/admin/keys/:id` | Admin | Immediately revoke API key |
| `GET` | `/admin/tenants/:id/usage` | Admin | Monthly usage summary & per-endpoint breakdown |
| `ALL` | `/proxy/*` | API Key | Authenticate, rate-limit, meter & forward upstream |

## Configuration

See [`.env.example`](.env.example) for environment variables (`PORT`, `ADMIN_SECRET`, `UPSTREAM_URL`, `KEY_ROTATION_GRACE_MS`, `METERING_FLUSH_INTERVAL_MS`).
