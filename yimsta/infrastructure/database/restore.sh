#!/usr/bin/env bash
set -euo pipefail

DUMP_FILE="${1:?Usage: restore.sh <path-to-dump> [path-to-media-tar.gz]}"
MEDIA_ARCHIVE="${2:-}"
PG_USER="${POSTGRES_USER:-yimsta}"
PG_DB="${POSTGRES_DB:-yimsta}"

echo "[Yimsta Restore] Restoring PostgreSQL from $DUMP_FILE..."
cat "$DUMP_FILE" | docker compose exec -T postgres pg_restore -U "$PG_USER" -d "$PG_DB" --clean --if-exists

if [ -n "$MEDIA_ARCHIVE" ] && [ -f "$MEDIA_ARCHIVE" ]; then
  echo "[Yimsta Restore] Restoring media archive from $MEDIA_ARCHIVE..."
  cat "$MEDIA_ARCHIVE" | docker compose exec -T api tar -xzf - -C /data
fi

echo "[Yimsta Restore] Restore completed. Restarting api & worker to trigger media reconciliation..."
docker compose restart api worker
