param(
  [Parameter(Mandatory=$true)][string]$DumpFile,
  [string]$MediaArchive = ""
)

$ErrorActionPreference = "Stop"
$PgUser = if ($env:POSTGRES_USER) { $env:POSTGRES_USER } else { "yimsta" }
$PgDb = if ($env:POSTGRES_DB) { $env:POSTGRES_DB } else { "yimsta" }

Write-Host "[Yimsta Restore] Stopping api & worker before restore..."
docker compose stop --timeout 1800 worker api
if ($LASTEXITCODE -ne 0) { throw "Unable to stop api/worker before restore" }

Write-Host "[Yimsta Restore] WARNING: replacing the contents of PostgreSQL database $PgDb..."
Write-Host "[Yimsta Restore] Restoring PostgreSQL from $DumpFile..."
cmd /c "type `"$DumpFile`" | docker compose exec -T postgres pg_restore -U $PgUser -d $PgDb --clean --if-exists --no-owner --no-privileges --exit-on-error --single-transaction"
if ($LASTEXITCODE -ne 0) { throw "PostgreSQL restore failed with exit code $LASTEXITCODE" }

if ($MediaArchive -and (Test-Path $MediaArchive)) {
  Write-Host "[Yimsta Restore] Restoring media archive from $MediaArchive..."
  cmd /c "type `"$MediaArchive`" | docker compose run --rm -T --no-deps --entrypoint tar api -xzf - -C /data"
  if ($LASTEXITCODE -ne 0) { throw "Media restore failed with exit code $LASTEXITCODE" }
}

Write-Host "[Yimsta Restore] Restarting api & worker..."
docker compose start api worker
