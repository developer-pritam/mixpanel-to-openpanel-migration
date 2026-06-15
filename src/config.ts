import { config as loadEnv } from 'dotenv';
import { resolve } from 'path';

loadEnv({ path: resolve(process.cwd(), '.env') });

function required(key: string): string {
  const v = process.env[key];
  if (!v) throw new Error(`Missing required env var: ${key}`);
  return v;
}

function optional(key: string, fallback: string): string {
  return process.env[key] || fallback;
}

function optionalInt(key: string, fallback: number): number {
  const v = process.env[key];
  return v ? parseInt(v, 10) : fallback;
}

const today = new Date().toISOString().split('T')[0];

// Validate: need either service account pair OR legacy api secret
{
  const sa = process.env.MIXPANEL_SERVICE_ACCOUNT;
  const ss = process.env.MIXPANEL_SERVICE_SECRET;
  const legacy = process.env.MIXPANEL_API_SECRET;
  if (!legacy && !(sa && ss)) {
    throw new Error(
      'Mixpanel auth not configured. Set either MIXPANEL_API_SECRET or both MIXPANEL_SERVICE_ACCOUNT + MIXPANEL_SERVICE_SECRET'
    );
  }
}

export const config = {
  mixpanel: {
    projectId: required('MIXPANEL_PROJECT_ID'),
    // Service account auth (preferred): set both SERVICE_ACCOUNT + SERVICE_SECRET
    // Legacy auth: set only API_SECRET (used as password with empty username)
    serviceAccount: optional('MIXPANEL_SERVICE_ACCOUNT', ''),
    serviceSecret: optional('MIXPANEL_SERVICE_SECRET', ''),
    apiSecret: optional('MIXPANEL_API_SECRET', ''),
    timeoutMs: optionalInt('MIXPANEL_TIMEOUT_MS', 300_000),
  },
  clickhouse: {
    url: optional('CLICKHOUSE_URL', 'http://localhost:8123'),
    username: optional('CLICKHOUSE_USER', 'default'),
    password: optional('CLICKHOUSE_PASSWORD', ''),
    database: optional('CLICKHOUSE_DB', 'openpanel'),
  },
  openpanel: {
    projectId: required('OPENPANEL_PROJECT_ID'),
    clientId: required('OPENPANEL_CLIENT_ID'),
    clientSecret: required('OPENPANEL_CLIENT_SECRET'),
    apiUrl: optional('OPENPANEL_API_URL', 'http://localhost:3333'),
  },
  import: {
    startDate: optional('START_DATE', '2021-01-01'),
    endDate: optional('END_DATE', today),
    batchSize: optionalInt('BATCH_SIZE', 5000),
    diskPauseThresholdGB: optionalInt('DISK_PAUSE_THRESHOLD_GB', 20),
    tempDir: resolve(process.cwd(), optional('TEMP_DIR', './temp')),
    checkpointFile: resolve(process.cwd(), 'checkpoint.json'),
    statusFile: resolve(process.cwd(), 'status.json'),
    pauseFlagFile: resolve(process.cwd(), 'PAUSE'),
  },
  dashboard: {
    port: optionalInt('DASHBOARD_PORT', 4000),
  },
} as const;
