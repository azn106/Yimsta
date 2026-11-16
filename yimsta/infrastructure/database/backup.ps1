param(
  [string]$BackupDir = ".\backups"
)

$ErrorActionPreference = "Stop"
$Timestamp = Get-Date -Format "yyyyMMdd_HHmmss"
New-Item -ItemType Directory -Force -Path $BackupDir | Out-Null

$PgUser = if ($env:POSTGRES_USER) { $env:POSTGRES_USER } else { "yimsta" }
$PgDb = if ($env:POSTGRES_DB) { $env:POSTGRES_DB } else { "yimsta" }

Write-Host "[Yimsta Backup] Dumping PostgreSQL database..."
cmd /c "docker compose exec -T postgres pg_dump -U $PgUser -d $PgDb -Fc > `"$BackupDir\yimsta_$Timestamp.dump`""

Write-Host "[Yimsta Backup] Archiving media storage..."
cmd /c "docker compose exec -T api tar -czf - -C /data . > `"$BackupDir\yimsta_media_$Timestamp.tar.gz`""

Write-Host "[Yimsta Backup] Completed in $BackupDir"
