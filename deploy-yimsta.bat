@echo off
setlocal EnableExtensions EnableDelayedExpansion

cd /d "%~dp0"
title Yimsta - First Deployment

set "COMPOSE_PROJECT=yimsta-v1"
set "COMPOSE_FILE=docker-compose.yml"

echo ========================================
echo       YIMSTA FIRST-TIME DEPLOYMENT
echo ========================================
echo.

echo [1/7] Checking Docker and Compose...
where docker >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Docker is not installed or not in PATH.
    goto FAILED
)
docker info >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Docker Desktop is not running. Start Docker Desktop and retry.
    goto FAILED
)
docker compose version >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Docker Compose is unavailable. Update Docker Desktop and retry.
    goto FAILED
)
if not exist "%COMPOSE_FILE%" (
    echo [ERROR] %COMPOSE_FILE% was not found. Run this script from the cloned Yimsta folder.
    goto FAILED
)
if not exist ".env.example" (
    echo [ERROR] .env.example is missing.
    goto FAILED
)
if not exist "setup-yimsta.ps1" (
    echo [ERROR] setup-yimsta.ps1 is missing.
    goto FAILED
)

echo.
echo [2/7] Checking first-run environment...
if not exist ".env" (
    powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup-yimsta.ps1"
    if errorlevel 1 (
        echo [ERROR] First-run environment setup failed.
        goto FAILED
    )
) else (
    echo [INFO] Existing .env found. It will be preserved.
)

if not exist ".env" (
    echo [ERROR] .env was not created.
    goto FAILED
)

echo.
echo [3/7] Checking Cloudflare Docker network...
docker network inspect cloudflared_bridge >nul 2>&1
if errorlevel 1 (
    echo [ERROR] External Docker network "cloudflared_bridge" does not exist.
    echo Start your Cloudflare Tunnel stack before deploying Yimsta.
    goto FAILED
)

echo.
echo [4/7] Validating environment and Compose configuration...
docker compose -p %COMPOSE_PROJECT% -f "%COMPOSE_FILE%" config --quiet
if errorlevel 1 (
    echo [ERROR] Docker Compose configuration is invalid. Check .env values.
    goto FAILED
)

echo.
echo [5/7] Building Yimsta images...
docker compose -p %COMPOSE_PROJECT% -f "%COMPOSE_FILE%" build --pull
if errorlevel 1 (
    echo [ERROR] Image build failed. Existing containers were not replaced.
    goto FAILED
)

echo.
echo [6/7] Starting Yimsta services...
docker compose -p %COMPOSE_PROJECT% -f "%COMPOSE_FILE%" up -d
if errorlevel 1 (
    echo [ERROR] Deployment failed. Recent Yimsta logs:
    docker compose -p %COMPOSE_PROJECT% -f "%COMPOSE_FILE%" logs --tail=100
    goto FAILED
)

echo.
echo [7/7] Waiting for all seven Yimsta services to become healthy (up to 180 seconds)...
set /a ELAPSED=0

:HEALTH_LOOP
set "ALL_HEALTHY=1"
for %%S in (postgres redis audio-engine api worker web caddy) do (
    set "HEALTH_STATUS="
    for /f "delims=" %%H in ('docker inspect --format="{{if .State.Health}}{{.State.Health.Status}}{{else}}no-healthcheck{{end}}" %COMPOSE_PROJECT%-%%S-1 2^>nul') do set "HEALTH_STATUS=%%H"
    if not "!HEALTH_STATUS!"=="healthy" set "ALL_HEALTHY=0"
)
if "!ALL_HEALTHY!"=="1" goto HEALTH_PASSED
if !ELAPSED! GEQ 180 goto HEALTH_FAILED
timeout /t 5 /nobreak >nul
set /a ELAPSED+=5
echo Waiting... !ELAPSED!s
goto HEALTH_LOOP

:HEALTH_FAILED
echo.
echo [ERROR] Not all Yimsta services became healthy within 180 seconds.
docker compose -p %COMPOSE_PROJECT% -f "%COMPOSE_FILE%" ps
docker compose -p %COMPOSE_PROJECT% -f "%COMPOSE_FILE%" logs --tail=100
goto FAILED

:HEALTH_PASSED
echo.
echo ========================================
echo     YIMSTA DEPLOYMENT COMPLETE
echo ========================================
docker compose -p %COMPOSE_PROJECT% -f "%COMPOSE_FILE%" ps
echo.
echo Your .env has been kept locally and will not be overwritten.
pause
exit /b 0

:FAILED
echo.
echo ========================================
echo          DEPLOYMENT FAILED
echo ========================================
echo Review the error above. Persistent Docker volumes were not removed.
echo This script does not run down, volume-pruning, or destructive cleanup commands.
echo.
pause
exit /b 1
