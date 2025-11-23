import type { IncomingMessage, ServerResponse } from 'node:http';
import type { GatewayConfig } from '../config.ts';
import { GatewayError } from '../errors.ts';
import type { AuthenticatedPrincipal } from './key-service.ts';
import type { MeteringService } from './metering-service.ts';
import type { RateLimitDecision } from './rate-limiter.ts';

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
]);

export class UpstreamCircuitBreaker {
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private state: 'closed' | 'open' | 'half_open' = 'closed';
  private consecutiveFailures = 0;
  private nextProbeAt = 0;

  constructor(failureThreshold: number, cooldownMs: number) {
    this.failureThreshold = failureThreshold;
    this.cooldownMs = cooldownMs;
  }

  getState(): 'closed' | 'open' | 'half_open' {
    return this.state;
  }

  canAttempt(now: number = Date.now()): boolean {
    if (this.state === 'closed') return true;
    if (this.state === 'open') {
      if (now >= this.nextProbeAt) {
        this.state = 'half_open';
        return true;
      }
      return false;
    }
    return true;
  }

  recordSuccess(): void {
    this.state = 'closed';
    this.consecutiveFailures = 0;
    this.nextProbeAt = 0;
  }

  recordFailure(now: number = Date.now()): void {
    this.consecutiveFailures += 1;
    if (this.state === 'half_open' || this.consecutiveFailures >= this.failureThreshold) {
      this.state = 'open';
      this.nextProbeAt = now + this.cooldownMs;
    }
  }
}

export class ProxyService {
  private readonly config: GatewayConfig;
  private readonly metering: MeteringService;
  readonly circuitBreaker: UpstreamCircuitBreaker;

  constructor(config: GatewayConfig, metering: MeteringService) {
    this.config = config;
    this.metering = metering;
    this.circuitBreaker = new UpstreamCircuitBreaker(
      config.cbFailureThreshold,
      config.cbCooldownMs,
    );
  }

  async forward(
    req: IncomingMessage,
    res: ServerResponse,
    targetPath: string,
    requestId: string,
    principal: AuthenticatedPrincipal,
    rateDecision: RateLimitDecision,
  ): Promise<void> {
    if (!this.circuitBreaker.canAttempt()) {
      throw new GatewayError(503, 'UPSTREAM_CIRCUIT_OPEN', 'Upstream service temporarily unavailable');
    }

    const upstreamTarget = new URL(targetPath, this.config.upstreamUrl);
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      const lower = key.toLowerCase();
      if (HOP_BY_HOP_HEADERS.has(lower) || lower === 'x-api-key' || lower === 'authorization') {
        continue;
      }
      if (Array.isArray(value)) {
        headers.set(key, value.join(', '));
      } else if (typeof value === 'string') {
        headers.set(key, value);
      }
    }
    headers.set('x-request-id', requestId);
    headers.set('x-tenant-id', principal.tenant.id);
    headers.set('x-tenant-plan', principal.tenant.plan);

    const method = (req.method ?? 'GET').toUpperCase();
    const body = method === 'GET' || method === 'HEAD' ? undefined : await readRawBody(req, this.config.maxBodyBytes);

    const startedAt = performance.now();
    let upstreamRes: Response;
    try {
      upstreamRes = await fetch(upstreamTarget, {
        method,
        headers,
        body,
        signal: AbortSignal.timeout(this.config.upstreamTimeoutMs),
      });
    } catch (err) {
      this.circuitBreaker.recordFailure();
      const latencyMs = Math.max(1, Math.round(performance.now() - startedAt));
      this.metering.record({
        tenantId: principal.tenant.id,
        apiKeyId: principal.apiKey.id,
        method,
        path: upstreamTarget.pathname,
        statusCode: 502,
        latencyMs,
      });
      const message = err instanceof Error ? err.message : String(err);
      throw new GatewayError(502, 'BAD_GATEWAY', `Upstream request failed: ${message}`);
    }

    if (upstreamRes.status >= 500) {
      this.circuitBreaker.recordFailure();
    } else {
      this.circuitBreaker.recordSuccess();
    }

    const responseBuffer = Buffer.from(await upstreamRes.arrayBuffer());
    const latencyMs = Math.max(1, Math.round(performance.now() - startedAt));

    this.metering.record({
      tenantId: principal.tenant.id,
      apiKeyId: principal.apiKey.id,
      method,
      path: upstreamTarget.pathname,
      statusCode: upstreamRes.status,
      latencyMs,
    });

    const outHeaders: Record<string, string> = {
      ...rateDecision.headers,
      'x-request-id': requestId,
    };
    upstreamRes.headers.forEach((value, key) => {
      if (!HOP_BY_HOP_HEADERS.has(key.toLowerCase())) {
        outHeaders[key] = value;
      }
    });
    outHeaders['content-length'] = String(responseBuffer.length);

    res.writeHead(upstreamRes.status, outHeaders);
    res.end(responseBuffer);
  }
}

async function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new GatewayError(413, 'PAYLOAD_TOO_LARGE', `Request body exceeds ${maxBytes} bytes`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}
