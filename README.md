# Mixpanel → OpenPanel Migration

Scripts for migrating Mixpanel data (events + user profiles) to a self-hosted OpenPanel instance.

## What It Does

- **Profiles** — Fetches all Mixpanel People profiles via the Engage API and inserts them directly into ClickHouse with correct historical timestamps (`$last_seen` as `created_at`)
- **Events** — Use OpenPanel's built-in Mixpanel importer (Dashboard → Settings → Imports) for events; this script handles profiles only
- **Checkpoint-based** — Safe to stop and restart at any time, never loses progress
- **Auto-pause** — Pauses automatically when disk space is low, resumes when space is available
- **Monitoring** — Live dashboard on port 4000 (migration status) and port 4001 (system vitals + script control)

## Setup

```bash
npm install
cp .env.example .env
# Fill in .env with your credentials
```

### Required env vars

```env
# Mixpanel — Service Account (recommended) or API Secret
MIXPANEL_PROJECT_ID=your_project_id
MIXPANEL_SERVICE_ACCOUNT=serviceaccount.xxx.mp-service-account
MIXPANEL_SERVICE_SECRET=your_service_secret

# OpenPanel
OPENPANEL_PROJECT_ID=your_project_id
OPENPANEL_CLIENT_ID=your_client_id
OPENPANEL_CLIENT_SECRET=your_client_secret
OPENPANEL_API_URL=http://localhost:3333

# ClickHouse (direct insert)
CLICKHOUSE_URL=http://localhost:8123
CLICKHOUSE_USER=default
CLICKHOUSE_PASSWORD=
CLICKHOUSE_DB=openpanel

# Date range to import
START_DATE=2022-01-01
END_DATE=2026-06-15
```

## Usage

```bash
# Import user profiles
nohup npm run profiles > profiles.log 2>&1 &

# Full migration (profiles + events via ClickHouse direct insert)
nohup npm run migrate > migrate.log 2>&1 &

# Monitoring dashboard — http://localhost:4000
npm run dashboard

# System vitals + script control — http://localhost:4001
npm run vitals
```

## Pause / Resume

```bash
touch /path/to/migration/PAUSE   # pause
rm /path/to/migration/PAUSE      # resume
```

The script also auto-pauses when free disk drops below `DISK_PAUSE_THRESHOLD_GB` (default 20GB) and auto-resumes when space is available.

## Documentation

- [OPENPANEL_SETUP.md](./OPENPANEL_SETUP.md) — Full self-hosted OpenPanel setup runbook (GCP, Cloudflare, Docker, ClickHouse memory limits, swap)
- [MIGRATION_CONTEXT.md](./MIGRATION_CONTEXT.md) — Architecture decisions, OpenPanel internals, troubleshooting reference

## Project Structure

```
src/
├── migrate.ts          # Main orchestrator
├── profiles.ts         # Mixpanel People → ClickHouse profiles
├── mixpanel.ts         # Mixpanel API client (export + engage)
├── transform.ts        # Event field mapping
├── sessions.ts         # Session reconstruction (30-min timeout)
├── clickhouse.ts       # ClickHouse insert functions
├── checkpoint.ts       # Atomic progress tracking
├── status.ts           # Live status for dashboard
├── disk.ts             # Disk monitoring + auto-pause
├── server.ts           # Migration dashboard (port 4000)
└── vitals-server.ts    # System vitals dashboard (port 4001)
dashboard/
├── index.html          # Migration monitoring UI
└── vitals.html         # Vitals + script control UI
```

## Notes

- Profiles are inserted with `$last_seen` as `created_at` so OpenPanel's profile list shows most-recently-active users first
- `$device:` anonymous Mixpanel profiles are included with the prefix stripped to match event `profile_id` values
- Mixpanel Service Account auth: `Basic base64(username:secret)` — different from legacy API Secret which uses `Basic base64(:secret)`
