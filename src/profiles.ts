import { config } from './config.js';
import { log, setProfilesInserted } from './status.js';
import { fetchProfilePage, type MixpanelProfile } from './mixpanel.js';
import { saveCheckpoint, getCheckpoint } from './checkpoint.js';
import { sleep } from './disk.js';
import { insertProfiles, type ClickhouseProfileRow } from './clickhouse.js';

const CHECKPOINT_EVERY_N_PAGES = 10;

/** Format a Date to ClickHouse DateTime64(3): "YYYY-MM-DD HH:MM:SS.mmm" */
function toClickhouseTs(d: Date): string {
  return d.toISOString().replace('T', ' ').replace('Z', '');
}

/**
 * Parse a Mixpanel date string to a ClickHouse timestamp.
 * Mixpanel dates are ISO strings like "2024-01-15T10:30:00" (no Z, UTC implied).
 * Falls back to now() if unparseable.
 */
function parseDate(v: unknown, fallback: Date): string {
  if (!v) return toClickhouseTs(fallback);
  try {
    const d = new Date(String(v));
    if (!Number.isNaN(d.getTime())) return toClickhouseTs(d);
  } catch {}
  return toClickhouseTs(fallback);
}

function buildProfileRow(profile: MixpanelProfile): ClickhouseProfileRow | null {
  const distinctId = profile.$distinct_id;

  if (!distinctId) return null;
  // Strip $device: prefix — events table stores profile_id without it
  const id = distinctId.startsWith('$device:') ? distinctId.slice('$device:'.length) : distinctId;

  const p = profile.$properties ?? {};

  // Use $last_seen as created_at so OpenPanel sorts by most-recently-active first
  // Fall back to $created, then now
  const lastSeen = p['$last_seen'];
  const created = p['$created'];
  const now = new Date();
  const created_at = lastSeen
    ? parseDate(lastSeen, now)
    : parseDate(created, now);

  // Build properties — strip Mixpanel system keys, keep the rest
  const SKIP_KEYS = new Set(['$email', '$name', '$first_name', '$last_name', '$avatar']);
  const properties: Record<string, string> = {};
  for (const [k, v] of Object.entries(p)) {
    if (SKIP_KEYS.has(k)) continue;
    if (v == null) continue;
    const key = k.startsWith('$') ? k.slice(1) : k;
    properties[key] = typeof v === 'string' ? v : JSON.stringify(v);
  }

  // Always store both original created and last_seen for reference
  if (created) properties['__mp_created'] = String(created);
  if (lastSeen) properties['__mp_last_seen'] = String(lastSeen);

  return {
    id,
    is_external: true,
    first_name: String(p['$first_name'] || ''),
    last_name: String(p['$last_name'] || ''),
    email: String(p['$email'] || ''),
    avatar: String(p['$avatar'] || p['$avatar_url'] || ''),
    properties,
    project_id: config.openpanel.projectId,
    created_at,
  };
}

export async function importProfiles(): Promise<void> {
  const cp = getCheckpoint();
  if (cp.profilesDone) {
    log(`Profiles already imported (${cp.profilesTotalImported.toLocaleString()} total). Skipping.`);
    return;
  }

  log('Starting profile import from Mixpanel People (direct ClickHouse insert) …');

  let sessionId: string | null | undefined = cp.profilesLastSessionId ?? undefined;
  let page = sessionId ? 1 : 0;
  let totalImported = cp.profilesTotalImported;
  let pagesThisRun = 0;

  while (true) {
    const engagePage = await fetchProfilePage(sessionId, page);

    if (!engagePage.results || engagePage.results.length === 0) break;

    // Sort this page by $last_seen DESC so most-recently-active users land first
    const sorted = [...engagePage.results].sort((a, b) => {
      const ta = new Date(String(a.$properties?.['$last_seen'] ?? 0)).getTime();
      const tb = new Date(String(b.$properties?.['$last_seen'] ?? 0)).getTime();
      return tb - ta;
    });

    const rows = sorted
      .map(buildProfileRow)
      .filter((r): r is ClickhouseProfileRow => r !== null);

    if (rows.length > 0) {
      await insertProfiles(rows);
    }

    totalImported += engagePage.results.length;
    setProfilesInserted(totalImported);
    sessionId = engagePage.session_id;
    pagesThisRun++;

    log(`Profiles: page ${page + 1}, batch ${engagePage.results.length} (${rows.length} inserted), total ${totalImported.toLocaleString()} / ~${engagePage.total?.toLocaleString() ?? '?'}`);

    if (pagesThisRun % CHECKPOINT_EVERY_N_PAGES === 0) {
      await saveCheckpoint({
        profilesLastSessionId: sessionId ?? null,
        profilesTotalImported: totalImported,
      });
    }

    if (!sessionId || engagePage.results.length < 1000) break;
    page++;
    await sleep(100);
  }

  await saveCheckpoint({
    profilesDone: true,
    profilesLastSessionId: null,
    profilesTotalImported: totalImported,
  });

  log(`Profile import complete: ${totalImported.toLocaleString()} profiles imported.`);
}
