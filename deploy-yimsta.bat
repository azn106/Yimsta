@echo off
setlocal EnableExtensions EnableDelayedExpansion
cd /d "%~dp0"
title Yimsta - Initial Deployment

echo ========================================
echo       YIMSTA INITIAL DEPLOYMENT
echo ========================================
echo.

echo [1/6] Checking Docker Desktop and Compose...
where docker >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Docker CLI not found. Install Docker Desktop for Windows.
  goto FAILED
)
docker info >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Docker Desktop is not running. Start it and retry.
  goto FAILED
)
docker compose version >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Docker Compose v2 is unavailable. Update Docker Desktop.
  goto FAILED
)

echo [2/6] Checking Yimsta environment...
if not exist ".env" (
  echo [ERROR] .env is missing.
  echo Copy .env.example to .env and set a unique JWT_SECRET first.
  goto FAILED
)
findstr /r /b /c:"JWT_SECRET=." ".env" >nul
if errorlevel 1 (
  echo [ERROR] JWT_SECRET is missing or empty in .env.
  goto FAILED
)
findstr /i /c:"JWT_SECRET=EXAMPLE_ONLY_REPLACE_WITH_YOUR_OWN_RANDOM_SECRET" ".env" >nul
if not errorlevel 1 (
  echo [ERROR] Replace the JWT_SECRET placeholder in .env before deployment.
  goto FAILED
)
findstr /i /c:"JWT_SECRET=change_this_to_a_long_random_secret_in_production" ".env" >nul
if not errorlevel 1 (
  echo [ERROR] The example JWT_SECRET is not safe for deployment.
  goto FAILED
)

echo [3/6] Checking isolated Yimsta storage folders...
if not exist "yimsta-data" mkdir "yimsta-data"
if errorlevel 1 (
  echo [ERROR] Could not create .\yimsta-data.
  goto FAILED
)
if not exist "yimsta-media" mkdir "yimsta-media"
if errorlevel 1 (
  echo [ERROR] Could not create .\yimsta-media.
  goto FAILED
)

echo [4/6] Checking Cloudflare Docker network...
docker network inspect cloudflared_bridge >nul 2>&1
if errorlevel 1 (
  echo [ERROR] External network cloudflared_bridge does not exist.
  echo Create/start your Cloudflare tunnel network before deploying Yimsta.
  goto FAILED
)

echo [5/6] Validating Yimsta Compose configuration...
docker compose -p yimsta -f compose.yaml config --quiet
if errorlevel 1 (
  echo [ERROR] Compose configuration is invalid. Check compose.yaml and .env.
  goto FAILED
)

echo Building and starting ONLY the Yimsta Compose project...
docker compose -p yimsta -f compose.yaml up -d --build
if errorlevel 1 (
  echo [ERROR] Yimsta failed to build or start.
  docker compose -p yimsta -f compose.yaml logs --tail=100 yimsta
  goto FAILED
)

echo [6/6] Waiting for Yimsta health check (up to 120 seconds)...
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
echo       YIMSTA DEPLOYMENT COMPLETE
echo ========================================
docker compose -p yimsta -f compose.yaml ps
echo.
echo Service/container: yimsta
echo Docker network: cloudflared_bridge
echo Cloudflare tunnel target: http://yimsta:3000
echo Public URL: https://yimsta.robinhort.link
echo.
echo Ensure the Cloudflare public-hostname route points to http://yimsta:3000.
echo Yimly containers and storage were not targeted by this script.
echo.
pause
exit /b 0

:FAILED
echo.
echo Deployment stopped. Yimsta data folders were preserved.
echo No Yimly containers, volumes, or files were intentionally modified.
echo.
pause
exit /b 1
