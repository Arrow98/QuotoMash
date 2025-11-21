import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { GatewayConfig } from '../config.ts';
import { generateApiKey, hashApiKey } from '../crypto.ts';
import { ForbiddenError, NotFoundError, UnauthorizedError, ValidationError } from '../errors.ts';
import type { TenantRecord, TenantService } from './tenant-service.ts';

export interface ApiKeyRecord {
  id: string;
  tenantId: string;
  name: string;
  keyPrefix: string;
  scopes: string[];
  revokedAt: number | null;
  expiresAt: number | null;
  lastUsedAt: number | null;
  createdAt: number;
}

export interface AuthenticatedPrincipal {
  tenant: TenantRecord;
  apiKey: ApiKeyRecord;
}

interface ApiKeyRow {
  id: string;
  tenant_id: string;
  name: string;
  key_prefix: string;
  scopes: string;
  revoked_at: number | null;
  expires_at: number | null;
  last_used_at: number | null;
  created_at: number;
}

function toRecord(row: ApiKeyRow): ApiKeyRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    name: row.name,
    keyPrefix: row.key_prefix,
    scopes: JSON.parse(row.scopes) as string[],
    revokedAt: row.revoked_at,
    expiresAt: row.expires_at,
    lastUsedAt: row.last_used_at,
    createdAt: row.created_at,
  };
}

export class KeyService {
  private readonly db: DatabaseSync;
  private readonly config: GatewayConfig;
  private readonly tenants: TenantService;

  constructor(db: DatabaseSync, config: GatewayConfig, tenants: TenantService) {
    this.db = db;
    this.config = config;
    this.tenants = tenants;
  }

  issueKey(input: {
    tenantId: string;
    name: string;
    scopes: string[];
    expiresInMs?: number;
  }): { key: ApiKeyRecord; rawKey: string } {
    this.tenants.getById(input.tenantId);
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name) {
      throw new ValidationError('API key name is required');
    }
    if (!Array.isArray(input.scopes) || input.scopes.length === 0) {
      throw new ValidationError('scopes must be a non-empty array');
    }
    const scopes = [...new Set(input.scopes.map((s) => s.trim()).filter(Boolean))];
    if (scopes.length === 0) {
      throw new ValidationError('scopes must contain at least one non-empty scope');
    }

    const generated = generateApiKey('live');
    const id = `key_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const now = Date.now();
    const expiresAt = input.expiresInMs ? now + input.expiresInMs : null;

    this.db.exec('BEGIN');
    try {
      this.db
        .prepare(
          `INSERT INTO api_keys (id, tenant_id, name, key_prefix, key_hash, scopes, expires_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, input.tenantId, name, generated.prefix, generated.hash, JSON.stringify(scopes), expiresAt, now);

      this.writeAudit(input.tenantId, 'api_key.issued', 'admin', { keyId: id, name, scopes }, now);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    const created = this.getById(id);
    return { key: created, rawKey: generated.rawKey };
  }

  /**
   * Rotates an existing key: issues a replacement key with the same scopes and sets an expiration
   * grace window on the previous key so clients can roll credentials without downtime.
   */
  rotateKey(
    keyId: string,
    gracePeriodMs: number = this.config.keyRotationGraceMs,
  ): { newKey: ApiKeyRecord; rawKey: string; oldKeyExpiresAt: number } {
    const existing = this.getById(keyId);
    if (existing.revokedAt !== null) {
      throw new ValidationError('Cannot rotate a revoked API key');
    }

    const now = Date.now();
    const oldKeyExpiresAt = now + gracePeriodMs;
    const generated = generateApiKey('live');
    const newId = `key_${randomUUID().replace(/-/g, '').slice(0, 16)}`;

    this.db.exec('BEGIN');
    try {
      this.db
        .prepare(`UPDATE api_keys SET expires_at = ? WHERE id = ?`)
        .run(oldKeyExpiresAt, existing.id);

      this.db
        .prepare(
          `INSERT INTO api_keys (id, tenant_id, name, key_prefix, key_hash, scopes, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          newId,
          existing.tenantId,
          `${existing.name} (rotated)`,
          generated.prefix,
          generated.hash,
          JSON.stringify(existing.scopes),
          now,
        );

      this.writeAudit(
        existing.tenantId,
        'api_key.rotated',
        'admin',
        { oldKeyId: existing.id, newKeyId: newId, oldKeyExpiresAt },
        now,
      );
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return {
      newKey: this.getById(newId),
      rawKey: generated.rawKey,
      oldKeyExpiresAt,
    };
  }

  revokeKey(keyId: string): void {
    const existing = this.getById(keyId);
    const now = Date.now();
    this.db.exec('BEGIN');
    try {
      this.db.prepare(`UPDATE api_keys SET revoked_at = ? WHERE id = ?`).run(now, keyId);
      this.writeAudit(existing.tenantId, 'api_key.revoked', 'admin', { keyId }, now);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  authenticate(rawKey: string, requiredScope?: string, now: number = Date.now()): AuthenticatedPrincipal {
    const trimmed = rawKey.trim();
    if (!trimmed) {
      throw new UnauthorizedError('Missing API key');
    }
    const keyHash = hashApiKey(trimmed);
    const row = this.db
      .prepare(`SELECT * FROM api_keys WHERE key_hash = ?`)
      .get(keyHash) as unknown as ApiKeyRow | undefined;

    if (!row) {
      throw new UnauthorizedError('Invalid API key');
    }
    if (row.revoked_at !== null) {
      throw new UnauthorizedError('API key has been revoked');
    }
    if (row.expires_at !== null && now >= row.expires_at) {
      throw new UnauthorizedError('API key has expired');
    }

    const tenant = this.tenants.getById(row.tenant_id);
    if (!tenant.active) {
      throw new UnauthorizedError('Tenant account is inactive');
    }

    const apiKey = toRecord(row);
    if (requiredScope && !apiKey.scopes.includes('*') && !apiKey.scopes.includes(requiredScope)) {
      throw new ForbiddenError(`Missing required scope "${requiredScope}"`);
    }

    this.db.prepare(`UPDATE api_keys SET last_used_at = ? WHERE id = ?`).run(now, apiKey.id);
    return { tenant, apiKey };
  }

  getById(id: string): ApiKeyRecord {
    const row = this.db
      .prepare(`SELECT * FROM api_keys WHERE id = ?`)
      .get(id) as unknown as ApiKeyRow | undefined;
    if (!row) {
      throw new NotFoundError(`API key "${id}" not found`);
    }
    return toRecord(row);
  }

  private writeAudit(
    tenantId: string,
    action: string,
    actor: string,
    metadata: Record<string, unknown>,
    now: number,
  ): void {
    this.db
      .prepare(
        `INSERT INTO audit_log (id, tenant_id, action, actor, metadata, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(`aud_${randomUUID().replace(/-/g, '').slice(0, 16)}`, tenantId, action, actor, JSON.stringify(metadata), now);
  }
}
