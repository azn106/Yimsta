@echo off
setlocal EnableExtensions EnableDelayedExpansion
cd /d "%~dp0"
title Yimsta - Update

echo ========================================
echo             YIMSTA UPDATE
echo ========================================
echo.

echo [1/6] Checking Git, Docker and Compose...
where git >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Git for Windows is not installed or not in PATH.
  goto FAILED
)
where docker >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Docker CLI not found.
  goto FAILED
)
docker info >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Docker Desktop is not running.
  goto FAILED
)
docker compose version >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Docker Compose v2 is unavailable.
  goto FAILED
)

echo [2/6] Verifying Yimsta environment and network...
if not exist ".env" (
  echo [ERROR] .env is missing. Create it before updating.
  goto FAILED
)
findstr /r /b /c:"JWT_SECRET=." ".env" >nul
if errorlevel 1 (
  echo [ERROR] JWT_SECRET is missing or empty.
  goto FAILED
)
findstr /i /c:"JWT_SECRET=EXAMPLE_ONLY_REPLACE_WITH_YOUR_OWN_RANDOM_SECRET" ".env" >nul
if not errorlevel 1 (
  echo [ERROR] Replace the JWT_SECRET placeholder first.
  goto FAILED
)
findstr /i /c:"JWT_SECRET=change_this_to_a_long_random_secret_in_production" ".env" >nul
if not errorlevel 1 (
  echo [ERROR] The example JWT_SECRET is not safe for deployment.
  goto FAILED
)
docker network inspect cloudflared_bridge >nul 2>&1
if errorlevel 1 (
  echo [ERROR] External network cloudflared_bridge does not exist.
  goto FAILED
)

echo [3/6] Checking Git branch and local changes...
for /f "delims=" %%B in ('git branch --show-current') do set "CURRENT_BRANCH=%%B"
if not "!CURRENT_BRANCH!"=="main" (
  echo [ERROR] Current branch is "!CURRENT_BRANCH!", not main.
  goto FAILED
)
git diff --quiet
if errorlevel 1 (
  echo [ERROR] You have uncommitted tracked changes. Commit or stash them first.
  goto FAILED
)
git diff --cached --quiet
if errorlevel 1 (
  echo [ERROR] You have staged changes. Commit or unstage them first.
  goto FAILED
)

echo [4/6] Pulling latest main...
git pull --ff-only origin main
if errorlevel 1 (
  echo [ERROR] Git pull failed. Resolve Git issues and retry.
  goto FAILED
)

echo [5/6] Validating config and building Yimsta image...
docker compose -p yimsta -f compose.yaml config --quiet
if errorlevel 1 (
  echo [ERROR] Compose configuration is invalid.
  goto FAILED
)
docker compose -p yimsta -f compose.yaml build --pull
if errorlevel 1 (
  echo [ERROR] Image build failed. Existing Yimsta container was not recreated.
  goto FAILED
)

echo [6/6] Recreating only Yimsta...
docker compose -p yimsta -f compose.yaml up -d --force-recreate
if errorlevel 1 (
  echo [ERROR] Yimsta failed to start.
  docker compose -p yimsta -f compose.yaml logs --tail=100 yimsta
  goto FAILED
)

echo Waiting for Yimsta health check (up to 120 seconds)...
set /a ELAPSED=0
:HEALTH_LOOP
set "HEALTH_STATUS="
for /f "delims=" %%S in ('docker inspect --format="{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}" yimsta 2^>nul') do set "HEALTH_STATUS=%%S"
if "!HEALTH_STATUS!"=="healthy" goto HEALTHY
if "!HEALTH_STATUS!"=="unhealthy" goto HEALTH_FAILED
if !ELAPSED! GEQ 120 goto HEALTH_FAILED
timeout /t 5 /nobreak >nul
set /a ELAPSED+=5
echo Waiting... !ELAPSED!s
goto HEALTH_LOOP

:HEALTH_FAILED
echo [ERROR] Yimsta did not become healthy.
docker compose -p yimsta -f compose.yaml ps
docker compose -p yimsta -f compose.yaml logs --tail=100 yimsta
goto FAILED

:HEALTHY
echo.
echo ========================================
echo          YIMSTA UPDATE COMPLETE
echo ========================================
docker compose -p yimsta -f compose.yaml ps
echo.
pause
exit /b 0

:FAILED
echo.
echo Update stopped. Yimsta persistent data was not intentionally deleted.
echo No Yimly containers, volumes, or files were targeted.
echo.
pause
exit /b 1
