param(
  [Parameter(Mandatory=$true)][string]$DumpFile,
  [string]$MediaArchive = ""
)

$ErrorActionPreference = "Stop"
$PgUser = if ($env:POSTGRES_USER) { $env:POSTGRES_USER } else { "yimsta" }
$PgDb = if ($env:POSTGRES_DB) { $env:POSTGRES_DB } else { "yimsta" }

Write-Host "[Yimsta Restore] Restoring PostgreSQL from $DumpFile..."
cmd /c "type `"$DumpFile`" | docker compose exec -T postgres pg_restore -U $PgUser -d $PgDb --clean --if-exists"

if ($MediaArchive -and (Test-Path $MediaArchive)) {
  Write-Host "[Yimsta Restore] Restoring media archive from $MediaArchive..."
  cmd /c "type `"$MediaArchive`" | docker compose exec -T api tar -xzf - -C /data"
}

Write-Host "[Yimsta Restore] Restarting api & worker..."
docker compose restart api worker
