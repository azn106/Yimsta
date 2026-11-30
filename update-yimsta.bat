@echo off
setlocal EnableExtensions EnableDelayedExpansion

cd /d "%~dp0"
title Yimsta - Update

set "COMPOSE_PROJECT=yimsta-v1"
set "COMPOSE_FILE=docker-compose.yml"

echo ========================================
echo          YIMSTA UPDATE
echo ========================================
echo.

echo [1/6] Checking Git...
where git >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Git is not installed or not in PATH.
    echo Install Git for Windows: https://git-scm.com/download/win
    goto FAILED
)

echo [2/6] Checking Docker and Compose...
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
    echo [ERROR] %COMPOSE_FILE% was not found in the repository root.
    goto FAILED
)

if not exist ".env" (
    echo [ERROR] .env is missing. Restore your local production .env before updating.
    goto FAILED
)

set "COMPOSE_OVERLAY="
if exist "docker-compose.drives.yml" (
    set "COMPOSE_OVERLAY=!COMPOSE_OVERLAY! -f docker-compose.drives.yml"
    echo [INFO] Additional media drives configuration found ^(docker-compose.drives.yml^).
)
docker network inspect cloudflared_bridge >nul 2>&1
if not errorlevel 1 (
    if exist "docker-compose.cloudflare.yml" (
        set "COMPOSE_OVERLAY=!COMPOSE_OVERLAY! -f docker-compose.cloudflare.yml"
        echo [INFO] Cloudflare network found. Updating with optional tunnel attachment.
    )
) else (
    echo [INFO] Cloudflare network not found. Updating local/LAN backend deployment.
)

echo.
echo [3/6] Checking Git branch and local changes...
for /f "delims=" %%B in ('git branch --show-current') do set "CURRENT_BRANCH=%%B"
if not "%CURRENT_BRANCH%"=="main" (
    echo [ERROR] This checkout is on branch "%CURRENT_BRANCH%", not "main".
    echo Switch to main before updating.
    goto FAILED
)

git diff --quiet
if errorlevel 1 (
    echo [ERROR] Tracked local changes were found. Commit or safely stash them first.
    goto FAILED
)

git diff --cached --quiet
if errorlevel 1 (
    echo [ERROR] Staged local changes were found. Commit or unstage them first.
    goto FAILED
)

echo.
echo [4/6] Pulling latest main...
git pull --ff-only origin main
if errorlevel 1 (
    echo [ERROR] Could not update from origin/main.
    echo Check your connection and resolve any local Git divergence first.
    goto FAILED
)

echo.
echo [5/6] Validating Compose configuration...
docker compose -p %COMPOSE_PROJECT% -f "%COMPOSE_FILE%" %COMPOSE_OVERLAY% config --quiet
if errorlevel 1 (
    echo [ERROR] Docker Compose configuration is invalid.
    goto FAILED
)

echo.
echo [6/6] Building and deploying Yimsta...
docker compose -p %COMPOSE_PROJECT% -f "%COMPOSE_FILE%" %COMPOSE_OVERLAY% build --pull
if errorlevel 1 (
    echo [ERROR] Docker image build failed. Running containers have not been replaced.
    goto FAILED
)

if not exist "Yimsta Data" mkdir "Yimsta Data"
if not exist "Yimsta Media" mkdir "Yimsta Media"

set "YIMSTA_DATA_EMPTY=1"
for /f "delims=" %%F in ('dir /b /a "Yimsta Data" 2^>nul') do set "YIMSTA_DATA_EMPTY=0"
if "!YIMSTA_DATA_EMPTY!"=="1" (
    set "LEGACY_STORAGE_VOL="
    for %%V in (%COMPOSE_PROJECT%_yimsta_storage yimsta_yimsta_storage yimsta_storage) do (
        if "!LEGACY_STORAGE_VOL!"=="" (
            docker volume inspect "%%V" >nul 2>&1
            if not errorlevel 1 set "LEGACY_STORAGE_VOL=%%V"
        )
    )
    if not "!LEGACY_STORAGE_VOL!"=="" (
        echo [INFO] Found legacy Docker volume "!LEGACY_STORAGE_VOL!". Checking for data to migrate into ".\Yimsta Data"...
        docker compose -p %COMPOSE_PROJECT% -f "%COMPOSE_FILE%" %COMPOSE_OVERLAY% stop api worker audio-engine >nul 2>&1
        docker run --rm -v "!LEGACY_STORAGE_VOL!:/from:ro" -v "%CD%\Yimsta Data:/to" --entrypoint sh redis:7-alpine -c "if ls -A /from | grep -q . && ! ls -A /to | grep -q .; then cp -a /from/. /to/; fi"
        if errorlevel 1 (
            echo [ERROR] Failed to copy legacy volume "!LEGACY_STORAGE_VOL!" into ".\Yimsta Data". Existing volume was preserved untouched.
            goto FAILED
        )
        echo [INFO] Legacy volume check/migration finished. The original Docker volume "!LEGACY_STORAGE_VOL!" was preserved.
    )
)

docker compose -p %COMPOSE_PROJECT% -f "%COMPOSE_FILE%" %COMPOSE_OVERLAY% up -d
if errorlevel 1 (
    echo [ERROR] Yimsta deployment failed. Recent logs:
    docker compose -p %COMPOSE_PROJECT% -f "%COMPOSE_FILE%" %COMPOSE_OVERLAY% logs --tail=100
    goto FAILED
)

echo.
echo Waiting for all six backend services to become healthy (up to 180 seconds)...
set /a ELAPSED=0

:HEALTH_LOOP
set "ALL_HEALTHY=1"
for %%S in (postgres redis audio-engine api worker caddy) do (
    set "HEALTH_STATUS="
    for /f "delims=" %%H in ('docker inspect --format="{{if .State.Health}}{{.State.Health.Status}}{{else}}no-healthcheck{{end}}" %COMPOSE_PROJECT%-%%S-1 2^>nul') do set "HEALTH_STATUS=%%H"
    if not "!HEALTH_STATUS!"=="healthy" set "ALL_HEALTHY=0"
)
if "%ALL_HEALTHY%"=="1" goto HEALTH_PASSED
if %ELAPSED% GEQ 180 goto HEALTH_FAILED
timeout /t 5 /nobreak >nul
set /a ELAPSED+=5
echo Waiting... %ELAPSED%s
goto HEALTH_LOOP

:HEALTH_FAILED
echo.
echo [ERROR] Not all Yimsta services became healthy within 180 seconds.
docker compose -p %COMPOSE_PROJECT% -f "%COMPOSE_FILE%" %COMPOSE_OVERLAY% ps
docker compose -p %COMPOSE_PROJECT% -f "%COMPOSE_FILE%" %COMPOSE_OVERLAY% logs --tail=100
goto FAILED

:HEALTH_PASSED
echo.
echo ========================================
echo       YIMSTA UPDATE COMPLETE
echo ========================================
docker compose -p %COMPOSE_PROJECT% -f "%COMPOSE_FILE%" %COMPOSE_OVERLAY% ps
echo.
pause
exit /b 0

:FAILED
echo.
echo ========================================
echo           UPDATE FAILED
echo ========================================
echo Review the error above. Persistent Docker volumes were not removed.
echo No volume-pruning or destructive cleanup commands are run by this script.
echo.
pause
exit /b 1
