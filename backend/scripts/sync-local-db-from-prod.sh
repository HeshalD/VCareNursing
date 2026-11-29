#!/usr/bin/env bash
# Replace the local VCareNursing database with a fresh copy of production.
#
# Flow (local DB is never touched until the new copy is fully restored):
#   1. pg_dump prod (RDS) on the EC2 host, scp the dump down, delete it remotely
#   2. pg_restore into a scratch DB  <DB_NAME>_sync
#   3. sanity-check the scratch DB
#   4. swap:  <DB_NAME>_prev  <- dropped
#             <DB_NAME>       -> <DB_NAME>_prev   (yesterday's copy, kept as a fallback)
#             <DB_NAME>_sync  -> <DB_NAME>
#   5. run `node migrate.js` so uncommitted local schema changes are re-applied
#
# Read-only against production. Run from Git Bash; scheduled nightly by
# scripts/register-db-sync-task.ps1. Log + dumps: D:\Projects\VCareDBSync
set -euo pipefail

KEY="/d/Projects/VCareDocumentation/AWS/EC2/vcarenursing-key.pem"
REMOTE="ubuntu@13.63.182.241"
PGBIN="/c/Program Files/PostgreSQL/16/bin"
WORK="/d/Projects/VCareDBSync"
KEEP_DUMPS=7

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKEND_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ENV_FILE="$BACKEND_DIR/.env"

mkdir -p "$WORK"
LOG="$WORK/sync.log"
if [[ "${1:-}" != "--stdout" ]]; then exec >>"$LOG" 2>&1; fi

log() { echo "[$(date '+%F %T')] $*"; }
trap 'log "FAILED (line $LINENO) - local database left unchanged unless the swap step already ran"' ERR

envval() { grep -E "^$1=" "$ENV_FILE" | head -1 | cut -d= -f2- | tr -d '\r'; }
export PGHOST="$(envval DB_HOST)" PGPORT="$(envval DB_PORT)" PGUSER="$(envval DB_USER)" PGPASSWORD="$(envval DB_PASSWORD)"
DB="$(envval DB_NAME)"
SYNC_DB="${DB}_sync"
PREV_DB="${DB}_prev"
psql_admin() { "$PGBIN/psql" -d postgres -v ON_ERROR_STOP=1 -qAt "$@"; }

SSH_OPTS=(-i "$KEY" -o BatchMode=yes -o ConnectTimeout=30 -o ServerAliveInterval=30)
REMOTE_DUMP=".vcare_local_sync.dump"
LOCAL_DUMP="$WORK/prod_$(date +%Y%m%d_%H%M).dump"

log "=== sync start ==="

# 1. Dump production on the EC2 host (it has the RDS creds + network access).
log "dumping production database on EC2"
ssh "${SSH_OPTS[@]}" "$REMOTE" 'set -e
umask 077
cd /home/ubuntu/VCareNursing/backend
g(){ grep -E "^$1=" .env | head -1 | cut -d= -f2- | tr -d "\r"; }
PGPASSWORD="$(g DB_PASSWORD)" PGSSLMODE=require pg_dump -h "$(g DB_HOST)" -p "$(g DB_PORT)" -U "$(g DB_USER)" -d "$(g DB_NAME)" -Fc --no-owner --no-acl -f ~/'"$REMOTE_DUMP"

log "downloading dump"
scp -q "${SSH_OPTS[@]}" "$REMOTE:$REMOTE_DUMP" "$LOCAL_DUMP"
ssh "${SSH_OPTS[@]}" "$REMOTE" "rm -f ~/$REMOTE_DUMP"
log "dump saved: $LOCAL_DUMP ($(du -h "$LOCAL_DUMP" | cut -f1))"

# 2. Restore into a scratch database.
log "restoring into $SYNC_DB"
psql_admin -c "DROP DATABASE IF EXISTS \"$SYNC_DB\" WITH (FORCE);"
psql_admin -c "CREATE DATABASE \"$SYNC_DB\";"
"$PGBIN/pg_restore" -d "$SYNC_DB" --no-owner --no-acl --exit-on-error "$LOCAL_DUMP"

# 3. Sanity check before touching the real local DB.
BOOKINGS="$("$PGBIN/psql" -d "$SYNC_DB" -qAt -c "SELECT count(*) FROM bookings;")"
USERS="$("$PGBIN/psql" -d "$SYNC_DB" -qAt -c "SELECT count(*) FROM users;" 2>/dev/null || echo '?')"
if [[ ! "$BOOKINGS" =~ ^[0-9]+$ ]] || (( BOOKINGS == 0 )); then
  log "sanity check failed (bookings=$BOOKINGS) - aborting, local DB unchanged"
  exit 1
fi
log "restored OK: bookings=$BOOKINGS users=$USERS"

# 4. Swap. WITH (FORCE) kicks any open connections (e.g. a running dev backend;
#    its pg pool reconnects on the next query).
log "swapping databases ($DB -> $PREV_DB, $SYNC_DB -> $DB)"
psql_admin -c "DROP DATABASE IF EXISTS \"$PREV_DB\" WITH (FORCE);"
if [[ "$(psql_admin -c "SELECT 1 FROM pg_database WHERE datname = '$DB';")" == "1" ]]; then
  psql_admin -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '$DB' AND pid <> pg_backend_pid();" >/dev/null
  psql_admin -c "ALTER DATABASE \"$DB\" RENAME TO \"$PREV_DB\";"
fi
psql_admin -c "ALTER DATABASE \"$SYNC_DB\" RENAME TO \"$DB\";"
log "swap done"

# 5. Re-apply local (possibly not-yet-deployed) schema changes.
if command -v node >/dev/null 2>&1; then
  log "running migrate.js"
  if (cd "$BACKEND_DIR" && node migrate.js); then log "migrations OK"; else log "WARNING: migrate.js failed - DB is a plain prod copy"; fi
else
  log "WARNING: node not on PATH - skipped migrate.js"
fi

# Prune old dumps.
ls -1t "$WORK"/prod_*.dump 2>/dev/null | tail -n +$((KEEP_DUMPS + 1)) | xargs -r rm -f
log "=== sync complete ==="
