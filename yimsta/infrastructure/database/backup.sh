#!/usr/bin/env bash
set -euo pipefail

BACKUP_DIR="${1:-./backups}"
TIMESTAMP="$(date +%Y%m%d_%H%M%S)"
mkdir -p "$BACKUP_DIR"

PG_USER="${POSTGRES_USER:-yimsta}"
PG_DB="${POSTGRES_DB:-yimsta}"

echo "[Yimsta Backup] Dumping PostgreSQL database..."
docker compose exec -T postgres pg_dump -U "$PG_USER" -d "$PG_DB" -Fc > "$BACKUP_DIR/yimsta_${TIMESTAMP}.dump"

echo "[Yimsta Backup] Archiving media storage volume..."
docker compose exec -T api tar -czf - -C /data . > "$BACKUP_DIR/yimsta_media_${TIMESTAMP}.tar.gz"

echo "[Yimsta Backup] Completed:"
ls -lh "$BACKUP_DIR/yimsta_${TIMESTAMP}.dump" "$BACKUP_DIR/yimsta_media_${TIMESTAMP}.tar.gz"
