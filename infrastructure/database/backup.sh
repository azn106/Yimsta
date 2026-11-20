#!/usr/bin/env bash
set -euo pipefail

BACKUP_DIR="${1:-./backups}"
TIMESTAMP="$(date +%Y%m%d_%H%M%S)"
mkdir -p "$BACKUP_DIR"

PG_USER="${POSTGRES_USER:-yimsta}"
PG_DB="${POSTGRES_DB:-yimsta}"

RUNNING_SERVICES="$(docker compose ps --status running --services || true)"
API_WAS_RUNNING=false
WORKER_WAS_RUNNING=false
if printf '%s\n' "$RUNNING_SERVICES" | grep -Fxq api; then API_WAS_RUNNING=true; fi
if printf '%s\n' "$RUNNING_SERVICES" | grep -Fxq worker; then WORKER_WAS_RUNNING=true; fi

restore_services() {
  if [ "$API_WAS_RUNNING" = true ]; then docker compose start api; fi
  if [ "$WORKER_WAS_RUNNING" = true ]; then docker compose start worker; fi
}
trap restore_services EXIT

echo "[Yimsta Backup] Stopping API and worker to take a consistent database/media snapshot..."
docker compose stop --timeout 1800 worker api

echo "[Yimsta Backup] Dumping PostgreSQL database..."
docker compose exec -T postgres pg_dump -U "$PG_USER" -d "$PG_DB" -Fc > "$BACKUP_DIR/yimsta_${TIMESTAMP}.dump"

echo "[Yimsta Backup] Archiving media storage volume..."
docker compose run --rm -T --no-deps --entrypoint tar api -czf - -C /data . > "$BACKUP_DIR/yimsta_media_${TIMESTAMP}.tar.gz"

echo "[Yimsta Backup] Completed:"
ls -lh "$BACKUP_DIR/yimsta_${TIMESTAMP}.dump" "$BACKUP_DIR/yimsta_media_${TIMESTAMP}.tar.gz"
