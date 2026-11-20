param(
  [string]$BackupDir = ".\backups"
)

$ErrorActionPreference = "Stop"
$Timestamp = Get-Date -Format "yyyyMMdd_HHmmss"
New-Item -ItemType Directory -Force -Path $BackupDir | Out-Null

$PgUser = if ($env:POSTGRES_USER) { $env:POSTGRES_USER } else { "yimsta" }
$PgDb = if ($env:POSTGRES_DB) { $env:POSTGRES_DB } else { "yimsta" }
$RunningServices = @(docker compose ps --status running --services)
if ($LASTEXITCODE -ne 0) { throw "Unable to inspect running Compose services" }
$ApiWasRunning = $RunningServices -contains "api"
$WorkerWasRunning = $RunningServices -contains "worker"

try {
  Write-Host "[Yimsta Backup] Stopping API and worker for a consistent database/media snapshot..."
  docker compose stop --timeout 1800 worker api
  if ($LASTEXITCODE -ne 0) { throw "Unable to stop API and worker" }

  Write-Host "[Yimsta Backup] Dumping PostgreSQL database..."
  cmd /c "docker compose exec -T postgres pg_dump -U $PgUser -d $PgDb -Fc > `"$BackupDir\yimsta_$Timestamp.dump`""
  if ($LASTEXITCODE -ne 0) { throw "PostgreSQL backup failed with exit code $LASTEXITCODE" }

  Write-Host "[Yimsta Backup] Archiving media storage volume..."
  cmd /c "docker compose run --rm -T --no-deps --entrypoint tar api -czf - -C /data . > `"$BackupDir\yimsta_media_$Timestamp.tar.gz`""
  if ($LASTEXITCODE -ne 0) { throw "Media backup failed with exit code $LASTEXITCODE" }

  Write-Host "[Yimsta Backup] Completed in $BackupDir"
}
finally {
  if ($ApiWasRunning) {
    docker compose start api
    if ($LASTEXITCODE -ne 0) { Write-Warning "Could not restart API after backup." }
  }
  if ($WorkerWasRunning) {
    docker compose start worker
    if ($LASTEXITCODE -ne 0) { Write-Warning "Could not restart worker after backup." }
  }
}
