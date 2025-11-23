import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { DatabaseSync } from 'node:sqlite';
import type { GatewayConfig } from './config.ts';
import { openDatabase } from './db.ts';
import { Router } from './http/router.ts';
import { registerRoutes } from './http/routes.ts';
import { Logger, runWithRequestId } from './logger.ts';
import { KeyService } from './services/key-service.ts';
import { MeteringService } from './services/metering-service.ts';
import { ProxyService } from './services/proxy-service.ts';
import { TokenBucketRateLimiter } from './services/rate-limiter.ts';
import { TenantService } from './services/tenant-service.ts';

export interface QuotaMeshApp {
  server: Server;
  db: DatabaseSync;
  metering: MeteringService;
  start: () => Promise<{ host: string; port: number }>;
  stop: () => Promise<void>;
}

export function createQuotaMeshApp(config: GatewayConfig): QuotaMeshApp {
  const logger = new Logger('quotamesh', config.logLevel);
  const db = openDatabase(config.dbPath);
  const tenants = new TenantService(db);
  const keys = new KeyService(db, config, tenants);
  const rateLimiter = new TokenBucketRateLimiter(db);
  const metering = new MeteringService(db, config, logger, tenants);
  const proxy = new ProxyService(config, metering);

  const router = new Router(config.maxBodyBytes, logger);
  registerRoutes(router, {
    db,
    config,
    tenants,
    keys,
    rateLimiter,
    metering,
    proxy,
  });

  const server = createServer((req, res) => {
    const incomingId = req.headers['x-request-id'];
    const requestId =
      typeof incomingId === 'string' && incomingId.trim() ? incomingId.trim() : randomUUID();

    runWithRequestId(requestId, () => {
      void router.handle(req, res, requestId);
    });
  });

  return {
    server,
    db,
    metering,
    start: async () => {
      await new Promise<void>((resolve) => {
        server.listen(config.port === 0 ? 0 : config.port, config.host, () => resolve());
      });
      metering.start();
      const addr = server.address() as AddressInfo;
      logger.info('QuotaMesh gateway listening', { host: addr.address, port: addr.port });
      return { host: addr.address, port: addr.port };
    },
    stop: async () => {
      metering.stop();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
      db.close();
      logger.info('QuotaMesh shut down cleanly');
    },
  };
}
