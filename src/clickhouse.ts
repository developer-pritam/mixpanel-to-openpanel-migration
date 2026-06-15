import { createClient, type ClickHouseClient } from '@clickhouse/client';
import { config } from './config.js';
import { log } from './status.js';
import { sleep } from './disk.js';
import type { OpenPanelEvent } from './transform.js';
import type { SessionAggregate } from './sessions.js';

let _client: ClickHouseClient | null = null;

export function getClickHouseClient(): ClickHouseClient {
  if (!_client) {
    _client = createClient({
      url: config.clickhouse.url,
      username: config.clickhouse.username,
      password: config.clickhouse.password,
      database: config.clickhouse.database,
      clickhouse_settings: {
        async_insert: 0,
        wait_for_async_insert: 1,
      },
    });
  }
  return _client;
}

async function insertWithRetry<T extends object>(
  table: string,
  rows: T[],
  retries = 5
): Promise<void> {
  const ch = getClickHouseClient();
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      await ch.insert({ table, values: rows, format: 'JSONEachRow' });
      return;
    } catch (err) {
      const delay = Math.min(30_000, 2 ** attempt * 1000);
      log(
        `ClickHouse insert into ${table} failed (attempt ${attempt + 1}/${retries}): ${(err as Error).message}. Retrying in ${delay / 1000}s`,
        'warn'
      );
      if (attempt === retries - 1) throw err;
      await sleep(delay);
    }
  }
}

/**
 * Insert events in batches. Returns total inserted count.
 */
export async function insertEvents(
  events: OpenPanelEvent[],
  onBatchInserted?: (count: number) => void
): Promise<number> {
  if (events.length === 0) return 0;

  const BATCH = config.import.batchSize;
  let inserted = 0;

  for (let i = 0; i < events.length; i += BATCH) {
    const batch = events.slice(i, i + BATCH);
    await insertWithRetry('events', batch);
    inserted += batch.length;
    onBatchInserted?.(batch.length);
  }

  return inserted;
}

/**
 * Insert session aggregates in one go (sessions per month are far fewer than events).
 */
export async function insertSessions(sessions: SessionAggregate[]): Promise<number> {
  if (sessions.length === 0) return 0;

  const BATCH = 2000;
  let inserted = 0;
  for (let i = 0; i < sessions.length; i += BATCH) {
    await insertWithRetry('sessions', sessions.slice(i, i + BATCH));
    inserted += Math.min(BATCH, sessions.length - i);
  }
  return inserted;
}

/**
 * Count events in ClickHouse for a given month and project.
 */
export async function countEventsForMonth(
  month: string,
  projectId: string
): Promise<number> {
  const ch = getClickHouseClient();
  const [y, m] = month.split('-').map(Number);
  const lastDay = new Date(y, m, 0).getDate();
  const from = `${month}-01 00:00:00`;
  const to = `${month}-${String(lastDay).padStart(2, '0')} 23:59:59`;

  const result = await ch.query({
    query: `
      SELECT count() as c FROM events
      WHERE project_id = {projectId:String}
        AND sdk_name = 'mixpanel-import'
        AND created_at BETWEEN {from:String} AND {to:String}
    `,
    query_params: { projectId, from, to },
    format: 'JSONEachRow',
  });

  const rows = await result.json() as Array<Record<string, string>>;
  return parseInt(rows[0]?.['c'] ?? '0', 10);
}

/**
 * Verify no orphaned events (missing session_id).
 */
export async function countOrphanedEvents(projectId: string): Promise<number> {
  const ch = getClickHouseClient();
  const result = await ch.query({
    query: `
      SELECT count() as c FROM events
      WHERE project_id = {projectId:String}
        AND sdk_name = 'mixpanel-import'
        AND session_id = ''
        AND name NOT IN ('session_start','session_end')
    `,
    query_params: { projectId },
    format: 'JSONEachRow',
  });
  const rows = await result.json() as Array<Record<string, string>>;
  return parseInt(rows[0]?.['c'] ?? '0', 10);
}

export interface ClickhouseProfileRow {
  id: string;
  is_external: boolean;
  first_name: string;
  last_name: string;
  email: string;
  avatar: string;
  properties: Record<string, string>;
  project_id: string;
  created_at: string; // "YYYY-MM-DD HH:MM:SS.mmm"
}

/**
 * Insert profiles directly into ClickHouse (bypasses HTTP /track API so we can
 * set created_at from Mixpanel's $last_seen — avoids "just now" timestamps).
 */
export async function insertProfiles(profiles: ClickhouseProfileRow[]): Promise<number> {
  if (profiles.length === 0) return 0;
  const BATCH = 2000;
  let inserted = 0;
  for (let i = 0; i < profiles.length; i += BATCH) {
    await insertWithRetry('profiles', profiles.slice(i, i + BATCH));
    inserted += Math.min(BATCH, profiles.length - i);
  }
  return inserted;
}

/**
 * Total events imported so far.
 */
export async function totalImportedEvents(projectId: string): Promise<number> {
  const ch = getClickHouseClient();
  const result = await ch.query({
    query: `SELECT count() as c FROM events WHERE project_id = {projectId:String} AND sdk_name = 'mixpanel-import'`,
    query_params: { projectId },
    format: 'JSONEachRow',
  });
  const rows = await result.json() as Array<Record<string, string>>;
  return parseInt(rows[0]?.['c'] ?? '0', 10);
}

export async function closeClickHouseClient(): Promise<void> {
  if (_client) {
    await _client.close();
    _client = null;
  }
}
