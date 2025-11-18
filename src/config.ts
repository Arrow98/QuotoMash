export interface GatewayConfig {
  readonly port: number;
  readonly host: string;
  readonly dbPath: string;
  readonly logLevel: 'debug' | 'info' | 'warn' | 'error';
  readonly adminSecret: string;
  readonly upstreamUrl: string;
  readonly upstreamTimeoutMs: number;
  readonly keyRotationGraceMs: number;
  readonly meteringFlushIntervalMs: number;
  readonly cbFailureThreshold: number;
  readonly cbCooldownMs: number;
  readonly maxBodyBytes: number;
}

function parsePositiveInt(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid positive integer for ${name}: "${raw}"`);
  }
  return parsed;
}

function parseLogLevel(raw: string | undefined): GatewayConfig['logLevel'] {
  const val = (raw ?? 'info').toLowerCase();
  if (val === 'debug' || val === 'info' || val === 'warn' || val === 'error') {
    return val;
  }
  throw new Error(`Invalid LOG_LEVEL: "${raw}"`);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const upstreamUrl = env.UPSTREAM_URL?.trim() || 'http://127.0.0.1:4099';
  new URL(upstreamUrl);

  return {
    port: parsePositiveInt(env.PORT, 4020, 'PORT'),
    host: env.HOST?.trim() || '127.0.0.1',
    dbPath: env.DB_PATH?.trim() || './data/quotamesh.db',
    logLevel: parseLogLevel(env.LOG_LEVEL),
    adminSecret: env.ADMIN_SECRET?.trim() || 'qm_admin_dev_secret_change_me',
    upstreamUrl,
    upstreamTimeoutMs: parsePositiveInt(env.UPSTREAM_TIMEOUT_MS, 5000, 'UPSTREAM_TIMEOUT_MS'),
    keyRotationGraceMs: parsePositiveInt(env.KEY_ROTATION_GRACE_MS, 3_600_000, 'KEY_ROTATION_GRACE_MS'),
    meteringFlushIntervalMs: parsePositiveInt(env.METERING_FLUSH_INTERVAL_MS, 1000, 'METERING_FLUSH_INTERVAL_MS'),
    cbFailureThreshold: parsePositiveInt(env.CB_FAILURE_THRESHOLD, 5, 'CB_FAILURE_THRESHOLD'),
    cbCooldownMs: parsePositiveInt(env.CB_COOLDOWN_MS, 15_000, 'CB_COOLDOWN_MS'),
    maxBodyBytes: parsePositiveInt(env.MAX_BODY_BYTES, 1_048_576, 'MAX_BODY_BYTES'),
  };
}
