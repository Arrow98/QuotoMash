import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { openDatabase } from '../src/db.ts';
import { ForbiddenError, UnauthorizedError } from '../src/errors.ts';
import { KeyService } from '../src/services/key-service.ts';
import { TenantService } from '../src/services/tenant-service.ts';

describe('API key lifecycle & rotation', () => {
  it('issues scoped keys, enforces scopes, rotates with grace period, and revokes', () => {
    const db = openDatabase(':memory:');
    const config = loadConfig({ KEY_ROTATION_GRACE_MS: '5000' });
    const tenants = new TenantService(db);
    const keys = new KeyService(db, config, tenants);

    const tenant = tenants.create({ name: 'Acme Corp', plan: 'pro' });
    const { key, rawKey } = keys.issueKey({
      tenantId: tenant.id,
      name: 'Read-Only Key',
      scopes: ['proxy:read'],
    });

    const t0 = 1_000_000;
    const auth = keys.authenticate(rawKey, 'proxy:read', t0);
    assert.equal(auth.tenant.id, tenant.id);

    assert.throws(() => keys.authenticate(rawKey, 'proxy:write', t0), ForbiddenError);

    const rotated = keys.rotateKey(key.id, 5000);
    const rotNow = rotated.oldKeyExpiresAt - 5000;
    assert.equal(keys.authenticate(rawKey, 'proxy:read', rotNow + 1000).apiKey.id, key.id);
    assert.equal(keys.authenticate(rotated.rawKey, 'proxy:read', rotNow + 1000).apiKey.id, rotated.newKey.id);

    assert.throws(() => keys.authenticate(rawKey, 'proxy:read', rotated.oldKeyExpiresAt + 1), UnauthorizedError);

    keys.revokeKey(rotated.newKey.id);
    assert.throws(() => keys.authenticate(rotated.rawKey, 'proxy:read', rotNow + 2000), UnauthorizedError);
    db.close();
  });
});
