# Mixpanel → OpenPanel Migration — Context & Architecture

## What Was Done

Migrated Pingolearn's Mixpanel data (~800M events total, 3-4 years) to a self-hosted OpenPanel instance for evaluation.

### Import Strategy
- **Events**: Used OpenPanel's built-in Mixpanel importer (Dashboard → Settings → Imports → Mixpanel). Imports events only, not profiles. Has 5-phase pipeline with day-level resume.
- **Profiles**: Custom script (`/home/pritam/migration`) — inserts directly into ClickHouse, bypasses HTTP API.
- **Order**: Events for most recent month first, then older months. Profiles sorted by `$last_seen` DESC so recently-active users appear first.

---

## Migration Script Architecture

**Location**: `/home/pritam/migration/`

| File | Purpose |
|------|---------|
| `src/migrate.ts` | Main orchestrator — events + profiles |
| `src/profiles.ts` | Mixpanel People API → ClickHouse profiles (direct insert) |
| `src/mixpanel.ts` | Mixpanel API client (export + engage) |
| `src/transform.ts` | Mixpanel event → OpenPanel event field mapping |
| `src/sessions.ts` | Session reconstruction (30-min inactivity = new session) |
| `src/clickhouse.ts` | ClickHouse insert functions (events, sessions, profiles) |
| `src/checkpoint.ts` | Atomic checkpoint (never loses progress on restart) |
| `src/status.ts` | Writes status.json for monitoring dashboard |
| `src/disk.ts` | Disk space monitoring + auto-pause |
| `src/server.ts` | Migration monitoring dashboard (port 4000) |
| `src/vitals-server.ts` | System vitals + script control dashboard (port 4001) |
| `dashboard/index.html` | Migration monitoring UI |
| `dashboard/vitals.html` | Vitals dashboard UI |

### npm scripts
```bash
npm run migrate    # Full migration (profiles + events)
npm run profiles   # Profiles only (--profiles-only flag)
npm run dashboard  # Migration dashboard on port 4000
npm run vitals     # Vitals dashboard on port 4001
```

---

## Key Design Decisions

### Profiles: Direct ClickHouse Insert (not HTTP API)
OpenPanel's HTTP `/track` identify endpoint stores profiles through a Redis buffer → worker flush pipeline. Two problems:
1. `upsertProfile` always sets `created_at = now()` — so all profiles show "last seen: just now"
2. The buffer had reliability issues (only 1 profile ended up in ClickHouse after 59K HTTP calls)

**Fix**: `src/profiles.ts` inserts directly into `openpanel.profiles` via `@clickhouse/client`. Sets `created_at` from Mixpanel's `$last_seen` so the OpenPanel profiles list sorts by most-recently-active users first.

### `$device:` Profiles
Mixpanel creates anonymous profiles for every device before login, stored as `$distinct_id = "$device:UUID"`. These are included in the import with the `$device:` prefix stripped from the ID (to match how event `profile_id` is stored — OpenPanel also strips this prefix).

### Mixpanel Auth: Service Account vs API Secret
Pingolearn uses Service Account credentials (not legacy API Secret). The auth header is:
- Service Account: `Basic base64(username:secret)`
- Legacy: `Basic base64(:apiSecret)` (empty username)

Configured via `.env`:
```
MIXPANEL_SERVICE_ACCOUNT=serviceaccount.xxx.mp-service-account
MIXPANEL_SERVICE_SECRET=your_service_secret
```

### Timestamp Handling
- Mixpanel event `time` field: Unix seconds → multiply by 1000 for JavaScript Date
- Mixpanel `$last_seen` / `$created`: ISO strings (UTC implied, no Z suffix)
- ClickHouse `DateTime64(3)`: expects `"YYYY-MM-DD HH:MM:SS.mmm"` format
- OpenPanel's `formatClickhouseDate()` outputs `"YYYY-MM-DD HH:MM:SS"` (no ms, fine for DateTime64)

### Session Reconstruction
The built-in Mixpanel importer generates sessions in SQL after import (5-phase pipeline). Custom scripts reconstruct manually: sort by (device_id, created_at), 30-min gap = new session, inject `session_start` (1s before first event) and `session_end` (1s after last event).

---

## OpenPanel Internals

### Three Databases
| DB | Purpose |
|----|---------|
| PostgreSQL | Users, orgs, projects, dashboards, import job records |
| ClickHouse | All analytics events, sessions, profiles |
| Redis | Job queues (BullMQ), profile buffer, rate limiting, caching |

### Profile Storage Flow (HTTP API path)
```
HTTP POST /track (identify)
  → handleIdentify() in track.controller.ts
  → upsertProfile() in profile.service.ts
  → profileBuffer.add() → Redis "profile-buffer" list + "profile-cache:*" hash
  → flushProfiles cron job (every 10s) → ClickHouse profiles table
```

**Gotcha**: If two workers run simultaneously they can race on `LRANGE` + `LTRIM` and lose profiles. Direct ClickHouse insert bypasses this entirely.

### Import Pipeline (built-in importer)
5 phases, visible in Dashboard → Settings → Imports:
1. **loading** — fetches from Mixpanel, inserts into `events_imports` staging table
2. **generating_session_ids** — SQL generates session IDs per-day
3. **creating_sessions** — SQL creates session_start/session_end events
4. **moving** — moves from `events_imports` to production `events` table (events become visible here)
5. **backfilling_sessions** — updates profile_id backfill for recent sessions

Resume: checkpoint stored in PostgreSQL `imports` table (`currentStep`, `currentBatch` = date string).

### "Last Seen" on Profile Pages
Computed dynamically, NOT stored:
```sql
SELECT max(created_at) as lastSeen FROM events 
WHERE profile_id = '...' AND project_id = '...'
```
So it reflects actual event timestamps, not profile import time.

---

## ClickHouse Table Notes

### events
- Engine: `ReplacingMergeTree`
- Partition: `toYYYYMM(created_at)`
- Key fields: `id`, `name`, `profile_id`, `device_id`, `session_id`, `project_id`, `created_at`, `sdk_name`
- Migration events tagged: `sdk_name = 'mixpanel-import'` (custom script) or `sdk_name = 'mixpanel (web)'` etc. (built-in importer)

### profiles
- Engine: `ReplacingMergeTree(created_at)` — keeps row with highest `created_at` per `(project_id, id)`
- Partition: `toYYYYMM(created_at)`
- **Important**: Partition by `created_at` means if you insert profiles with historical `created_at` values, they land in historical partitions (correct behavior)

### sessions
- Engine: `ReplacingMergeTree`

---

## Data Counts (as of June 2026)

| Type | Count | Notes |
|------|-------|-------|
| Events in ClickHouse | ~34M | 1 month imported (Apr–Jun 2026) via built-in importer |
| Profiles in ClickHouse | ~2.9M | All Mixpanel People profiles incl. device profiles |
| Mixpanel total events | ~800M | 3-4 years — rest to be imported |

---

## Troubleshooting Quick Reference

| Symptom | Cause | Fix |
|---------|-------|-----|
| VM crash on pie chart | ClickHouse OOM, no memory limit | Set `max_memory_usage` in user-config.xml, add swap |
| Users show as Anonymous | Profiles not imported | Run `npm run profiles` |
| "last seen" shows today | HTTP API sets `created_at=now()` | Direct ClickHouse insert (already fixed) |
| Migration "fetch failed" | API port not exposed | Add `ports: 127.0.0.1:3333:3000` to op-api in docker-compose |
| Profiles script paused | PAUSE flag or low disk | `rm PAUSE` or expand disk |
| Very few profiles inserted per page | `$device:` anonymous profiles being skipped | Expected — now included with prefix stripped |

---

## Environment Files

| File | Purpose |
|------|---------|
| `/home/pritam/openpanel/self-hosting/.env` | OpenPanel Docker services config |
| `/home/pritam/migration/.env` | Migration script config (Mixpanel + OpenPanel creds) |
| `/home/pritam/migration/checkpoint.json` | Migration progress (never delete — loses resume point) |
| `/home/pritam/migration/status.json` | Live status for monitoring dashboard |
| `/home/pritam/migration/PAUSE` | Create this file to pause migration, delete to resume |
