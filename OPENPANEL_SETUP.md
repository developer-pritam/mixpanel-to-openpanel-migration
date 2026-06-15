# OpenPanel Self-Hosted Setup Runbook

## Machine
- **Provider**: GCP VM (Debian 12 Bookworm)
- **Specs**: 4 vCPU, 16GB RAM, 200GB disk
- **Domain**: openpanel.pingolearn.app (Cloudflare SSL termination)
- **OpenPanel repo**: `/home/pritam/openpanel/self-hosting/`
- **Migration scripts**: `/home/pritam/migration/`

---

## 1. Install Prerequisites

```bash
# Docker
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker $USER   # then re-login

# Node.js 22
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo bash -
sudo apt install -y nodejs
```

---

## 2. Add Swap (CRITICAL — prevents OOM crashes)

Do this before starting anything else. Without swap, heavy ClickHouse queries crash the entire VM (SSH stops responding).

```bash
sudo fallocate -l 8G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
```

---

## 3. Clone and Configure OpenPanel

```bash
git clone https://github.com/Openpanel-dev/openpanel.git
cd openpanel/self-hosting
```

Edit `.env`:

```env
NODE_ENV="production"
SELF_HOSTED="true"
BATCH_SIZE="5000"
BATCH_INTERVAL="10000"
ALLOW_REGISTRATION="true"
ALLOW_INVITATION="true"
REDIS_URL="redis://op-kv:6379"
CLICKHOUSE_URL="http://op-ch:8123/openpanel"
DATABASE_URL="postgresql://postgres:postgres@op-db:5432/postgres?schema=public"
DATABASE_URL_DIRECT="postgresql://postgres:postgres@op-db:5432/postgres?schema=public"
DASHBOARD_URL="https://openpanel.pingolearn.app"
API_URL="https://openpanel.pingolearn.app/api"
COOKIE_SECRET="<random 32-char string>"
RESEND_API_KEY="re_..."
EMAIL_SENDER="you@yourdomain.app"
```

---

## 4. Caddy — Cloudflare SSL (no Let's Encrypt)

Cloudflare handles SSL termination. Caddy must use `http://` prefix (NOT `https://`) to avoid triggering its own certificate management.

`caddy/Caddyfile`:

```
http://openpanel.pingolearn.app {
    encode gzip
    handle_path /api* {
        reverse_proxy op-api:3000
    }
    reverse_proxy /* op-dashboard:3000
}
```

**Important**: The `.env` still uses `https://` URLs (so the app generates correct public links). Only Caddy's listener is `http://`.

---

## 5. ClickHouse — Memory Limits

Without limits, a single dashboard query (e.g. pie chart breakdown) can consume all RAM and crash the VM.

`clickhouse/clickhouse-config.xml` — add inside `<clickhouse>`:

```xml
<!-- Scale with dataset: 10GB for 120M events, increase for 800M+ -->
<max_server_memory_usage>10737418240</max_server_memory_usage>
<max_server_memory_usage_to_ram_ratio>0</max_server_memory_usage_to_ram_ratio>
```

`clickhouse/clickhouse-user-config.xml` — add inside `<default>` profile:

```xml
<!-- Per-query cap: 8GB for 120M events. Heavy queries get an error, not a VM crash -->
<max_memory_usage>8589934592</max_memory_usage>
<!-- Kill queries running over 120s -->
<max_execution_time>120</max_execution_time>
<max_concurrent_queries_for_user>10</max_concurrent_queries_for_user>
```

Scale these up as event count grows:

| Events   | max_memory_usage | max_server_memory_usage |
|----------|-----------------|------------------------|
| ~34M     | 4GB             | 6GB                    |
| ~120M    | 8GB             | 10GB                   |
| ~400M    | 10GB            | 12GB                   |
| ~800M    | 12GB            | 14GB                   |

---

## 6. docker-compose.yml Changes (vs default template)

Two additions needed beyond the default template:

```yaml
# 1. Expose ClickHouse to host (for direct migration inserts)
op-ch:
  ports:
    - "127.0.0.1:8123:8123"

# 2. Expose API to host (for migration profile identify calls)
op-api:
  ports:
    - "127.0.0.1:3333:3000"
```

---

## 7. Start OpenPanel

```bash
cd /home/pritam/openpanel/self-hosting
docker compose up -d
docker compose ps   # all should be healthy within ~60s
```

Create your account at `https://openpanel.pingolearn.app` (registration must be enabled in .env first).

---

## 8. Migration Scripts Setup

```bash
cd /home/pritam/migration
npm install
```

Edit `.env`:

```env
# Mixpanel — use Service Account (not legacy API Secret)
MIXPANEL_PROJECT_ID=your_project_id
MIXPANEL_SERVICE_ACCOUNT=serviceaccount.xxx.mp-service-account
MIXPANEL_SERVICE_SECRET=your_service_secret

# OpenPanel project credentials (from dashboard → project settings)
OPENPANEL_PROJECT_ID=your_project_id
OPENPANEL_CLIENT_ID=your_client_id
OPENPANEL_CLIENT_SECRET=your_client_secret
OPENPANEL_API_URL=http://localhost:3333

# ClickHouse (direct insert — bypasses API for speed)
CLICKHOUSE_URL=http://localhost:8123
CLICKHOUSE_USER=default
CLICKHOUSE_PASSWORD=
CLICKHOUSE_DB=openpanel

# Import range (endDate = today, startDate = oldest data)
START_DATE=2022-01-01
END_DATE=2026-06-15

DISK_PAUSE_THRESHOLD_GB=20
TEMP_DIR=./temp
DASHBOARD_PORT=4000
```

---

## 9. Run Migration

```bash
cd /home/pritam/migration

# Profiles (Mixpanel People → OpenPanel profiles, direct ClickHouse insert)
nohup npm run profiles > profiles.log 2>&1 &

# Events (use OpenPanel's built-in Mixpanel importer in the dashboard)
# Dashboard → Settings → Imports → Mixpanel
# Built-in importer handles events only. Profiles need the script above.

# Vitals + script control dashboard (port 4001)
nohup npm run vitals > vitals.log 2>&1 &
```

Monitor:
```bash
tail -f /home/pritam/migration/profiles.log

# ClickHouse event count
curl -s 'http://localhost:8123/' -H 'Content-Type: text/plain' \
  --data "SELECT count() FROM openpanel.events WHERE project_id = 'YOUR_PROJECT_ID' FORMAT JSON"

# ClickHouse profile count
curl -s 'http://localhost:8123/' -H 'Content-Type: text/plain' \
  --data "SELECT count() FROM openpanel.profiles WHERE project_id = 'YOUR_PROJECT_ID' FORMAT JSON"
```

---

## 10. Common Issues & Fixes

### VM crashes when opening pie chart / event breakdown
ClickHouse query consumes all RAM → OOM kills SSH daemon.
- **Fix 1**: Add swap (step 2 above)
- **Fix 2**: Set ClickHouse memory limits (step 5 above)
- **Restart ClickHouse after config changes**: `docker compose restart op-ch`

### OpenPanel users show as "Anonymous"
Built-in Mixpanel importer only imports events, not profiles.
- **Fix**: Run `npm run profiles` from `/home/pritam/migration`

### Profile "last seen" shows as "just now"
OpenPanel's HTTP `/track` identify API always sets `created_at = now()`.
- **Fix**: Use direct ClickHouse insert (already done in migration scripts) with Mixpanel's `$last_seen` as `created_at`

### API not reachable from migration script ("fetch failed")
`op-api` container doesn't expose its port to the host by default.
- **Fix**: Add `ports: - "127.0.0.1:3333:3000"` to `op-api` in docker-compose.yml, then `docker compose up -d op-api`

### ClickHouse not reachable from migration script
Same issue — ClickHouse port not exposed to host.
- **Fix**: Add `ports: - "127.0.0.1:8123:8123"` to `op-ch` in docker-compose.yml, then `docker compose up -d op-ch`

### Migration script "fetch failed" for all profiles
Port mapping was missing when script ran. Fix ports as above, reset checkpoint:
```bash
node --import tsx/esm -e "
import { loadCheckpoint, saveCheckpoint } from './src/checkpoint.js';
await loadCheckpoint();
await saveCheckpoint({ profilesDone: false, profilesLastSessionId: null, profilesTotalImported: 0 });
"
```

### Pause migration
```bash
touch /home/pritam/migration/PAUSE     # pause
rm /home/pritam/migration/PAUSE        # resume
```

### Script auto-pauses on low disk
Pauses when free disk < 20GB (configurable via `DISK_PAUSE_THRESHOLD_GB`). Expand disk then it auto-resumes.

---

## 11. Useful Commands

```bash
# OpenPanel status
cd /home/pritam/openpanel/self-hosting
docker compose ps

# Restart everything
docker compose restart

# Restart specific service
docker compose restart op-ch      # ClickHouse
docker compose restart op-api     # API
docker compose restart op-worker  # Worker (runs import jobs, profile flushes)

# View logs
docker compose logs op-api --tail=50 -f
docker compose logs op-worker --tail=50 -f
docker compose logs op-ch --tail=20

# ClickHouse CLI
docker exec -it self-hosting-op-ch-1 clickhouse-client

# Check memory
free -h

# Check disk
df -h /

# Check swap
swapon --show
```
