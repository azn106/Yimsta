#!/usr/bin/env bash
set -euo pipefail

DUMP_FILE="${1:?Usage: restore.sh <path-to-dump> [path-to-media-tar.gz]}"
MEDIA_ARCHIVE="${2:-}"
PG_USER="${POSTGRES_USER:-yimsta}"
PG_DB="${POSTGRES_DB:-yimsta}"

echo "[Yimsta Restore] Stopping api & worker before restore..."
docker compose stop --timeout 1800 worker api

echo "[Yimsta Restore] WARNING: replacing the contents of PostgreSQL database $PG_DB..."
echo "[Yimsta Restore] Restoring PostgreSQL from $DUMP_FILE..."
cat "$DUMP_FILE" | docker compose exec -T postgres pg_restore -U "$PG_USER" -d "$PG_DB" --clean --if-exists --no-owner --no-privileges --exit-on-error --single-transaction

if [ -n "$MEDIA_ARCHIVE" ] && [ -f "$MEDIA_ARCHIVE" ]; then
  echo "[Yimsta Restore] Restoring media archive from $MEDIA_ARCHIVE..."
  cat "$MEDIA_ARCHIVE" | docker compose run --rm -T --no-deps --entrypoint tar api -xzf - -C /data
fi

echo "[Yimsta Restore] Restore completed. Starting api & worker to trigger media reconciliation..."
docker compose start api worker
